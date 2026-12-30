import type { CredentialView } from '@wallet/core'

const MINUTE_MS = 60 * 1000
/** Each state of a credential is only tried once, so that an issuer that refuses is not asked again and again. */
const tried = new Set<string>()

/**
 * The credentials to renew now, without the user: those that expired, and those that have no unused copy left, as
 * verifiers could recognize the user by a copy they already saw.
 */
export function takeDueForRenewal(credentials: CredentialView[], now = Date.now()): CredentialView[] {
  return credentials.filter(
    ({ id, renewable, unusedCopies, validUntil = Infinity, createdAt, renewedAt = createdAt }) => {
      if (!renewable || (unusedCopies > 0 && validUntil > now)) return false
      // It would not help to get another one that is already expired
      if (validUntil <= now && now - renewedAt < MINUTE_MS) return false
      const state = `${id} ${renewedAt}`
      if (tried.has(state)) return false
      tried.add(state)
      return true
    }
  )
}
