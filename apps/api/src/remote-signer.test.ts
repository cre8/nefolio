import type { PresentationRequest } from '@wallet/core'
import { createTestParties, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, test, vi } from 'vitest'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { checkHasNoKeys, createRemoteSigners } from './remote-signer.ts'
import { credential, type Database, holderKey, passkey, pendingRequest, user, verification } from './schema.ts'
import { createSignerApp } from './signer-app.ts'
import { createSoftwarePasskey } from './software-passkey.ts'

const origin = 'https://wallet.example'
const token = 't'.repeat(32)
const keyEncryptionSecret = 'k'.repeat(32)
const refused = { status: 403, body: { error: 'not_confirmed' } }

let db: Database
let signerDb: Database
let signer: ReturnType<typeof createSignerApp>
let online: boolean
/** Of the signer. */
let answers: string[]
let remote: ReturnType<typeof createRemoteSigners>
let app: ReturnType<typeof createApp>
let parties: Awaited<ReturnType<typeof createTestParties>>

beforeEach(async () => {
  db = await openDatabase(':memory:')
  signerDb = await openDatabase(':memory:')
  signer = createSignerApp({ db: signerDb, token, keyEncryptionSecret, webUrl: origin })
  online = true
  answers = []
  remote = createRemoteSigners({
    db,
    url: 'http://signer',
    webUrl: origin,
    token,
    fetch: async (request) => {
      if (!online) throw new TypeError('fetch failed')
      const response = await signer.fetch(request)
      answers.push(await response.clone().text())
      return response
    },
  })
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  app = createApp({
    db,
    webUrl: origin,
    trustLists: [],
    signers: remote.signers,
    checkSigner: remote.checkHealth,
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin, enroll: remote.enroll }),
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
})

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

async function register(name: string) {
  const key = await createSoftwarePasskey(name)
  const options = await request('', 'GET', `/api/auth/passkey/generate-register-options?name=${name}&context=${name}`)
  const response = await key.register(options.body, { origin })
  const body = { response, name, createSession: true }
  return { key, result: await request(options.cookie, 'POST', '/api/auth/passkey/verify-registration', body) }
}

async function signUp(name: string) {
  const { key, result } = await register(name)
  expect(result.status).toBe(200)
  const [row] = await db.select().from(passkey).where(eq(passkey.credentialID, key.id))
  const call = (method: string, path: string, body?: unknown) => request(result.cookie, method, path, body)
  return { key, call, passkeyId: row?.id ?? '', userId: row?.userId ?? '' }
}
type User = Awaited<ReturnType<typeof signUp>>

async function receive({ call }: User, options?: Parameters<typeof parties.createOffer>[0]) {
  const offer = await call('POST', '/api/requests', { input: parties.createOffer(options) })
  expect(await call('POST', `/api/requests/${offer.body.id}/approve`, {})).toMatchObject({ status: 200 })
}

async function ask({ call }: User, options?: Parameters<typeof parties.createPresentationRequest>[0]) {
  const { id, url } = parties.createPresentationRequest(options)
  return { id, path: `/api/requests/${(await call('POST', '/api/requests', { input: url })).body.id}` }
}

test('keeps the keys and confirmations out of the database of the API', async () => {
  const alice = await signUp('alice')
  await receive(alice)
  const { id, path } = await ask(alice)
  const options = await alice.call('POST', `${path}/confirmation`, {})
  expect(await signerDb.select().from(verification)).toHaveLength(1)
  expect((await db.select().from(verification)).filter(({ identifier }) => identifier.includes(':'))).toEqual([])

  expect(await alice.call('POST', `${path}/approve`, {})).toMatchObject(refused)
  const confirmation = await alice.key.confirm((await alice.call('POST', `${path}/confirmation`, {})).body)
  expect(options.status).toBe(200)
  expect(await alice.call('POST', `${path}/approve`, { confirmation })).toMatchObject({ status: 200 })
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', claims: { given_name: 'Erika' } })

  expect(await db.select().from(holderKey)).toEqual([])
  const keys = await signerDb.select().from(holderKey)
  expect(keys).toHaveLength(3)
  expect(keys.every(({ privateJwk }) => 'encrypted' in privateJwk)).toBe(true)
  // The signer knows no names and no credentials
  expect(await signerDb.select().from(credential)).toEqual([])
  expect(await signerDb.select().from(user)).toMatchObject([{ id: alice.userId, name: 'Wallet' }])

  const [stored] = (await alice.call('GET', '/api/credentials')).body
  await alice.call('DELETE', `/api/credentials/${stored.id}`)
  expect(await signerDb.select().from(holderKey)).toEqual([])
})

test.each([
  ['direct_post.jwt', 'respond'],
  ['direct_post', 'present'],
] as const)(
  'gets the signature of an mdoc only for a response that is not encrypted (%s)',
  async (responseMode, method) => {
    const alice = await signUp('alice')
    await receive(alice, { configurationId: 'pid-mdoc' })
    const { id, path } = await ask(alice, { dcqlQuery: MDOC_DCQL_QUERY, responseMode })
    const confirmation = await alice.key.confirm((await alice.call('POST', `${path}/confirmation`, {})).body)
    answers = []
    expect(await alice.call('POST', `${path}/approve`, { confirmation })).toMatchObject({ status: 200 })
    expect(parties.outcome(id)).toMatchObject({ status: 'verified', encrypted: method === 'respond' })

    // First the id of the approval, and then what was signed
    const [, answer = ''] = answers
    expect(answers).toHaveLength(2)
    const { result } = JSON.parse(answer)
    const presentation = method === 'present' ? result : JSON.parse(result.content).vp_token['pid-mdoc'][0]
    // An empty signature in CBOR
    const isEmpty = Buffer.from(presentation, 'base64url').includes(
      Buffer.concat([Buffer.from([0x58, 64]), Buffer.alloc(64)])
    )
    expect(isEmpty).toBe(method === 'respond')
  }
)

test('adds and removes passkeys in both databases', async () => {
  const alice = await signUp('alice')
  const backup = await createSoftwarePasskey('backup')
  const options = (await alice.call('POST', '/api/passkeys/registration', { name: 'backup' })).body
  const registration = await backup.register(options.registration, { origin })
  const unconfirmed = { name: 'backup', registration, confirmation: await backup.confirm(options.confirmation) }
  expect(await alice.call('POST', '/api/passkeys', unconfirmed)).toMatchObject(refused)
  expect(await db.select().from(passkey)).toHaveLength(1)

  const again = (await alice.call('POST', '/api/passkeys/registration', { name: 'backup' })).body
  const confirmed = {
    name: 'backup',
    registration: await backup.register(again.registration, { origin }),
    confirmation: await alice.key.confirm(again.confirmation),
  }
  expect(await alice.call('POST', '/api/passkeys', confirmed)).toMatchObject({ status: 204 })
  const ids = async (database: Database) =>
    (await database.select().from(passkey)).map(({ credentialID }) => credentialID).sort()
  expect(await ids(db)).toEqual([alice.key.id, backup.id].sort())
  expect(await ids(signerDb)).toEqual(await ids(db))

  // The one from the beginning, which has another id in the signer
  const path = `/api/passkeys/${alice.passkeyId}`
  const confirmation = await backup.confirm((await alice.call('POST', `${path}/removal`)).body)
  expect(await alice.call('POST', `${path}/remove`, { confirmation })).toMatchObject({ status: 204 })
  expect(await ids(db)).toEqual([backup.id])
  expect(await ids(signerDb)).toEqual([backup.id])
  expect(await alice.call('POST', '/api/passkeys/unknown/removal')).toMatchObject({ status: 404 })
})

test('someone who controls the API and its database can not share without the user', async () => {
  const [alice, mallory] = [await signUp('alice'), await signUp('mallory')]
  await receive(alice)
  const { path } = await ask(alice)
  const [row] = await db.select().from(pendingRequest)
  const pending = row?.data as PresentationRequest
  const { signer, startConfirmation } = remote.signers(alice.userId)

  // A passkey of the attacker in the database of the API
  await db.update(passkey).set({ userId: alice.userId }).where(eq(passkey.credentialID, mallory.key.id))
  const forged = await mallory.key.confirm(await startConfirmation(pending, {}))
  await expect(signer.approve(pending, {}, forged)).rejects.toMatchObject({ code: 'not_confirmed' })
  // The same enrolled in the signer
  const first = { credentialID: 'new', publicKey: mallory.key.publicKey, counter: 0, deviceType: 'x', backedUp: true }
  await expect(remote.enroll(alice.userId, first)).rejects.toMatchObject({ code: 'invalid_request' })
  const taken = { ...first, credentialID: alice.key.id }
  await expect(remote.enroll('another', taken)).rejects.toMatchObject({ code: 'invalid_request' })

  // Another request than the one that was confirmed
  const confirmation = await alice.key.confirm((await alice.call('POST', `${path}/confirmation`, {})).body)
  const changed = { ...pending, clientId: 'x509_san_dns:evil.example' } as PresentationRequest
  await expect(signer.approve(changed, {}, confirmation)).rejects.toMatchObject({ code: 'not_confirmed' })

  const [stored] = await db.select().from(credential)
  const keyId = stored?.data.copies[0]?.keyId ?? ''
  // The key of another user
  const jwt = new TextEncoder().encode(`${btoa('{"typ":"dpop+jwt","alg":"ES256"}')}.e30`)
  await expect(remote.signers(mallory.userId).signer.signForIssuance(keyId, jwt)).rejects.toThrow('status 500')
  await expect(signer.signForIssuance(keyId, new TextEncoder().encode('kb'))).rejects.toThrow('status 500')
  // A key for a wallet that has no passkey
  await expect(remote.signers('nobody').signer.createKey()).rejects.toThrow('was deleted')
})

test('an approval is only for its user, and expires', async () => {
  const [alice, bob] = [await signUp('alice'), await signUp('bob')]
  await receive(alice)
  const { path } = await ask(alice)
  const send = async (userId: string, body: object) => {
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const response = await signer.request(`/users/${userId}`, { method: 'POST', headers, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const request = (await db.select().from(pendingRequest))[0]?.data
  const confirmation = await alice.key.confirm((await alice.call('POST', `${path}/confirmation`, {})).body)
  const approval = await send(alice.userId, { method: 'approve', request, selection: {}, confirmation })
  expect(approval.status).toBe(200)
  const copy = { queryId: 'pid', credentialId: 'x', encoded: 'x', keyId: 'x', claims: [] }
  const present = { method: 'present', approvalId: approval.body.result, copy }
  expect(await send(bob.userId, present)).toMatchObject({ status: 422, body: { error: 'not_confirmed' } })
  expect(await send(alice.userId, { ...present, approvalId: 'guess' })).toMatchObject({ status: 422 })
  const respond = { method: 'respond', approvalId: approval.body.result, copies: [copy] }
  expect(await send(bob.userId, respond)).toMatchObject({ status: 422, body: { error: 'not_confirmed' } })
  // The right one gets further, but did not select this credential
  expect(await send(alice.userId, present)).toMatchObject({ status: 500 })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
  expect(await send(alice.userId, present)).toMatchObject({ status: 422, body: { error: 'not_confirmed' } })
  vi.restoreAllMocks()
})

test.each([undefined, 'Bearer ', `Bearer ${'x'.repeat(32)}`, token])('refuses the token %s', async (authorization) => {
  const response = await signer.request('/users/alice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ method: 'createKey' }),
  })
  expect(response.status).toBe(401)
})

test('creates no wallet while the signer is down', async () => {
  online = false
  expect((await register('alice')).result.status).toBeGreaterThanOrEqual(500)
  expect(await db.select().from(user)).toEqual([])
  expect(await db.select().from(passkey)).toEqual([])
  online = true
  await signUp('alice')
})

test('does not start with the keys of a wallet from before', async () => {
  await checkHasNoKeys(db)
  const { userId } = await signUp('alice')
  await db.insert(holderKey).values({ id: 'old', userId, privateJwk: {} })
  await expect(checkHasNoKeys(db)).rejects.toThrow('Move them to the signer first')
})

test('says that it has a problem while the signer is down, but not that a restart would help', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  online = false
  const health = await app.request('/api/health')
  expect(health.status).toBe(503)
  expect(await health.json()).toEqual({ status: 'unavailable', commit: null })
  expect((await app.request('/api/health/live')).status).toBe(200)
  expect(log).toHaveBeenCalledWith("The signer can't be used:", expect.any(Error))
  log.mockRestore()
})

test('also has a problem when the signer has no database', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await signerDb.run('DROP TABLE user')
  const health = await signer.request('/health')
  expect(health.status).toBe(503)
  expect(await health.json()).toEqual({ status: 'unavailable' })
  expect((await app.request('/api/health')).status).toBe(503)
  log.mockRestore()
})
