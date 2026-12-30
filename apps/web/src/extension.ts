import type { DcApiIssuanceResponse, DcApiRequest, DcApiResponse } from '@wallet/core'

/**
 * The browser extension (`apps/extension`) opens the wallet in a window of its own when a website asks for something. It
 * talks to this page with messages of the page to itself, which no other website can send.
 */
type ExtensionRequest = { type: 'link'; url: string } | ({ type: 'dc-api' } & DcApiRequest)

const send = (message: object) => window.postMessage({ to: 'nefolio-extension', ...message }, window.location.origin)

/** Whether this window was opened by the extension. */
let attached = false
let started = false

/** Calls back with what the website asked for. Never does without the extension, or when the user opened the wallet. */
export function onExtensionRequest(callback: (request: string | DcApiRequest) => void): void {
  // The extension only gives it once
  if (started) return
  started = true
  window.addEventListener('message', ({ source, data }) => {
    if (source !== window || data?.to !== 'nefolio') return
    attached = data.attached === true
    const request = data.request as ExtensionRequest | undefined
    if (!request) return
    if (request.type === 'link') callback(request.url)
    else callback({ protocol: request.protocol, data: request.data, origin: request.origin })
  })
  send({ type: 'ready' })
}

/** Gives the website the response for it, but leaves this window open. */
export function answerExtensionRequest(response: DcApiIssuanceResponse): void {
  if (attached) send({ type: 'answer', response })
}

/**
 * Returns the user to the website, with the response for it if there is one, and closes this window. Returns `false` when
 * it was not opened by the extension.
 */
export function finishExtensionRequest(result: { response?: DcApiResponse; redirectUri?: string } = {}): boolean {
  if (attached) send({ type: 'finish', response: result.response, redirectUri: result.redirectUri })
  return attached
}
