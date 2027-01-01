import { fetchImage, type IssuerView, limitedFetch, WalletError, type WalletOptions } from '@wallet/core'
import { z } from 'zod'
import { loggable } from './loggable.ts'
import { TooManyRequestsError } from './rate-limits.ts'

const REFRESH_MS = 10 * 60 * 1000

// Anyone with a wallet can choose catalogs, and through them the issuers that the server asks
const MAX_OWN_BYTES = 256 * 1024
const MAX_OWN_CREDENTIALS = 50
const MAX_OWN_ISSUERS = 10
/** Failures are kept for it. Otherwise each image of a catalog would ask an issuer that is down again. */
const RETRY_OWN_MS = 60 * 1000
/** What is kept in memory for all users who have a setup of their own, and how large each can be. */
const MAX_OWN_ENTRIES = 100
const MAX_OWN_LENGTH = 512 * 1024
const OWN_PREFIX = 'own '

/** Only says where a credential is. What it is called and looks like is up to its issuer. */
const zCatalog = z.object({
  name: z.string().min(1).max(200),
  credentials: z
    .array(
      z.object({
        /** The credential issuer identifier. */
        issuer: z.url({ protocol: /^https?$/ }).refine((url) => !/[?#]/.test(url), { error: 'Not an issuer' }),
        configurationId: z.string().min(1).max(500),
        /**
         * Where the user signs in, for an issuer with several servers for that. An issuer can accept only some of them for a
         * credential, and its metadata doesn't say so.
         */
        authorizationServer: z.url().optional(),
      })
    )
    .max(200),
})
type Catalog = z.output<typeof zCatalog>

const PLAYGROUND = 'https://eudiplo.eudi-wallet.org/issuers/playground'

/** Used when none is configured. The others of the playground need an offer, as they have no values without its website. */
const DEFAULT_CATALOG: Catalog = {
  name: 'EUDI playground',
  credentials: [
    { issuer: PLAYGROUND, configurationId: 'pid' },
    // Asks for the PID in place of signing in. The wallet has to be registered there with its redirect URI
    { issuer: PLAYGROUND, configurationId: 'mdl', authorizationServer: `${PLAYGROUND}/authorization-servers/name` },
    { issuer: PLAYGROUND, configurationId: 'honorary' },
    { issuer: PLAYGROUND, configurationId: 'first-aid' },
    // Signs in with Keycloak. The wallet has to be registered there too
    { issuer: PLAYGROUND, configurationId: 'university-diploma', authorizationServer: `${PLAYGROUND}/chained-as` },
  ],
}

/** Reads the setting `CATALOGS`: URLs with spaces between them, or `none`. */
export function parseCatalogs(setting: string | undefined): (string | Catalog)[] {
  const urls = setting?.split(/\s+/).filter(Boolean) ?? []
  if (urls.length === 0) return [DEFAULT_CATALOG]
  if (urls.join() === 'none') return []
  const invalid = urls.find((url) => !URL.canParse(url))
  if (invalid) throw new Error(`CATALOGS has something that is not a URL: ${invalid}`)
  return urls
}

export interface CatalogCredential
  extends Pick<IssuerView, 'issuer'>,
    Pick<IssuerView['credentials'][number], 'configurationId' | 'name' | 'format' | 'display' | 'unbound'> {
  authorizationServer?: string
}

export interface CatalogView {
  name: string
  credentials: CatalogCredential[]
  /** Those that can't be received now, and why. */
  unavailable: { name: string; reason: string }[]
  /** Why the catalog itself could not be loaded. */
  error?: string
}

/** Values and not promises, as Cloudflare doesn't let a request wait for one of another request. */
export type CatalogCache = Map<string, { value?: unknown; error?: unknown; expiresAt: number }>

function checkOwnCatalog({ credentials }: Catalog) {
  if (credentials.length > MAX_OWN_CREDENTIALS) throw new Error(`It has more than ${MAX_OWN_CREDENTIALS} credentials`)
  if (new Set(credentials.map(({ issuer }) => issuer)).size > MAX_OWN_ISSUERS) {
    throw new Error(`It has more than ${MAX_OWN_ISSUERS} issuers`)
  }
}

/** For who can correct it. */
function reasonOf(error: unknown): string {
  if (error instanceof z.ZodError) {
    const [issue] = error.issues
    return `It is not valid at '${issue?.path.join('.')}': ${issue?.message}`
  }
  const message = error instanceof Error ? error.message : String(error)
  // All that `fetch` says
  return message === 'fetch failed' ? 'The server could not be reached' : message
}

/** Removes what is outdated, and then the oldest. That of the server stays. */
function keepOwn(cache: CatalogCache, key: string, entry: { value?: unknown; error?: unknown; expiresAt: number }) {
  cache.delete(key)
  if ((JSON.stringify(entry.value) ?? '').length <= MAX_OWN_LENGTH) cache.set(key, entry)
  const all = [...cache].filter(([key]) => key.startsWith(OWN_PREFIX))
  for (const [index, [key, { expiresAt }]] of all.entries()) {
    if (expiresAt <= Date.now() || index < all.length - MAX_OWN_ENTRIES) cache.delete(key)
  }
}

/** For a wallet that was deleted. The scope of a user starts with their id, see `setup.ts`. */
export function forgetOwnCatalogs(cache: CatalogCache, userId: string): void {
  for (const key of cache.keys()) if (key.startsWith(`${OWN_PREFIX}${userId} `)) cache.delete(key)
}

export function createCatalogs(options: {
  sources: (string | Catalog)[]
  /**
   * For a user with a setup of their own, with the catalogs that they added. What is known about an issuer includes whether
   * it is trusted, so nothing is shared with a user who has another `scope`.
   */
  own?: { sources: string[]; scope: string }
  cache?: CatalogCache
  fetch: WalletOptions['fetch']
}) {
  const { own, cache = new Map(), fetch } = options
  const ownSources = own?.sources.filter((source) => !options.sources.includes(source)) ?? []
  const sources = [...options.sources, ...ownSources]

  /** Failures are not kept, so that they are tried again. */
  async function cached<T>(name: string, load: () => Promise<T>): Promise<T> {
    const key = own ? `${OWN_PREFIX}${own.scope} ${name}` : name
    const entry = cache.get(key)
    if (entry && entry.expiresAt > Date.now()) {
      if (entry.error) throw entry.error
      return entry.value as T
    }
    try {
      const value = await load()
      if (own) keepOwn(cache, key, { value, expiresAt: Date.now() + REFRESH_MS })
      else cache.set(key, { value, expiresAt: Date.now() + REFRESH_MS })
      return value
    } catch (error) {
      if (own && !(error instanceof TooManyRequestsError))
        keepOwn(cache, key, { error, expiresAt: Date.now() + RETRY_OWN_MS })
      throw error
    }
  }

  const read = (url: string) =>
    cached(`catalog ${url}`, async () => {
      const isOwn = ownSources.includes(url)
      const headers = { Accept: 'application/json' }
      const response = await limitedFetch(fetch, url, { headers }, isOwn ? MAX_OWN_BYTES : undefined)
      if (!response.ok) throw new Error(`The catalog answered with ${response.status}`)
      const catalog = zCatalog.parse(await response.json())
      if (isOwn) checkOwnCatalog(catalog)
      return catalog
    })

  async function view(
    source: string | Catalog,
    describe: (issuer: string) => Promise<IssuerView>
  ): Promise<CatalogView> {
    const isOwn = typeof source === 'string' && ownSources.includes(source)
    let catalog: Catalog
    try {
      catalog = typeof source === 'string' ? await read(source) : source
    } catch (error) {
      const name = new URL(source as string).host
      const message = 'This catalog could not be loaded'
      // The user sees why. The address is theirs, and can have a secret
      if (!isOwn) console.warn(`The catalog ${source} could not be loaded:`, loggable(error))
      return { name, credentials: [], unavailable: [], error: isOwn ? `${message}: ${reasonOf(error)}` : message }
    }

    // One issuer that is down must not take the others with it
    const identifiers = [...new Set(catalog.credentials.map(({ issuer }) => issuer))]
    const issuers = new Map(
      await Promise.all(
        identifiers.map(async (issuer) => {
          const result = await cached(`issuer ${issuer}`, () => describe(issuer)).catch((error: unknown) => {
            if (error instanceof TooManyRequestsError) throw error
            if (error instanceof WalletError) return error.message
            // As above, it is an address of the user
            if (!isOwn) console.warn(`The issuer ${issuer} could not be described:`, loggable(error))
            return undefined
          })
          return [issuer, result] as const
        })
      )
    )

    const credentials: CatalogCredential[] = []
    const unavailable: CatalogView['unavailable'] = []
    for (const { issuer, configurationId, authorizationServer } of catalog.credentials) {
      const found = issuers.get(issuer)
      if (typeof found !== 'object') {
        unavailable.push({ name: configurationId, reason: found ?? 'The issuer could not be reached' })
        continue
      }
      const credential = found.credentials.find((each) => each.configurationId === configurationId)
      if (credential) {
        if (authorizationServer && !found.authorizationServers.includes(authorizationServer)) {
          const reason =
            'The issuer does not have the authorization server of the catalog, or you can not sign in there'
          unavailable.push({ name: credential.name, reason })
          continue
        }
        credentials.push({ ...credential, issuer: found.issuer, authorizationServer })
        continue
      }
      const refused = found.unsupported.find((each) => each.configurationId === configurationId)
      unavailable.push(refused ?? { name: configurationId, reason: 'The issuer does not have this credential' })
    }
    return {
      name: catalog.name,
      credentials,
      unavailable: unavailable.map(({ name, reason }) => ({ name, reason })),
    }
  }

  const list = (describe: (issuer: string) => Promise<IssuerView>) =>
    Promise.all(sources.map((source) => view(source, describe)))

  return {
    list,
    /** Loads an image of a credential in a catalog, and nothing else. */
    async fetchImage(url: string, describe: (issuer: string) => Promise<IssuerView>): Promise<Response | undefined> {
      const displays = (await list(describe)).flatMap(({ credentials }) =>
        credentials.flatMap(({ display }) => display ?? [])
      )
      if (!displays.some(({ logo, backgroundImage }) => url === logo || url === backgroundImage)) return undefined
      return fetchImage(fetch, url)
    },
  }
}
