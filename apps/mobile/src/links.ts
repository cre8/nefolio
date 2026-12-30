import * as Linking from 'expo-linking'
import { useEffect, useState } from 'react'
import { WALLET_URL } from './api.ts'

export type IncomingLink = { type: 'request' | 'authorization-response'; url: string }

/** What a link that opened the app is for. `undefined` when it only opens the app. */
export function readLink(url: string): IncomingLink | undefined {
  if (url.startsWith(`${WALLET_URL}/callback`)) return { type: 'authorization-response', url }
  return /^(openid4vp|openid-credential-offer|haip|haip-vp|haip-vci|eudi-openid4vp):/i.test(url)
    ? { type: 'request', url }
    : undefined
}

/** The last link that opened the app, until it is handled. The user may have to sign in first. */
export function useIncomingLink() {
  const [link, setLink] = useState<IncomingLink>()
  useEffect(() => {
    const receive = (url: string | null) => {
      const link = url && readLink(url)
      if (link) setLink(link)
    }
    Linking.getInitialURL().then(receive)
    const subscription = Linking.addEventListener('url', ({ url }) => receive(url))
    return () => subscription.remove()
  }, [])
  return { link, clearLink: () => setLink(undefined) }
}
