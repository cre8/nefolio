import type { DcApiIssuanceResponse, DcApiRequest, DcApiResponse } from '@wallet/core'
import { useEffect, useSyncExternalStore } from 'react'

/**
 * The browser extension (`apps/extension`) opens the wallet in a window of its own when a website asks for something. It
 * talks to this page with messages of the page to itself, which no other website can send.
 */
type ExtensionRequest = { type: 'link'; url: string } | ({ type: 'dc-api' } & DcApiRequest)

const send = (message: object) => window.postMessage({ to: 'nefolio-extension', ...message }, window.location.origin)

/**
 * The request while the user signs in. The extension only gives it once, and only then says that it opened this window. So
 * it has to outlast a reload, or a look at another page of the wallet.
 */
const KEY = 'extension-request'

/** Whether this window was opened by the extension. */
let attached = false
let started = false
let waiting: ExtensionRequest | undefined
let onRequest: ((request: string | DcApiRequest) => void) | undefined
const listeners = new Set<() => void>()

function connect(): void {
  if (started) return
  started = true
  window.addEventListener('message', ({ source, data }) => {
    if (source !== window || data?.to !== 'nefolio') return
    attached = data.attached === true
    if (attached) {
      const kept = sessionStorage.getItem(KEY)
      waiting = data.request ?? (kept ? JSON.parse(kept) : undefined)
      if (data.request && !onRequest) sessionStorage.setItem(KEY, JSON.stringify(data.request))
    }
    for (const listener of listeners) listener()
    deliver()
  })
  send({ type: 'ready' })
}

function deliver(): void {
  if (!waiting || !onRequest) return
  const request = waiting
  waiting = undefined
  sessionStorage.removeItem(KEY)
  if (request.type === 'link') onRequest(request.url)
  else onRequest({ protocol: request.protocol, data: request.data, origin: request.origin })
}

/** Calls back with what the website asked for. Never does without the extension, or when the user opened the wallet. */
export function onExtensionRequest(callback: (request: string | DcApiRequest) => void): void {
  onRequest = callback
  connect()
  deliver()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Whether a website waits for this window. Also works before the user signed in, and keeps the request until then. */
export function useOpenedByExtension(): boolean {
  useEffect(connect, [])
  return useSyncExternalStore(subscribe, () => attached)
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
