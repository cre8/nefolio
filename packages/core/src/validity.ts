import { fetchStatusList, StatusType, verifyStatusListJwt } from '@owf/token-status-list'
import { createVerifyJws, type WalletFetch } from './callbacks.ts'
import type { TrustListCache, TrustListState } from './trust-lists.ts'
import type { CredentialStatus, WalletCrypto } from './types.ts'

/** Where the issuer publishes whether it revoked or suspended a credential (Token Status List). */
export interface StatusReference {
  uri: string
  idx: number
}

const STATUSES: Partial<Record<StatusType, CredentialStatus>> = {
  [StatusType.Valid]: 'valid',
  [StatusType.Invalid]: 'revoked',
  [StatusType.Suspended]: 'suspended',
}

/** What the issuer says in seconds: how long a list can be kept, and until when it is valid. */
type Lifetime = { ttl?: number; exp?: number }
/** Its text as the issuer signed it, and when it was loaded. */
export type KeptStatusList = { jwt: string; loadedAt: number }

const MINUTE_MS = 60 * 1000
/** Also when a list allows more, as someone who revokes a credential for a test wants to see it in the wallet. */
const REFRESH_MS = 5 * MINUTE_MS
const RETRY_MS = MINUTE_MS
/** The user waits for all lists, so one that doesn't answer must not take long. */
const TIMEOUT_MS = 5000
/** Larger ones are used, but not kept. A list of a million credentials is usually far below this. */
const MAX_KEPT_LENGTH = 512 * 1024
const MAX_URI_LENGTH = 2000

/** Status lists are kept with the trust lists, under this key. */
export const STATUS_LIST_PREFIX = 'status:'

export interface StatusReaderOptions {
  fetch: WalletFetch
  crypto: WalletCrypto
  /** Without it each reader loads the lists again. */
  cache?: TrustListCache
  /** Loads the lists again, although those in the cache could still be used. */
  fresh?: boolean
}

/** Reads status lists, each of them once. The signature of a list is verified, but not whose it is. */
export function createStatusReader({ fetch, crypto, cache, fresh = false }: StatusReaderOptions) {
  const verifyJwsCallback = createVerifyJws(crypto)
  const lists = new Map<string, ReturnType<typeof load>>()

  /** Also for a list from the cache, so that none is used that would be refused when it is loaded. */
  async function verify(uri: string, jwt: string) {
    const { statusList, payload } = await verifyStatusListJwt({ jwt, uri, verifyJwsCallback })
    return { statusList, lifetime: payload }
  }

  async function download(uri: string) {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const fetchInTime: WalletFetch = (url, init, context) => fetch(url, { ...init, signal }, context)
    const jwt = await fetchStatusList({ uri, customFetcher: fetchInTime as never, acceptedFormats: ['jwt'] })
    if (typeof jwt !== 'string') throw new Error('Only status lists in JWT format are supported')
    return { jwt, ...(await verify(uri, jwt)) }
  }

  /** The list in the cache, unless the issuer doesn't allow to use it any longer. */
  async function readKept(uri: string, kept: KeptStatusList | undefined) {
    if (!kept) return undefined
    const read = await verify(uri, kept.jwt).catch(() => undefined)
    if (!read || usableUntil(kept, read.lifetime) <= Date.now()) return undefined
    return read.statusList
  }

  async function load(uri: string) {
    if (!cache || uri.length > MAX_URI_LENGTH) return (await download(uri)).statusList

    const key = STATUS_LIST_PREFIX + uri
    const cached = await cache.get(key)
    const kept = await readKept(uri, cached?.statusList)
    if (cached && !fresh) {
      const age = Date.now() - cached.checkedAt
      if (kept && age < (cached.error ? RETRY_MS : REFRESH_MS)) return kept
      if (cached.error && age < RETRY_MS) throw new Error(cached.error)
    }

    const state: TrustListState = { url: key, checkedAt: Date.now() }
    // Without it the list is only loaded again, so a failure doesn't matter to the user
    const keep = (state: TrustListState) =>
      cache.put(state).catch((error) => console.warn(`Could not keep the status list ${uri}: ${messageOf(error)}`))
    try {
      const { jwt, statusList } = await download(uri)
      if (jwt.length <= MAX_KEPT_LENGTH) await keep({ ...state, statusList: { jwt, loadedAt: state.checkedAt } })
      // The previous one must not be used any more
      else if (cached) await keep(state)
      return statusList
    } catch (error) {
      await keep({ ...state, error: messageOf(error), statusList: kept && cached?.statusList })
      // Who asks for a fresh list has to know that this one isn't
      if (!kept || fresh) throw error
      console.warn(`Could not load the status list ${uri} again: ${messageOf(error)}`)
      return kept
    }
  }

  return async ({ uri, idx }: StatusReference): Promise<CredentialStatus> => {
    const list = lists.get(uri) ?? load(uri)
    lists.set(uri, list)
    try {
      return STATUSES[(await list).getStatus(idx)] ?? 'unknown'
    } catch (error) {
      console.warn(`Could not read the status list ${uri}: ${messageOf(error)}`)
      return 'unknown'
    }
  }
}

/** Without a date from the issuer, a list would be used forever when it can't be loaded again. */
function usableUntil({ loadedAt }: KeptStatusList, { ttl, exp }: Lifetime): number {
  if (ttl === undefined && exp === undefined) return loadedAt + REFRESH_MS
  return Math.min(loadedAt + (ttl ?? Number.POSITIVE_INFINITY) * 1000, (exp ?? Number.POSITIVE_INFINITY) * 1000)
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500)
