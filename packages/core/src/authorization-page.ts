import type { WalletFetch } from './callbacks.ts'
import { limitedFetch } from './limited-fetch.ts'

const MAX_REDIRECTS = 5
const WALLET_LINK = /\b(?:openid4vp|haip-vp|haip|eudi-openid4vp):\/\/[^\s"'<>\\]+/i

/** The URL that a page redirects to, or `undefined` with the page itself when it doesn't. */
async function open(fetch: WalletFetch, url: string): Promise<{ next?: string; response: Response }> {
  const init = { redirect: 'manual', headers: { Accept: 'text/html' } } as const
  const response = await limitedFetch(fetch, url, init)
  const location = response.headers.get('location')
  if (response.status < 300 || response.status > 399 || !location) return { response }
  return { next: new URL(location, url).href, response }
}

/**
 * Some issuers don't ask the user to sign in, but to present a credential: their authorization page only has a link to
 * open a wallet with a presentation request. A web app can't be opened with such a link, so the wallet looks for it.
 */
export async function findPresentationRequest(
  fetch: WalletFetch,
  authorizationUrl: string
): Promise<string | undefined> {
  const { origin } = new URL(authorizationUrl)
  let url = authorizationUrl
  for (let count = 0; count <= MAX_REDIRECTS; count++) {
    const { next, response } = await open(fetch, url)
    if (next === undefined) {
      const page = response.ok ? await response.text() : ''
      return WALLET_LINK.exec(page)?.[0].replaceAll('&amp;', '&')
    }
    if (WALLET_LINK.test(next)) return next
    // Another site is where the user signs in
    if (new URL(next).origin !== origin) return undefined
    url = next
  }
  return undefined
}

/** Follows the redirects after a presentation for the user, up to where the issuer returns them to the wallet. */
export async function followToWallet(
  fetch: WalletFetch,
  start: string,
  redirectUri: string
): Promise<string | undefined> {
  const isWallet = (url: string) => {
    const { origin, pathname } = new URL(url)
    return origin + pathname === redirectUri
  }
  let url = start
  for (let count = 0; count <= MAX_REDIRECTS; count++) {
    if (isWallet(url)) return url
    const { next } = await open(fetch, url)
    if (next === undefined) return undefined
    url = next
  }
  return undefined
}
