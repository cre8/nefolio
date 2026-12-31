import { expoClient } from '@better-auth/expo/client'
import type { AppType } from '@wallet/api'
import { type PresentationSelection, unwrap } from '@wallet/client'
import { createAuthClient } from 'better-auth/react'
import * as SecureStore from 'expo-secure-store'
import { hc } from 'hono/client'
import { Platform } from 'react-native'
// Without the extension, as the web version uses `passkey.web.ts`
import { createPasskey, forgetPasskey, getPasskey } from './passkey'

const isWeb = Platform.OS === 'web'
export const PUBLISHED_WALLET_URL = 'https://nefolio.eudi-wallet.dev'
export const WALLET_URL = process.env.EXPO_PUBLIC_WALLET_URL ?? PUBLISHED_WALLET_URL
/** The API expects what a browser would send. */
const origin: Record<string, string> = isWeb ? {} : { origin: WALLET_URL }

export const auth = createAuthClient({
  baseURL: WALLET_URL,
  fetchOptions: { headers: origin },
  // Keeps the session in the secure storage of the phone, where the screen for the Digital Credentials API finds it too
  plugins: [expoClient({ scheme: 'nefolio', storagePrefix: 'wallet', storage: SecureStore })],
})

/** The session, for requests that don't go through `auth`. */
export async function sessionHeaders(): Promise<Record<string, string>> {
  const cookie = isWeb ? '' : await auth.getCookie()
  return { ...origin, ...(cookie ? { cookie } : {}) }
}

export const api = hc<AppType>(WALLET_URL, {
  headers: sessionHeaders,
  init: { credentials: isWeb ? 'same-origin' : 'omit' },
}).api

/** The passkey plugin of Better Auth only works in a browser, so this calls its endpoints. */
async function passkeyEndpoint<T>(path: string, options: { query?: Record<string, string>; body?: object } = {}) {
  const { data, error } = await auth.$fetch<T>(`/passkey/${path}`, {
    method: options.body ? 'POST' : 'GET',
    ...options,
  })
  if (error || !data) throw new Error(error?.message ?? 'The passkey could not be used')
  return data as T
}

export async function signIn(): Promise<void> {
  const options = await passkeyEndpoint<Parameters<typeof getPasskey>[0]>('generate-authenticate-options')
  await passkeyEndpoint('verify-authentication', { body: { response: await getPasskey(options) } })
  auth.$store.notify('$sessionSignal')
}

export async function signUp(name: string): Promise<void> {
  const query = { name, context: name }
  const options = await passkeyEndpoint<Parameters<typeof createPasskey>[0]>('generate-register-options', { query })
  const response = await createPasskey(options)
  await passkeyEndpoint('verify-registration', { body: { response, name, createSession: true } })
  auth.$store.notify('$sessionSignal')
}

/** Asks for the passkey. What it signs is only valid for this request with this selection. */
export async function confirmPresentation(id: string, json: PresentationSelection) {
  const options = await unwrap(api.requests[':id'].confirmation.$post({ param: { id }, json }))
  try {
    return await getPasskey(options)
  } catch (error) {
    // Often not the choice of the user, such as when Android doesn't accept the app for the wallet
    throw new Error(`Nothing was shared. ${(error as Error).message}`, { cause: error })
  }
}

/** Asks for the passkey, and then revokes the attestations of the wallet. Returns when that was, in milliseconds. */
export async function revokeWallet(): Promise<number> {
  const confirmation = await getPasskey(await unwrap(api.wallet.revocation.$post())).catch((cause) => {
    throw new Error(`Nothing was revoked. ${(cause as Error).message}`, { cause })
  })
  return (await unwrap(api.wallet.revoke.$post({ json: { confirmation } }))).revokedAt
}

/** Asks for the passkey, and then deletes the wallet on the server. */
export async function deleteWallet(): Promise<void> {
  const options = await unwrap(api.wallet.deletion.$post())
  const confirmation = await getPasskey(options).catch((cause) => {
    throw new Error(`Nothing was deleted. ${(cause as Error).message}`, { cause })
  })
  await unwrap<unknown>(api.wallet.delete.$post({ json: { confirmation } }))
  for (const { id } of options.allowCredentials ?? []) {
    await forgetPasskey(options.rpId ?? new URL(WALLET_URL).hostname, id)
  }
}
