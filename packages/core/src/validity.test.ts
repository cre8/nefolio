import { deflateSync } from 'node:zlib'
import { base64url } from '@owf/identity-common'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createMemoryTrustListCache } from './memory.ts'
import type { TrustListCache } from './trust-lists.ts'
import { createStatusReader } from './validity.ts'
import { webCrypto } from './webcrypto.ts'

const URI = 'https://issuer.example/status'
const MINUTE = 60 * 1000
const { privateKey, publicKey } = await generateKeyPair('ES256')
const jwk = await exportJWK(publicKey)

let cache: TrustListCache
/** What the issuer has now, and how it answers. */
let issuer: { status: number; ttl?: number; exp?: number; padding?: string; fault?: 'offline' | 'silent' }
let requests: string[]

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z'), toFake: ['Date'] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  cache = createMemoryTrustListCache()
  issuer = { status: 0, ttl: 3600 }
  requests = []
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const sign = (uri: string) => {
  const { status, ttl, exp, padding } = issuer
  const lst = base64url.encode(deflateSync(new Uint8Array([status])))
  return new SignJWT({ status_list: { bits: 8, lst }, sub: uri, ttl, exp, padding })
    .setProtectedHeader({ alg: 'ES256', typ: 'statuslist+jwt', jwk })
    .setIssuedAt(Math.floor(Date.now() / 1000))
    .sign(privateKey)
}

const fetch = (async (url: string, init: { signal: AbortSignal }) => {
  requests.push(String(url))
  if (issuer.fault === 'offline') throw new Error('Offline')
  if (issuer.fault === 'silent' && url === URI) {
    await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
  }
  return new Response(await sign(String(url)), { headers: { 'Content-Type': 'application/statuslist+jwt' } })
}) as never

/** As for one request of a client. */
const read = (options: { fresh?: boolean; cache?: TrustListCache | undefined } = {}, uri = URI) =>
  createStatusReader({ fetch, crypto: webCrypto, cache, ...options })({ uri, idx: 0 })
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms)

test('loads a list again after five minutes, although it allows more', async () => {
  expect(await read()).toBe('valid')
  issuer.status = 1
  wait(5 * MINUTE - 1)
  expect(await read()).toBe('valid')
  expect(requests).toHaveLength(1)
  wait(1)
  expect(await read()).toBe('revoked')
  expect(requests).toHaveLength(2)
})

test.each([
  ['ttl', () => ({ ttl: 30 })],
  ['exp', () => ({ ttl: undefined, exp: Math.floor(Date.now() / 1000) + 30 })],
])('loads it earlier when its %s says so, and does not use the old one then', async (_, lifetime) => {
  issuer = { status: 1, ...lifetime() }
  expect(await read()).toBe('revoked')
  wait(29_000)
  expect(await read()).toBe('revoked')
  expect(requests).toHaveLength(1)
  issuer.fault = 'offline'
  wait(1000)
  expect(await read()).toBe('unknown')
  expect(requests).toHaveLength(2)
})

test('uses a list for longer when it can not be loaded, but only as long as it allows', async () => {
  issuer = { status: 1, ttl: 600 }
  await read()
  issuer.fault = 'offline'
  wait(5 * MINUTE)
  expect(await read()).toBe('revoked')
  // Not asked again right after a failure
  wait(MINUTE - 1)
  expect(await read()).toBe('revoked')
  expect(requests).toHaveLength(2)
  wait(4 * MINUTE + 1)
  expect(await read()).toBe('unknown')
  expect(await read()).toBe('unknown')
  expect(requests).toHaveLength(3)

  issuer.fault = undefined
  wait(MINUTE)
  expect(await read()).toBe('revoked')
})

test('does not use a list without any date for longer than usual', async () => {
  issuer = { status: 1 }
  await read()
  issuer.fault = 'offline'
  wait(5 * MINUTE)
  expect(await read()).toBe('unknown')
})

test('loads it at once when asked to, and says when that fails', async () => {
  await read()
  issuer.status = 1
  expect(await read({ fresh: true })).toBe('revoked')
  expect(await read()).toBe('revoked')
  expect(requests).toHaveLength(2)

  issuer.fault = 'offline'
  expect(await read({ fresh: true })).toBe('unknown')
  expect(await read()).toBe('revoked')
})

test('checks the signature of a list from the cache', async () => {
  issuer.status = 1
  await read()
  const key = `status:${URI}`
  const state = await cache.get(key)
  const [header, , signature] = state?.statusList?.jwt.split('.') ?? []
  issuer.status = 0
  const [, payload] = (await sign(URI)).split('.')
  const forged = { jwt: [header, payload, signature].join('.'), loadedAt: Date.now() }
  await cache.put({ url: key, checkedAt: Date.now(), statusList: forged })
  issuer.status = 2
  expect(await read()).toBe('suspended')

  // Nor one of another address
  const other = { jwt: await sign('https://other.example/status'), loadedAt: Date.now() }
  await cache.put({ url: key, checkedAt: Date.now(), statusList: other })
  await read()
  expect(requests).toHaveLength(3)
})

test('uses a huge list, but does not keep it', async () => {
  issuer = { status: 1, ttl: 3600, padding: 'x'.repeat(600 * 1024) }
  expect(await read()).toBe('revoked')
  expect(await cache.get(`status:${URI}`)).toBeUndefined()
  const uri = `https://issuer.example/${'x'.repeat(3000)}`
  issuer.padding = undefined
  expect(await read({}, uri)).toBe('revoked')
  expect(await cache.get(`status:${uri}`)).toBeUndefined()
})

test('does not go back to the previous list after one that is too large to keep', async () => {
  await read()
  issuer = { status: 1, ttl: 3600, padding: 'x'.repeat(600 * 1024) }
  expect(await read({ fresh: true })).toBe('revoked')
  expect(await read()).toBe('revoked')
  issuer.fault = 'offline'
  expect(await read()).toBe('unknown')
})

test('uses a list also when it can not be saved', async () => {
  issuer.status = 1
  const put = async () => {
    throw new Error('Too many queries')
  }
  expect(await read({ cache: { ...cache, put } })).toBe('revoked')
})

test('gives up on a list that takes too long, without the others', async () => {
  const timeout = AbortSignal.timeout
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50))
  issuer = { status: 1, ttl: 3600, fault: 'silent' }
  const readStatus = createStatusReader({ fetch, crypto: webCrypto, cache })
  const uris = [URI, 'https://other.example/status']
  expect(await Promise.all(uris.map((uri) => readStatus({ uri, idx: 0 })))).toEqual(['unknown', 'revoked'])
})

test('loads the lists each time without a cache', async () => {
  await read({ cache: undefined })
  issuer.status = 1
  expect(await read({ cache: undefined })).toBe('revoked')
})
