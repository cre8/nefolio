import { getGlobalConfig, parseTrustSource, WalletError } from '@wallet/core'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { type Database, walletSettings } from './schema.ts'

/** Each is loaded when a request comes in, and the user waits for all of them. */
const MAX_TRUST_LISTS = 10
/** Each can name several issuers, see `catalog.ts`. */
const MAX_CATALOGS = 3
const MAX_ADDRESS_LENGTH = 2000

/** `replace` without any means that there are none. */
export interface OwnSources {
  mode: 'add' | 'replace'
  sources: string[]
}

/** What a user changed for their own wallet. For what is not set, the settings of the server apply. */
export interface OwnSettings {
  /** As in `TRUST_LISTS`, so also with a role or the fingerprint of the signer. */
  trustLists?: OwnSources
  requireTrustedVerifiers?: boolean
  clientId?: string
  catalogs?: OwnSources
  /** Also keep the protocol log with all secrets and data of the user. */
  fullLog?: boolean
}

const zSources = z.strictObject({ mode: z.enum(['add', 'replace']), sources: z.array(z.string()).max(100) })
/** Only what is there changes. `null` goes back to the setting of the server. */
export const zSettingsChange = z.strictObject({
  trustLists: zSources.nullable().optional(),
  requireTrustedVerifiers: z.boolean().nullable().optional(),
  clientId: z.string().nullable().optional(),
  catalogs: zSources.nullable().optional(),
  fullLog: z.boolean().nullable().optional(),
})
export type SettingsChange = z.output<typeof zSettingsChange>

const TEST_ROOT = 'https://conformance.eudiplo.com/trust/test-root.pem'
/** Setups that testers often need. Keep them like in docs/testing.md. */
export const PRESETS: { name: string; description: string; change: SettingsChange }[] = [
  {
    name: 'Public test services',
    description:
      'For Wallet QA of EUDIPLO and the EUDI playground. Trusts only the German EUDI sandbox and the test authority of Wallet QA, and refuses all other verifiers.',
    change: {
      trustLists: {
        mode: 'replace',
        sources: [
          ...['wrpac', 'wrprc', 'pid'].map((name) => `https://trustlists-sandbox.eudihub.de/${name}-provider.jwt`),
          ...['access', 'pid', 'attestation'].map((role) => `${role}=${TEST_ROOT}`),
        ],
      },
      requireTrustedVerifiers: true,
    },
  },
]

/** The server chose these, and not the user, also when they are among the lists of a user. */
export const PRESET_LISTS = PRESETS.flatMap(({ change }) => change.trustLists?.sources ?? [])

const refuse = (message: string) => new WalletError('invalid_request', message)

function checkAddress(source: string, url: string) {
  if (source.length > MAX_ADDRESS_LENGTH) throw refuse(`An address has more than ${MAX_ADDRESS_LENGTH} characters`)
  const insecure = getGlobalConfig().allowInsecureUrls
  const { protocol, username, password } = URL.canParse(url) ? new URL(url) : {}
  if (/\s/.test(source) || !protocol) throw refuse(`This is not an address: ${source}`)
  // Others are also keys in the cache, such as `crl:`
  if (protocol !== 'https:' && !(insecure && protocol === 'http:')) {
    throw refuse(`The address has to start with https: ${source}`)
  }
  if (username || password) throw refuse(`The address must not have a password: ${source}`)
}

function checkTrustList(source: string) {
  let url: string
  try {
    url = parseTrustSource(source).url
  } catch (error) {
    throw refuse((error as Error).message)
  }
  checkAddress(source, url)
}

/** `none` stands for no source, as in the settings of the server. */
function readSources(
  { mode, sources: given }: OwnSources,
  { what, max, check }: { what: string; max: number; check: (source: string) => void }
): OwnSources {
  const sources = [...new Set(given.map((source) => source.trim()).filter(Boolean))]
  if (sources.includes('none')) {
    if (sources.length > 1 || mode === 'add') throw refuse(`'none' can only be used alone, in place of the ${what}`)
    return { mode, sources: [] }
  }
  if (sources.length === 0) throw refuse(`Enter the address of one of the ${what}, or 'none'`)
  if (sources.length > max) throw refuse(`You can have up to ${max} ${what} of your own`)
  sources.forEach(check)
  return { mode, sources }
}

/** Throws with what to say to the user. Whether a list can be loaded only shows afterwards. */
export function checkSettings(change: SettingsChange): SettingsChange {
  const { trustLists, catalogs, clientId, ...rest } = change
  // Those that OAuth allows (RFC 6749, appendix A.1)
  if (typeof clientId === 'string' && !/^[\x20-\x7e]{1,200}$/.test(clientId.trim())) {
    throw refuse('A client ID has 1 to 200 characters: letters without accents, digits, spaces and symbols')
  }
  const listRules = { what: 'trust lists', max: MAX_TRUST_LISTS, check: checkTrustList }
  const catalogRules = { what: 'catalogs', max: MAX_CATALOGS, check: (url: string) => checkAddress(url, url) }
  // The apps from before there was a full log go back to the server with these, and don't know that it is on
  const isReset = [trustLists, catalogs, clientId, rest.requireTrustedVerifiers].every((value) => value === null)
  return {
    ...(isReset && { fullLog: null }),
    ...rest,
    ...(clientId !== undefined && { clientId: clientId === null ? null : clientId.trim() }),
    ...(trustLists !== undefined && { trustLists: trustLists && readSources(trustLists, listRules) }),
    ...(catalogs !== undefined && { catalogs: catalogs && readSources(catalogs, catalogRules) }),
  }
}

/** What differs from the server when a request is handled, in words. Without the addresses, as they can have secrets. */
export function describeSetup({ trustLists, requireTrustedVerifiers, clientId, fullLog }: OwnSettings): string[] {
  const setup: string[] = []
  if (trustLists) {
    const { mode, sources } = trustLists
    const count = `${sources.length} ${sources.length === 1 ? 'trust list' : 'trust lists'} of your own`
    setup.push(
      sources.length === 0
        ? 'No trust lists'
        : mode === 'add'
          ? `${count}, next to those of the server`
          : `Only ${count}`
    )
  }
  if (requireTrustedVerifiers !== undefined) {
    setup.push(`Verifiers that are not trusted are ${requireTrustedVerifiers ? 'refused' : 'up to you'}`)
  }
  if (clientId !== undefined) setup.push(`Client ID ${clientId}`)
  if (fullLog) setup.push('The protocol log keeps everything, also secrets and your data')
  return setup
}

export function createSettingsStore(db: Database, userId: string) {
  return {
    async read(): Promise<{ own: OwnSettings; revision: number }> {
      const [row] = await db.select().from(walletSettings).where(eq(walletSettings.userId, userId))
      return { own: row?.data ?? {}, revision: row?.revision ?? 0 }
    },
    /** In one step, so that clients that change different settings at once don't undo what the other did. */
    async change(change: SettingsChange): Promise<void> {
      const data = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== null)) as OwnSettings
      await db
        .insert(walletSettings)
        .values({ userId, data })
        .onConflictDoUpdate({
          target: walletSettings.userId,
          set: {
            // Like the change, a merge patch (RFC 7396) removes what is `null`
            data: sql`json_patch(${walletSettings.data}, ${JSON.stringify(change)})`,
            revision: sql`${walletSettings.revision} + 1`,
          },
        })
    },
  }
}
