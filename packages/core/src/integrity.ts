import { base64 } from '@owf/identity-common'
import type { WalletCrypto } from './types.ts'

/** The strongest first. */
const ALGORITHMS = ['sha512', 'sha384', 'sha256'] as const

/**
 * Whether these are the bytes that `integrity` is the hash of, in the format of Subresource Integrity. It can have several.
 * Those with the strongest algorithm count, and one of them has to match. A hash that can't be checked never matches.
 */
export async function checkIntegrity(bytes: Uint8Array, integrity: unknown, crypto: WalletCrypto): Promise<boolean> {
  if (typeof integrity !== 'string') return false
  // An option can follow after a question mark. None is defined
  const hashes = integrity.split(/\s+/).map((hash) => hash.split('?')[0] ?? '')
  for (const algorithm of ALGORITHMS) {
    const expected = hashes.filter((hash) => hash.startsWith(`${algorithm}-`))
    if (expected.length === 0) continue
    const digest = await crypto.hash(
      new Uint8Array(bytes).buffer,
      algorithm.replace('sha', 'sha-') as Parameters<WalletCrypto['hash']>[1]
    )
    const actual = withoutPadding(base64.encode(digest))
    return expected.some((hash) => withoutPadding(hash.slice(algorithm.length + 1)) === actual)
  }
  return false
}

const withoutPadding = (text: string) => text.replace(/=+$/, '')
