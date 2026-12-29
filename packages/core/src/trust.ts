import type { TrustPolicy } from './types.ts'

/** Trusts nobody. Used when the wallet has no trust lists. */
export const noTrustAnchors: TrustPolicy = {
  evaluate: async () => ({ trusted: false, reason: 'No trust lists are configured' }),
}
