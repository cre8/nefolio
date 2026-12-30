import {
  isSupported,
  registerCredentials as register,
  removeAllCredentials,
} from '@animo-id/expo-digital-credentials-api'
import type { CredentialView } from '@wallet/client'
import { PROTOCOLS, toDcApiCredential } from './dc-api-credential.ts'

/**
 * Tells Android which credentials there are, for the picker that it shows when a website asks for one. It matches the
 * request itself, so it has to know the claims.
 */
export async function registerCredentials(credentials: CredentialView[]): Promise<void> {
  if (!isSupported()) return
  const usable = credentials.filter(({ validUntil }) => !validUntil || validUntil > Date.now())
  // Without credentials there is nothing to register, but the old ones have to go
  if (usable.length === 0) await removeAllCredentials()
  else await register({ credentials: usable.map(toDcApiCredential), android: { protocols: [...PROTOCOLS] } })
}

export async function unregisterCredentials(): Promise<void> {
  if (isSupported()) await removeAllCredentials()
}
