import type { TrustPolicy } from './types.ts'

/**
 * Trusts nobody. Signatures are always verified, but nothing says who holds the key until this is replaced by a policy
 * that validates certificate chains against the EUDI trust lists.
 */
export const noTrustAnchors: TrustPolicy = {
  evaluate: async () => ({ trusted: false, reason: 'No trust anchors are configured' }),
}
