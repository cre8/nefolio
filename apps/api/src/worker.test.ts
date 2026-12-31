import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { createTestParties } from '@wallet/test-parties'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createSoftwarePasskey } from './software-passkey.ts'
import worker, { type Env } from './worker.ts'

const ORIGIN = 'https://wallet.example'

/** As much of D1 as Drizzle uses. */
function createD1() {
  const sqlite = new DatabaseSync(':memory:')
  const folder = new URL('../drizzle/', import.meta.url)
  for (const file of readdirSync(folder).filter((name) => name.endsWith('.sql'))) {
    sqlite.exec(readFileSync(new URL(file, folder), 'utf8'))
  }
  const prepare = (query: string, params: SQLInputValue[] = []) => {
    const all = () => sqlite.prepare(query).all(...params)
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      all: async () => ({ success: true, results: all() }),
      run: async () => ({ success: true, results: all(), meta: {} }),
      raw: async () => {
        const statement = sqlite.prepare(query)
        statement.setReturnArrays(true)
        return statement.all(...params)
      },
    }
  }
  return { prepare } as unknown as Env['DB']
}

let env: Env
let known: Awaited<ReturnType<typeof createTestParties>>
let other: Awaited<ReturnType<typeof createTestParties>>

beforeEach(async () => {
  known = await createTestParties({ baseUrl: 'https://known.example' })
  other = await createTestParties({ baseUrl: 'https://other.example' })
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const request = new Request(String(url), init)
    return (request.url.startsWith('https://other.example') ? other : known).app.fetch(request)
  })
  env = {
    ...{ DB: createD1(), AUTH_SECRET: 'a'.repeat(32), ALLOW_LOCAL_PARTIES: 'false', ALLOW_OWN_SETTINGS: 'true' },
    ALLOW_MISTAKES: 'true',
    ALLOW_SIGN_UP: 'true',
    ...{ TRUST_LISTS: known.trustListUrls.join(' '), CATALOGS: 'none', REQUIRE_TRUSTED_VERIFIERS: 'false' },
    ...{ CLIENT_ID: '', ANDROID_CERT_SHA256: '', COMMIT: '', SENTRY_DSN: '' },
  }
})
afterEach(() => void vi.unstubAllGlobals())

const request = (path: string, init: RequestInit = {}) => {
  const context = { waitUntil() {}, passThroughOnException() {}, props: {} }
  const fetch = worker.fetch as unknown as (request: Request, env: Env, context: object) => Promise<Response>
  return fetch(new Request(ORIGIN + path, init), env, context)
}
const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')

async function signUp(name: string) {
  const passkey = await createSoftwarePasskey(name)
  const options = await request(`/api/auth/passkey/generate-register-options?name=${name}&context=${name}`)
  const response = await request('/api/auth/passkey/verify-registration', {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: cookiesOf(options), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      response: await passkey.register((await options.json()) as never, { origin: ORIGIN }),
      ...{ name, createSession: true },
    }),
  })
  expect(response.status).toBe(200)
  const headers = { cookie: cookiesOf(response), 'Content-Type': 'application/json' }
  const call = async (method: string, path: string, body?: object) => {
    const response = await request(`/api${path}`, { method, headers, body: body && JSON.stringify(body) })
    // biome-ignore lint/suspicious/noExplicitAny: each path has another response
    return { status: response.status, body: (await response.json().catch(() => undefined)) as any }
  }
  return Object.assign(call, { passkey })
}

test('uses the settings of each user on Cloudflare, where every request has an app of its own', async () => {
  const [alice, bob] = [await signUp('alice'), await signUp('bob')]
  const trusts = async (call: typeof alice) => {
    const { url } = other.createPresentationRequest({ signed: true })
    return (await call('POST', '/requests', { input: url })).body.verifier.trust.trusted
  }
  const trustLists = { mode: 'add', sources: other.trustListUrls }
  expect(await alice('PATCH', '/settings', { trustLists, clientId: 'mine' })).toMatchObject({ status: 200 })
  expect(await alice('PATCH', '/settings', { requireTrustedVerifiers: true })).toMatchObject({
    body: { own: { trustLists, clientId: 'mine', requireTrustedVerifiers: true } },
  })
  expect([await trusts(alice), await trusts(bob)]).toEqual([true, false])
  expect((await bob('GET', '/settings')).body).toMatchObject({ allowed: true, own: {} })
  expect((await bob('GET', '/trust-lists')).body).toHaveLength(3)

  for (const value of ['0', 'false']) {
    env.ALLOW_OWN_SETTINGS = value
    expect(await trusts(alice)).toBe(false)
  }
  expect(await alice('PATCH', '/settings', { clientId: 'mine' })).toMatchObject({ status: 422 })
})

test('deletes a wallet on Cloudflare', async () => {
  const [alice, bob] = [await signUp('alice'), await signUp('bob')]
  await alice('PATCH', '/settings', { clientId: 'mine' })
  const { body } = await alice('POST', '/wallet/deletion')
  expect(await alice('POST', '/wallet/delete', { confirmation: await bob.passkey.confirm(body) })).toMatchObject({
    status: 403,
  })
  const again = await alice('POST', '/wallet/deletion')
  const confirmation = await alice.passkey.confirm(again.body)
  expect(await alice('POST', '/wallet/delete', { confirmation })).toMatchObject({ status: 204 })
  expect(await alice('GET', '/settings')).toMatchObject({ status: 401 })
  expect(await bob('GET', '/settings')).toMatchObject({ status: 200 })
})

test('revokes a wallet on Cloudflare, and says so for all requests to an isolate', async () => {
  known = await createTestParties({
    baseUrl: 'https://known.example',
    trustedWalletProviders: async () => [await (await request('/api/wallet-provider/certificate.pem')).text()],
  })
  const alice = await signUp('alice')
  const { id } = (await alice('POST', '/requests', { input: known.createOffer() })).body
  expect(await alice('POST', `/requests/${id}/approve`, {})).toMatchObject({ status: 200 })
  const list = async () => (await request('/api/wallet-provider/status-lists/1')).text()
  const before = await list()
  expect(await list()).toBe(before)
  const confirmation = await alice.passkey.confirm((await alice('POST', '/wallet/revocation')).body)
  const revoked = await alice('POST', '/wallet/revoke', { confirmation })
  expect(revoked).toMatchObject({ status: 200, body: { revokedAt: expect.any(Number) } })
  expect(await list()).not.toBe(before)
  expect((await alice('GET', '/settings')).body.revokedAt).toBe(revoked.body.revokedAt)
  expect(await alice('POST', '/requests', { input: known.createOffer() })).toMatchObject({ status: 403 })
})

test('offers deliberate mistakes on Cloudflare only when the setting says so', async () => {
  const alice = await signUp('alice')
  const mistakes = async () => (await alice('POST', '/requests', { input: known.createOffer() })).body.mistakes
  expect(await mistakes()).toContain('expired_proof')
  for (const value of ['false', '0', '']) {
    env.ALLOW_MISTAKES = value
    expect(await mistakes()).toBeUndefined()
  }
})

test('signs the status list once for all requests to an isolate', async () => {
  const list = async () => (await request('/api/wallet-provider/status-list')).text()
  expect(await list()).toBe(await list())
})

test('only allows new wallets when the setting says exactly that', async () => {
  const signUpStatus = async () =>
    (await request('/api/auth/passkey/generate-register-options?name=a&context=a')).status
  expect(await signUpStatus()).toBe(200)
  for (const value of ['false', 'no', '']) {
    env.ALLOW_SIGN_UP = value
    expect(await (await request('/api/sign-up')).json()).toEqual({ allowed: false })
    expect(await signUpStatus()).toBe(403)
  }
})
