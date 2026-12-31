import type { CredentialView } from './types.ts'

const MINUTE_MS = 60 * 1000

/**
 * Whether to renew a credential without the user: when it expired, or has no unused copy left, as verifiers could
 * recognize the user by a copy they already saw. The clients and the server both go by this.
 */
export function needsRenewal(
  credential: Pick<CredentialView, 'renewable' | 'unusedCopies' | 'validUntil' | 'createdAt' | 'renewedAt'>,
  now = Date.now()
): boolean {
  const { renewable, unusedCopies, validUntil = Infinity, createdAt, renewedAt = createdAt } = credential
  if (!renewable || (unusedCopies > 0 && validUntil > now)) return false
  // It would not help to get another one that is already expired
  return validUntil > now || now - renewedAt >= MINUTE_MS
}
