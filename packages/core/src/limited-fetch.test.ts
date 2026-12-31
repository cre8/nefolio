import { afterEach, expect, test, vi } from 'vitest'
import { findPresentationRequest } from './authorization-page.ts'
import type { WalletFetch } from './callbacks.ts'
import { fetchCheckedImage, fetchImage, limitedFetch } from './limited-fetch.ts'
import { webCrypto } from './webcrypto.ts'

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

test('an image that can not be loaded or says it is too large is left out', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const large = endless({ headers: { 'Content-Type': 'image/png', 'Content-Length': '1000000000' } })
  expect(await fetchImage(large.fetch, url)).toBeUndefined()
  expect(large.sent.cancelled).toBe(true)
  const missing = endless({ status: 404 })
  expect(await fetchImage(missing.fetch, url)).toBeUndefined()
  expect(missing.sent.cancelled).toBe(true)
  const failing = answers(() => Promise.reject(new TypeError('fetch failed')))
  expect(await fetchImage(failing, url)).toBeUndefined()
})

test('passes an image on without keeping it in memory, and cuts it off when it is too large', async () => {
  const png = answers(() => new Response('png', { headers: { 'Content-Type': 'image/png' } }))
  const image = await fetchImage(png, url)
  expect(image?.headers.get('content-type')).toBe('image/png')
  expect(await image?.text()).toBe('png')

  const { sent, fetch } = endless({ headers: { 'Content-Type': 'image/png' } })
  const large = await fetchImage(fetch, url)
  await new Promise((resolve) => setTimeout(resolve))
  // Nobody read it yet
  expect(sent.bytes).toBeLessThan(512 * 1024)
  await expect(large?.arrayBuffer()).rejects.toThrow('The image is larger than 5120 KB')
  expect(sent.cancelled).toBe(true)
  expect(sent.bytes).toBeLessThan(6 * 1024 * 1024)
})

test('leaves out a larger image with a hash, as it has to be kept in memory', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const load = async (size: number) => {
    const bytes = new Uint8Array(size)
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('base64')
    return fetchCheckedImage(
      answers(() => new Response(bytes)),
      url,
      `sha256-${hash}`,
      webCrypto
    )
  }
  expect((await (await load(512 * 1024))?.arrayBuffer())?.byteLength).toBe(512 * 1024)
  expect(await load(512 * 1024 + 1)).toBeUndefined()
})

test('does not read an authorization page without an end', async () => {
  const { sent, fetch } = endless()
  await expect(findPresentationRequest(fetch, url)).rejects.toThrow('larger than')
  expect(sent.cancelled).toBe(true)
})
