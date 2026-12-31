import { inflateSync } from 'node:zlib'
import { base64url, type JWTPayload } from 'jose'
import { decodeAttestation } from './attestation.ts'

/**
 * Throws when the wallet provider revoked the wallet (Token Status List, TS3 2.4.3). `load` gets the list from the address
 * in the attestation.
 */
export async function checkWalletStatus(
  attestation: JWTPayload,
  { load, trustedRoots }: { load: (uri: string) => Promise<string>; trustedRoots: string[] }
): Promise<void> {
  const { status } = (attestation.client_status ?? {}) as {
    status?: { status_list?: { idx: number; uri: string } }
  }
  if (!status?.status_list) throw new Error('The attestation has no status')
  const { idx, uri } = status.status_list
  const list = await decodeAttestation(await load(uri), 'statuslist+jwt', trustedRoots)
  if (list.sub !== uri) throw new Error('The status list is another one')
  const { bits, lst } = list.status_list as { bits: number; lst: string }
  const bytes = inflateSync(base64url.decode(lst))
  const byte = bytes[Math.floor((idx * bits) / 8)]
  if (byte === undefined) throw new Error('The status list does not have the wallet')
  // The first status is in the lowest bits
  const value = (byte >> ((idx * bits) % 8)) & (2 ** bits - 1)
  if (value !== 0) throw new Error('The wallet provider revoked the wallet')
}
