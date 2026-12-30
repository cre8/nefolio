/**
 * Runs in the page itself, to answer its calls to the Digital Credentials API. Everything here can be seen and changed by
 * the page, so nothing depends on it: `content.js` passes the call on, and `background.js` adds which website it is from.
 */
const OPENID4VP = ['openid4vp-v1-signed', 'openid4vp-v1-unsigned']
const PROTOCOLS = [...OPENID4VP, 'org-iso-mdoc']
const WALLET_LINK = /^\s*(openid4vp|openid-credential-offer|haip|haip-vp|haip-vci|eudi-openid4vp):/i

const { CredentialsContainer, DOMException } = window
/** Whether the browser itself has the API. */
const hasNative = 'DigitalCredential' in window
/** @type {Map<string, (message: any) => void>} */
const calls = new Map()

window.addEventListener('message', ({ source, data }) => {
  if (source === window && data?.to === 'nefolio-page') calls.get(data.callId)?.(data)
})

const send = (/** @type {object} */ message) =>
  window.postMessage({ to: 'nefolio-extension', ...message }, window.location.origin)

/** Before the page has seen the API: some websites only offer it when it is there. */
if (CredentialsContainer && !hasNative) {
  // biome-ignore lint/complexity/noStaticOnlyClass: as in the browsers that have it
  class DigitalCredential {
    static userAgentAllowsProtocol(/** @type {string} */ protocol) {
      return PROTOCOLS.includes(protocol)
    }
  }
  Object.defineProperty(window, 'DigitalCredential', { value: DigitalCredential, configurable: true, writable: true })
}

function toCredential(/** @type {{ protocol: string, data: object }} */ { protocol, data }) {
  const { prototype } = /** @type {any} */ (window).DigitalCredential
  const json = { protocol, data }
  return Object.create(prototype, {
    id: { value: '', enumerable: true },
    type: { value: 'digital', enumerable: true },
    protocol: { value: protocol, enumerable: true },
    data: { value: data, enumerable: true },
    toJSON: { value: () => json },
  })
}

if (CredentialsContainer) {
  const native = CredentialsContainer.prototype.get

  CredentialsContainer.prototype.get = function get(/** @type {any} */ options) {
    const callNative = () => native.call(this, options)
    const requests = options?.digital?.requests
    const find = (/** @type {string[]} */ protocols) =>
      Array.isArray(requests)
        ? requests.find((request) => protocols.includes(request?.protocol) && typeof request.data === 'object')
        : undefined
    // With OpenID4VP a website can ask for every format and say more about itself, and older wallets only know that
    const request = find(OPENID4VP) ?? find(PROTOCOLS)
    // Passkeys, passwords, and what this wallet can't answer
    if (!request) return callNative()

    return new Promise((resolve, reject) => {
      /** @type {AbortSignal | undefined} */
      const signal = options.signal
      signal?.throwIfAborted()
      const callId = crypto.randomUUID()
      const abort = () => {
        calls.delete(callId)
        send({ type: 'abort', callId })
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      calls.set(callId, ({ native, response }) => {
        calls.delete(callId)
        signal?.removeEventListener('abort', abort)
        if (native) resolve(callNative())
        else if (response) resolve(toCredential(response))
        else reject(new DOMException('The user did not share a credential.', 'NotAllowedError'))
      })
      const data = JSON.parse(JSON.stringify(request.data))
      send({ type: 'dc-api', callId, protocol: request.protocol, data, hasNative })
    })
  }
}

// In a new window `content.js` would not see it
const open = window.open
window.open = function (url, ...rest) {
  if (!WALLET_LINK.test(String(url ?? ''))) return open.call(this, url, ...rest)
  window.location.href = String(url)
  return null
}
