import { DEFAULT_CLIENT_ID, type TrustLists, WalletError, type WalletOptions } from '@wallet/core'
import { type CatalogCache, createCatalogs, forgetOwnCatalogs, type parseCatalogs } from './catalog.ts'
import { createOwnListCache, createOwnTrust, createTurns } from './own-lists.ts'
import {
  checkSettings,
  createSettingsStore,
  describeSetup,
  type OwnSettings,
  type OwnSources,
  PRESETS,
  type SettingsChange,
} from './own-settings.ts'
import type { Database } from './schema.ts'
import { createTrust } from './trust.ts'

/** What the wallet of one user uses: the settings of the server, with what the user changed. */
export interface Setup {
  trust: TrustLists
  catalogs: ReturnType<typeof createCatalogs>
  /** Whether the user chose some of the catalogs, or whose issuers are trusted in them. */
  ownCatalogs: boolean
  requireTrustedVerifiers: boolean
  clientId: string
  /** Whether the user wants to keep all that is exchanged, as it is. */
  fullLog: boolean
  /** That of the server, which everything from before users could change it was received with. */
  serverClientId: string
  /** What the user changed that matters for a request, in words. */
  changes: string[]
  isOwnList: (url: string) => boolean
  view: () => SettingsView
  /** Returns the new settings. */
  change: (change: SettingsChange) => Promise<SettingsView>
  /** Removes what is kept in memory for the user. */
  forget: () => void
}

export interface SettingsView {
  /** Whether this server lets users change them. */
  allowed: boolean
  server: { trustLists: string[]; requireTrustedVerifiers: boolean; clientId: string; catalogs: string[] }
  own: OwnSettings
  changes: string[]
  presets: typeof PRESETS
}

export function createSetups(options: {
  db: Database
  fetch: WalletOptions['fetch']
  /** The URLs of the trust lists. Without any, nobody is trusted. */
  trustLists: string[]
  /** The lists of credentials that users can pick from. Without any, there is nothing to pick. */
  catalogs?: ReturnType<typeof parseCatalogs>
  /** Set when an app only lives for one request. */
  catalogCache?: CatalogCache
  /** Refuse verifiers that are not on a trust list, instead of leaving it to the user. */
  requireTrustedVerifiers?: boolean
  /** The `client_id` at issuers where the user signs in, for those that only accept registered clients. */
  clientId?: string
  /** Ignore what users changed, and don't let them change anything. */
  forbidOwnSettings?: boolean
}) {
  const { db, fetch, trustLists, catalogs = [], requireTrustedVerifiers = false } = options
  const allowed = !options.forbidOwnSettings
  const clientId = options.clientId || DEFAULT_CLIENT_ID
  const cache: CatalogCache = options.catalogCache ?? new Map()
  const server = {
    trust: createTrust({ db, urls: trustLists, fetch }),
    catalogs: createCatalogs({ sources: catalogs, cache, fetch }),
  }
  const inTurn = createTurns()
  const remaining = <T>(all: T[], own: OwnSources | undefined) => (own?.mode === 'replace' ? [] : all)

  return async (userId: string): Promise<Setup> => {
    const store = createSettingsStore(db, userId)
    const { own, revision } = allowed ? await store.read() : { own: {}, revision: 0 }
    const viewOf = (own: OwnSettings): SettingsView => ({
      allowed,
      server: {
        ...{ trustLists, requireTrustedVerifiers, clientId },
        catalogs: catalogs.map((catalog) => (typeof catalog === 'string' ? catalog : catalog.name)),
      },
      own,
      changes: describeSetup(own),
      presets: PRESETS,
    })
    const serverLists = remaining(trustLists, own.trustLists)
    const ownLists = own.trustLists?.sources ?? []
    const ownCatalogs = own.catalogs !== undefined || own.trustLists !== undefined

    return {
      trust: own.trustLists ? createOwnTrust({ db, userId, serverLists, ownLists, fetch, inTurn }) : server.trust,
      catalogs: ownCatalogs
        ? createCatalogs({
            sources: remaining(catalogs, own.catalogs),
            own: { sources: own.catalogs?.sources ?? [], scope: `${userId} ${revision}` },
            ...{ cache, fetch },
          })
        : server.catalogs,
      ownCatalogs,
      requireTrustedVerifiers: own.requireTrustedVerifiers ?? requireTrustedVerifiers,
      clientId: own.clientId ?? clientId,
      fullLog: own.fullLog ?? false,
      serverClientId: clientId,
      changes: describeSetup(own),
      isOwnList: (url) => ownLists.includes(url) && !serverLists.includes(url),
      view: () => viewOf(own),
      async change(change) {
        if (!allowed) throw new WalletError('unsupported', 'This server does not let users change its settings')
        await store.change(checkSettings(change))
        // So that a list is loaded again at once, for a user who just corrected something
        if (change.trustLists !== undefined) await createOwnListCache(db, userId).clear()
        return viewOf((await store.read()).own)
      },
      forget: () => forgetOwnCatalogs(cache, userId),
    }
  }
}
