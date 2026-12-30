/**
 * Runs in the page itself, to answer its calls to the Digital Credentials API. Everything here can be seen and changed by
 * the page, so nothing depends on it: `content.js` passes the call on, and `background.js` adds which website it is from.
 */
const OPENID4VP = ['openid4vp-v1-signed', 'openid4vp-v1-unsigned']
const PRESENTATION = [...OPENID4VP, 'org-iso-mdoc']
const ISSUANCE = ['openid4vci-v1']
const PROTOCOLS = [...PRESENTATION, ...ISSUANCE]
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

/** The first of the requests with one of the protocols, which can also be missing or not be a list. */
const find = (/** @type {any} */ requests, /** @type {string[]} */ protocols) =>
  Array.isArray(requests)
    ? requests.find((request) => protocols.includes(request?.protocol) && typeof request.data === 'object')
    : undefined

/**
 * Has the wallet answer the request, or Chrome when the user prefers that.
 *
 * @param {{ protocol: string, data: object }} request
 * @param {{ signal?: AbortSignal, hasNative: boolean, callNative: () => any, refused: string }} options
 */
function ask(request, { signal, hasNative, callNative, refused }) {
  return new Promise((resolve, reject) => {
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
      else reject(new DOMException(refused, 'NotAllowedError'))
    })
    const data = JSON.parse(JSON.stringify(request.data))
    send({ type: 'dc-api', callId, protocol: request.protocol, data, hasNative })
  })
}

if (CredentialsContainer) {
  const { get, create } = CredentialsContainer.prototype
  const { DigitalCredential } = /** @type {any} */ (window)
  const allows = DigitalCredential.userAgentAllowsProtocol
  /** Chrome could present credentials before it could issue them. */
  const issuesNatively = hasNative && ISSUANCE.some((protocol) => allows?.call(DigitalCredential, protocol))
  if (hasNative) {
    DigitalCredential.userAgentAllowsProtocol = (/** @type {string} */ protocol) =>
      PROTOCOLS.includes(protocol) || (allows?.call(DigitalCredential, protocol) ?? false)
  }

  CredentialsContainer.prototype.get = function (/** @type {any} */ options) {
    const callNative = () => get.call(this, options)
    const requests = options?.digital?.requests
    // With OpenID4VP a website can ask for every format and say more about itself, and older wallets only know that
    const request = find(requests, OPENID4VP) ?? find(requests, PRESENTATION)
    // Passkeys, passwords, and what this wallet can't answer
    if (!request) return callNative()
    const refused = 'The user did not share a credential.'
    return ask(request, { signal: options.signal, hasNative, callNative, refused })
  }

  CredentialsContainer.prototype.create = function (/** @type {any} */ options) {
    const callNative = () => create.call(this, options)
    const request = find(options?.digital?.requests, ISSUANCE)
    if (!request) return callNative()
    const refused = 'The user did not add the credential.'
    return ask(request, { signal: options.signal, hasNative: issuesNatively, callNative, refused })
  }
}

// In a new window `content.js` would not see it
const open = window.open
window.open = function (url, ...rest) {
  if (!WALLET_LINK.test(String(url ?? ''))) return open.call(this, url, ...rest)
  window.location.href = String(url)
  return null
}
