import { type TrustListCache, TrustLists, type WalletOptions } from '@wallet/core'
import { webCrypto } from '@wallet/core/webcrypto'
import { createLimitedCache, createListCache, hasPrefix } from './list-cache.ts'
import { type Database, trustList } from './schema.ts'
import { isDeleted } from './users.ts'

const PREFIX = 'own:'
/** The lists of a user, and the certificate revocation lists that these lead to. */
const MAX_PER_USER = 40
/** Anyone can create wallets, so also for all users together. What is removed is only loaded again. */
const MAX_ROWS = 400

/** What was loaded for the lists of one user. Others never get it, not even when they have the same list. */
export function createOwnListCache(db: Database, userId: string): TrustListCache & { clear: () => Promise<void> } {
  const prefix = `${PREFIX}${userId}:`
  const { get, put } = createLimitedCache(db, [
    { prefix, max: MAX_PER_USER },
    { prefix: PREFIX, max: MAX_ROWS },
  ])
  return {
    async get(url) {
      const state = await get(prefix + url)
      return state && { ...state, url }
    },
    async put(state) {
      await put({ ...state, url: prefix + state.url })
      // Another client can have deleted the wallet while the list was loaded, and nobody would remove it then
      if (await isDeleted(db, userId)) await this.clear()
    },
    async clear() {
      await db.delete(trustList).where(hasPrefix(prefix))
    },
  }
}

/**
 * Trusts who is on the lists of the server that are left, or on those of the user. Only the lists of the server come from
 * what all users share. The user decides which certificates lead to a revocation list, so that isn't shared either:
 * otherwise they could make loading one fail, and a revoked certificate would be accepted for everyone.
 */
export function createOwnTrust(options: {
  db: Database
  userId: string
  serverLists: string[]
  ownLists: string[]
  fetch: WalletOptions['fetch']
}): TrustLists {
  const { db, userId, serverLists, ownLists, fetch } = options
  const own = ownLists.filter((source) => !serverLists.includes(source))
  const shared = createListCache(db)
  const separate = createOwnListCache(db, userId)
  const cacheFor = (url: string) => (serverLists.includes(url) ? shared : separate)
  return new TrustLists({
    urls: [...serverLists, ...own],
    own,
    fetch,
    crypto: webCrypto,
    cache: { get: (url) => cacheFor(url).get(url), put: (state) => cacheFor(state.url).put(state) },
  })
}
