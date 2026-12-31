export const SERVER_PRIVACY =
  'Whoever runs the server of a wallet can read its credentials. So you can run your own, and use it instead.'
export const SERVER_WALLETS = "Each server has its own wallets, so you can't open a wallet of one on another."

/**
 * The origin of what the user typed, which can be without `https://`. Browsers also allow passkeys on `localhost` without
 * https, but Android doesn't.
 */
export function parseServer(input: string, { allowLocalhost = false } = {}): string {
  const text = input.trim()
  const isLocal = (url: URL) => allowLocalhost && url.hostname === 'localhost'
  const invalid = 'This is not the address of a server.'
  if (/\s/.test(text)) throw new Error(invalid)
  let url: URL
  try {
    const hasProtocol = /^[a-z][a-z\d+.-]*:\/\//i.test(text)
    url = new URL(hasProtocol ? text : `https://${text}`)
    if (!hasProtocol && isLocal(url)) url = new URL(`http://${text}`)
  } catch {
    throw new Error(invalid)
  }
  // Chrome accepts characters that no host can have, and encodes them
  if (url.hostname.includes('%')) throw new Error(invalid)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(url)))
    throw new Error('The server needs https, as passkeys only work with it.')
  return url.origin
}
