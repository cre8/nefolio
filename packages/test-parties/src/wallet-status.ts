import { inflateSync } from 'node:zlib'
import { base64url, type JWTPayload } from 'jose'
import { decodeAttestation } from './attestation.ts'

/** Where the wallet provider says whether it revoked a wallet attestation or a key attestation. */
export interface StatusReference {
  uri: string
  idx: number
  /** Until when the wallet provider maintains it, in seconds. */
  exp: number
}

export interface StatusOptions {
  /** Gets a list from its address. */
  load: (uri: string) => Promise<string>
  trustedRoots: string[]
}

/** The status in a wallet attestation (`client_status`, TS3 2.4.3) or in a key attestation (`key_storage_status`). */
export function readStatus(attestation: JWTPayload, claim: 'client_status' | 'key_storage_status'): StatusReference {
  const { status, exp } = (attestation[claim] ?? {}) as {
    status?: { status_list?: { idx: number; uri: string } }
    exp?: number
  }
  if (!status?.status_list || !exp) throw new Error('The attestation has no status')
  return { ...status.status_list, exp }
}

/** Loads a list (Token Status List), and returns whether an entry of it is revoked. Throws when the list is not valid. */
export async function readStatusList(uri: string, { load, trustedRoots }: StatusOptions) {
  const list = await decodeAttestation(await load(uri), 'statuslist+jwt', trustedRoots)
  if (list.sub !== uri) throw new Error('The status list is another one')
  const { bits, lst } = list.status_list as { bits: number; lst: string }
  const bytes = inflateSync(base64url.decode(lst))
  return (idx: number): boolean => {
    const byte = bytes[Math.floor((idx * bits) / 8)]
    if (byte === undefined) throw new Error('The status list does not have the wallet')
    // The first status is in the lowest bits
    return ((byte >> ((idx * bits) % 8)) & (2 ** bits - 1)) !== 0
  }
}

/** Throws when the wallet provider revoked the wallet. */
export async function checkWalletStatus({ uri, idx }: StatusReference, options: StatusOptions): Promise<void> {
  const isRevoked = await readStatusList(uri, options)
  if (isRevoked(idx)) throw new Error('The wallet provider revoked the wallet')
}
