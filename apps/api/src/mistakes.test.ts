import type { PresentationRequest, PresentationSelection } from '@wallet/core'
import { createTestParties } from '@wallet/test-parties'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createRateLimits, LIMITS } from './rate-limits.ts'
import { createRemoteSigners } from './remote-signer.ts'
import { type Database, holderKey, pendingRequest, verification } from './schema.ts'
import { createSignerApp } from './signer-app.ts'
import { createSoftwarePasskey } from './software-passkey.ts'

const origin = 'https://wallet.example'
const token = 't'.repeat(32)
const notConfirmed = { status: 403, body: { error: 'not_confirmed' } }
const unsupported = { status: 422, body: { error: 'unsupported' } }

let db: Database
let app: ReturnType<typeof createApp>
let parties: Awaited<ReturnType<typeof createTestParties>>
/** Changes what the API sends to the signer. */
let onSigner: (body: Record<string, unknown>) => Record<string, unknown>

/** With `signer`, it runs as a service of its own, which decides for itself whether it allows mistakes. */
async function start({ api = true, signer }: { api?: boolean; signer?: boolean } = {}) {
  db = await openDatabase(':memory:')
  onSigner = (body) => body
  const signerApp = createSignerApp({
    ...{ db: await openDatabase(':memory:'), token, keyEncryptionSecret: 'k'.repeat(32), webUrl: origin },
    allowMistakes: signer,
  })
  const remote = createRemoteSigners({
    ...{ db, url: 'http://signer', token, webUrl: origin },
    fetch: async (request) => {
      if (request.method !== 'POST') return signerApp.fetch(request)
      const body = JSON.stringify(onSigner(await request.json()))
      return signerApp.fetch(new Request(request.url, { method: 'POST', headers: request.headers, body }))
    },
  })
  const isRemote = signer !== undefined
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
    loadStatusList: async (uri) => (await app.request(new URL(uri).pathname)).text(),
  })
  app = createApp({
    ...{ db, webUrl: origin, trustLists: [], allowMistakes: api },
    signers: isRemote ? remote.signers : undefined,
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin, enroll: isRemote ? remote.enroll : undefined }),
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
  return signUp()
}

async function request(cookie: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`${origin}${path}`, {
    method,
    headers: { origin, cookie, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const cookies = response.headers.getSetCookie().map((value) => value.split(';')[0])
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : undefined, cookie: cookies.join('; ') }
}

async function signUp() {
  const key = await createSoftwarePasskey('alice')
  const options = await request('', 'GET', '/api/auth/passkey/generate-register-options?name=alice&context=alice')
  const response = await key.register(options.body, { origin })
  const body = { response, name: 'alice', createSession: true }
  const { cookie } = await request(options.cookie, 'POST', '/api/auth/passkey/verify-registration', body)
  const call = (method: string, path: string, body?: unknown) => request(cookie, method, path, body)
  const receive = async (options?: Parameters<typeof parties.createOffer>[0], answer = {}) => {
    const offer = await call('POST', '/api/requests', { input: parties.createOffer(options) })
    return { offer: offer.body, result: await call('POST', `/api/requests/${offer.body.id}/approve`, answer) }
  }
  const ask = async (options?: Parameters<typeof parties.createPresentationRequest>[0]) => {
    const { id, url } = parties.createPresentationRequest(options)
    const { body: view } = await call('POST', '/api/requests', { input: url })
    return { id, view, path: `/api/requests/${view.id}` }
  }
  const confirm = async (path: string, selection: PresentationSelection) =>
    key.confirm((await call('POST', `${path}/confirmation`, selection)).body)
  return { key, call, receive, ask, confirm }
}
type User = Awaited<ReturnType<typeof signUp>>

describe.each([
  ['in the API', undefined],
  ['as a service', true],
] as const)('with the signer %s', (_, signer) => {
  let alice: User
  beforeEach(async () => {
    alice = await start({ signer })
  })

  test('makes the mistake that the user confirmed, and says what came of it', async () => {
    await alice.receive()
    for (const responseMode of ['direct_post', 'direct_post.jwt'] as const) {
      const { id, view, path } = await alice.ask({ responseMode })
      expect(view.queries[0].options[0].mistakes).toContain('wrong_nonce')
      const selection = { mistake: 'wrong_nonce' } as const
      const confirmation = await alice.confirm(path, selection)
      const mistake = { type: 'wrong_nonce', outcome: 'refused' }
      expect(await alice.call('POST', `${path}/approve`, { ...selection, confirmation })).toMatchObject({
        body: { error: 'verifier_error', mistake },
      })
      expect(parties.outcome(id)).toEqual({ status: 'invalid', error: 'Wrong nonce' })
      expect((await alice.call('GET', '/api/history')).body).toContainEqual(expect.objectContaining({ mistake }))
    }
  })

  test('neither adds, changes nor removes a mistake after the confirmation', async () => {
    await alice.receive()
    const attempts: [confirmed: PresentationSelection, sent: PresentationSelection][] = [
      [{}, { mistake: 'wrong_nonce' }],
      [{ mistake: 'wrong_nonce' }, { mistake: 'wrong_audience' }],
      [{ mistake: 'wrong_nonce' }, {}],
    ]
    for (const [confirmed, sent] of attempts) {
      const { id, path } = await alice.ask()
      const confirmation = await alice.confirm(path, confirmed)
      expect(await alice.call('POST', `${path}/approve`, { ...sent, confirmation })).toMatchObject(notConfirmed)
      expect(parties.outcome(id)).toEqual({ status: 'pending' })
    }
    // And none without a confirmation
    const { path } = await alice.ask()
    expect(await alice.call('POST', `${path}/approve`, { mistake: 'no_key_binding' })).toMatchObject(notConfirmed)
  })

  test('only knows the mistakes of the list, and those that fit', async () => {
    const { offer } = await alice.receive()
    const { path } = await alice.ask()
    for (const mistake of ['reveal_everything', 'expired_proof', '']) {
      expect(await alice.call('POST', `${path}/confirmation`, { mistake })).toMatchObject({ status: 400 })
    }
    const confirmation = await alice.confirm(path, { mistake: 'wrong_session_transcript' })
    const body = { mistake: 'wrong_session_transcript', confirmation }
    expect(await alice.call('POST', `${path}/approve`, body)).toMatchObject({ body: { error: 'invalid_request' } })
    expect(offer.mistakes).toContain('expired_proof')
  })

  test('receives nothing with a mistake that the issuer refuses, and leaves no keys', async () => {
    for (const type of ['revoked_wallet_attestation', 'wrong_proof_key', 'wrong_dpop_proof']) {
      const { result } = await alice.receive({}, { mistake: type })
      expect(result.body).toMatchObject({ error: 'issuer_error', mistake: { type, outcome: 'refused' } })
    }
    expect((await alice.call('GET', '/api/credentials')).body).toEqual([])
    expect(await db.select().from(holderKey)).toEqual([])
    // The entry is only used for this
    expect((await alice.receive()).result.status).toBe(200)
  })

  test('remembers the mistake while the user signs in at the issuer', async () => {
    const { result } = await alice.receive({ grant: 'authorization_code' }, { mistake: 'wrong_pkce_verifier' })
    const url = await parties.signIn(result.body.url)
    expect((await alice.call('POST', '/api/authorization-responses', { url })).body).toMatchObject({
      error: 'issuer_error',
      mistake: { type: 'wrong_pkce_verifier', outcome: 'refused' },
    })
  })
})

describe('where mistakes are not allowed', () => {
  test('the API offers none and refuses them', async () => {
    const alice = await start({ api: false })
    const { offer } = await alice.receive()
    const { view, path } = await alice.ask()
    expect(JSON.stringify([offer, view])).not.toContain('mistake')
    const selection = { mistake: 'wrong_nonce' } as const
    expect(await alice.call('POST', `${path}/confirmation`, selection)).toMatchObject(unsupported)
    expect(await alice.call('POST', `${path}/approve`, selection)).toMatchObject(unsupported)
    expect((await alice.receive({}, { mistake: 'expired_proof' })).result).toMatchObject(unsupported)
  })

  test('the signer refuses them on its own, whatever the API says', async () => {
    const alice = await start({ signer: false })
    await alice.receive()
    const { id, path } = await alice.ask()
    const selection = { mistake: 'wrong_nonce' } as const
    expect(await alice.call('POST', `${path}/confirmation`, selection)).toMatchObject(unsupported)
    const confirmation = await alice.confirm(path, {})
    const body = { ...selection, confirmation }
    expect(await alice.call('POST', `${path}/approve`, body)).toMatchObject(unsupported)
    expect(parties.outcome(id)).toEqual({ status: 'pending' })
  })
})

test('a signer from before is not believed to have made a mistake', async () => {
  const alice = await start({ signer: true })
  await alice.receive()
  // It drops the fields that it does not know
  onSigner = ({ selection, ...body }) => {
    if (!selection) return body
    const { mistake: _, ...known } = selection as PresentationSelection
    return { ...body, selection: known }
  }
  const { id, path } = await alice.ask()
  const selection = { mistake: 'wrong_nonce' } as const
  const confirmation = await alice.confirm(path, selection)
  const answer = await alice.call('POST', `${path}/approve`, { ...selection, confirmation })
  expect(answer).toMatchObject({ ...unsupported, body: { message: expect.stringContaining('signer') } })
  expect(parties.outcome(id)).toEqual({ status: 'pending' })
})

test('a confirmation without a mistake is for the same as before there were any', async () => {
  const alice = await start()
  await alice.receive()
  const { path } = await alice.ask()
  const { challenge } = (await alice.call('POST', `${path}/confirmation`, {})).body
  const [row] = await db.select().from(pendingRequest)
  const pending = row?.data as PresentationRequest
  const stored = (await db.select().from(verification)).find(({ identifier }) => identifier.endsWith(pending.id))
  const text = JSON.stringify([stored?.value, 'presentation', pending.id, pending, [], []])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  expect(challenge).toBe(Buffer.from(digest).toString('base64url'))
})

test('the status list is signed once, and has a limit for each network', async () => {
  await start()
  const limits = createRateLimits()
  const limited = createApp({
    ...{ db, webUrl: origin, trustLists: [], limits },
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin }),
    fetch: async () => new Response(),
    clientAddress: (request) => request.headers.get('x-address') ?? undefined,
  })
  const get = (address: string) =>
    limited.request('/api/wallet-provider/status-list', { headers: { 'x-address': address } })
  const sign = vi.spyOn(crypto.subtle, 'sign')
  const first = await (await get('192.0.2.1')).text()
  const signed = sign.mock.calls.length
  for (let count = 1; count < LIMITS.statusList.burst; count++) {
    expect(await (await get('192.0.2.1')).text()).toBe(first)
  }
  expect(sign.mock.calls.length).toBe(signed)
  const refused = await get('192.0.2.1')
  expect(refused.status).toBe(429)
  expect(refused.headers.get('Retry-After')).toBeTruthy()
  expect((await get('192.0.2.2')).status).toBe(200)
})
