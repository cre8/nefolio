import { afterEach, expect, test, vi } from 'vitest'
import { findPresentationRequest } from './authorization-page.ts'
import type { WalletFetch } from './callbacks.ts'
import { fetchImage, limitedFetch } from './limited-fetch.ts'

const url = 'https://issuer.example/'

/** A body without an end, so without a `Content-Length`. */
function endless(init?: ResponseInit) {
  const sent = { bytes: 0, cancelled: false }
  const body = new ReadableStream({
    pull(controller) {
      sent.bytes += 64 * 1024
      controller.enqueue(new Uint8Array(64 * 1024))
    },
    cancel() {
      sent.cancelled = true
    },
  })
  return { sent, fetch: (async () => new Response(body, init)) as unknown as WalletFetch }
}
const answers = (response: () => Response | Promise<Response>) => (async () => response()) as unknown as WalletFetch

afterEach(() => void vi.restoreAllMocks())

test('reads what is within the limit', async () => {
  const response = await limitedFetch(
    answers(() => Response.json({ a: 1 }, { status: 404 })),
    url,
    {}
  )
  expect(response.status).toBe(404)
  expect(await response.json()).toEqual({ a: 1 })
})

test('stops reading a response that has no end', async () => {
  const { sent, fetch } = endless()
  await expect(limitedFetch(fetch, url, {}, 1024 * 1024)).rejects.toThrow('The response is larger than 1024 KB')
  expect(sent.cancelled).toBe(true)
  expect(sent.bytes).toBeLessThan(2 * 1024 * 1024)
})

test('refuses a response that says it is too large', async () => {
  const { sent, fetch } = endless({ headers: { 'Content-Length': '1000000000' } })
  await expect(limitedFetch(fetch, url, {})).rejects.toThrow('larger than 2048 KB')
  expect(sent.bytes).toBeLessThan(1024 * 1024)
})

test('passes on why a request failed', async () => {
  const failure = new TypeError('fetch failed')
  const fetch = answers(() => Promise.reject(failure))
  await expect(limitedFetch(fetch, url, {})).rejects.toBe(failure)
})

test('an image that is too large or fails is left out', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { sent, fetch } = endless({ headers: { 'Content-Type': 'image/png' } })
  expect(await fetchImage(fetch, url)).toBeUndefined()
  expect(sent.cancelled).toBe(true)
  expect(
    await fetchImage(
      answers(() => Promise.reject(new TypeError('fetch failed'))),
      url
    )
  ).toBeUndefined()
  const image = await fetchImage(
    answers(() => new Response('png', { headers: { 'Content-Type': 'image/png' } })),
    url
  )
  expect(image?.headers.get('content-type')).toBe('image/png')
  expect(await image?.text()).toBe('png')
})

test('does not read an authorization page without an end', async () => {
  const { sent, fetch } = endless()
  await expect(findPresentationRequest(fetch, url)).rejects.toThrow('larger than')
  expect(sent.cancelled).toBe(true)
})
