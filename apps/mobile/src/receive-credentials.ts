import type { DcApiIssuanceResponse } from '@wallet/client'
import { type NativeModule, requireOptionalNativeModule } from 'expo'
import { useEffect, useState } from 'react'

declare class ReceiveCredentials extends NativeModule<{ onAuthorizationResponse: (event: { url: string }) => void }> {
  register(title: string, subtitle: string): Promise<void>
  unregister(): Promise<void>
  respond(response: string): Promise<void>
  close(): Promise<void>
  passAuthorizationResponse(url: string): Promise<boolean>
}

/** From `modules/receive-credentials`. Only there on Android. */
const native = requireOptionalNativeModule<ReceiveCredentials>('ReceiveCredentials')

/** Android then offers this wallet when a website has a credential for one, also while the app is closed. */
export const registerReceiving = async () => native?.register('Nefolio', 'Add it to this wallet')

export const unregisterReceiving = async () => native?.unregister()

/** What the website hears when the screen closes. Without it, that is that the user declined. */
export const respondToWebsite = async (response: DcApiIssuanceResponse) => native?.respond(JSON.stringify(response))

export const closeReceiving = async () => native?.close()

/**
 * An issuer returns the user to the app, but the screen that a website opened may be waiting for them. It then comes back to
 * the front. Resolves to `false` when it isn't, so that the app has to finish the issuance.
 */
export const passAuthorizationResponse = async (url: string) => (await native?.passAuthorizationResponse(url)) ?? false

/** Where an issuer returned the user to, once they signed in there. Only listens while `waiting` for it. */
export function useAuthorizationResponse(waiting: boolean): string | undefined {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!waiting) return
    const subscription = native?.addListener('onAuthorizationResponse', ({ url }) => setUrl(url))
    return () => subscription?.remove()
  }, [waiting])
  return url
}
