import { fetchStatusList, StatusType, verifyStatusListJwt } from '@owf/token-status-list'
import { createVerifyJws, type WalletFetch } from './callbacks.ts'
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

/** Reads status lists, each of them once. The signature of a list is verified, but not whose it is. */
export function createStatusReader(options: { fetch: WalletFetch; crypto: WalletCrypto }) {
  const verifyJwsCallback = createVerifyJws(options.crypto)
  const lists = new Map<string, ReturnType<typeof load>>()

  async function load(uri: string) {
    const jwt = await fetchStatusList({ uri, customFetcher: options.fetch as never, acceptedFormats: ['jwt'] })
    if (typeof jwt !== 'string') throw new Error('Only status lists in JWT format are supported')
    return (await verifyStatusListJwt({ jwt, uri, verifyJwsCallback })).statusList
  }

  return async ({ uri, idx }: StatusReference): Promise<CredentialStatus> => {
    const list = lists.get(uri) ?? load(uri)
    lists.set(uri, list)
    try {
      return STATUSES[(await list).getStatus(idx)] ?? 'unknown'
    } catch (error) {
      console.warn(`Could not read the status list ${uri}: ${error instanceof Error ? error.message : error}`)
      return 'unknown'
    }
  }
}
