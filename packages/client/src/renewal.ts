import type { CredentialView } from '@wallet/core'
import { needsRenewal } from '@wallet/core/renewal'

/** Each state of a credential is only tried once, so that an issuer that refuses is not asked again and again. */
const tried = new Set<string>()

/** The credentials to renew now, without the user. */
export function takeDueForRenewal(credentials: CredentialView[], now = Date.now()): CredentialView[] {
  return credentials.filter((credential) => {
    if (!needsRenewal(credential, now)) return false
    const state = `${credential.id} ${credential.renewedAt ?? credential.createdAt}`
    if (tried.has(state)) return false
    tried.add(state)
    return true
  })
}
