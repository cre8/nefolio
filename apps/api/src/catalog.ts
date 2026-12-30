import { type IssuerView, WalletError, type WalletOptions } from '@wallet/core'
import { z } from 'zod'

const REFRESH_MS = 10 * 60 * 1000

/** Only says where a credential is. What it is called and looks like is up to its issuer. */
const zCatalog = z.object({
  name: z.string().min(1).max(200),
  credentials: z
    .array(
      z.object({
        /** The credential issuer identifier. */
        issuer: z.url({ protocol: /^https?$/ }).refine((url) => !/[?#]/.test(url), { error: 'Not an issuer' }),
        configurationId: z.string().min(1).max(500),
        /** Where the user signs in, for an issuer with several servers for that. */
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
    { issuer: PLAYGROUND, configurationId: 'university-diploma' },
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
export type CatalogCache = Map<string, { value: unknown; expiresAt: number }>

export function createCatalogs(options: {
  sources: (string | Catalog)[]
  cache?: CatalogCache
  fetch: WalletOptions['fetch']
}) {
  const { sources, cache = new Map(), fetch } = options

  /** Failures are not kept, so that they are tried again. */
  async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const entry = cache.get(key)
    if (entry && entry.expiresAt > Date.now()) return entry.value as T
    const value = await load()
    cache.set(key, { value, expiresAt: Date.now() + REFRESH_MS })
    return value
  }

  const read = (url: string) =>
    cached(`catalog ${url}`, async () => {
      const response = await fetch(url, { headers: { Accept: 'application/json' } }, { type: 'jwks' })
      if (!response.ok) throw new Error(`The catalog answered with ${response.status}`)
      return zCatalog.parse(await response.json())
    })

  async function view(
    source: string | Catalog,
    describe: (issuer: string) => Promise<IssuerView>
  ): Promise<CatalogView> {
    let catalog: Catalog
    try {
      catalog = typeof source === 'string' ? await read(source) : source
    } catch (error) {
      console.warn(`The catalog ${source} could not be loaded:`, error)
      const name = new URL(source as string).host
      return { name, credentials: [], unavailable: [], error: 'This catalog could not be loaded' }
    }

    // One issuer that is down must not take the others with it
    const identifiers = [...new Set(catalog.credentials.map(({ issuer }) => issuer))]
    const issuers = new Map(
      await Promise.all(
        identifiers.map(async (issuer) => {
          const result = await cached(`issuer ${issuer}`, () => describe(issuer)).catch((error: unknown) => {
            if (error instanceof WalletError) return error.message
            console.warn(`The issuer ${issuer} could not be described:`, error)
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
      const response = await fetch(url, { headers: { Accept: 'image/*' } }, { type: 'jwks' })
      return response.ok ? (response as unknown as Response) : undefined
    },
  }
}
