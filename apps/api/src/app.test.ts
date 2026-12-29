import { createTestParties, DEFAULT_DCQL_QUERY, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { decodeProtectedHeader } from 'jose'
import { beforeEach, expect, test } from 'vitest'
import { createApp } from './app.ts'
import type { Auth } from './auth.ts'
import { openDatabase } from './db.ts'
import { type Database, trustList, user } from './schema.ts'
import { parseTrustLists } from './trust.ts'

let db: Database
let parties: Awaited<ReturnType<typeof createTestParties>>
let app: ReturnType<typeof createApp>

beforeEach(async () => {
  db = await openDatabase(':memory:')
  const now = new Date()
  await db
    .insert(user)
    .values(
      ['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now }))
    )
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  app = createApp({
    db,
    webUrl: 'https://wallet.example',
    trustLists: parties.trustListUrls,
    // The passkey login needs a browser. Here a header names the user that is signed in
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = headers.get('x-user')
          return id ? { user: { id } } : null
        },
      },
    } as unknown as Auth,
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
})

const call = async (userId: string | undefined, method: string, path: string, body?: unknown) => {
  const response = await app.request(path, {
    method,
    headers: { ...(userId ? { 'x-user': userId } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
}

test('needs a session', async () => {
  expect(await call(undefined, 'GET', '/api/credentials')).toMatchObject({ status: 401 })
  expect(await call(undefined, 'POST', '/api/requests', { input: 'x' })).toMatchObject({ status: 401 })
})

test('receives and presents a credential with the database stores', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  expect(offer.status).toBe(201)
  expect(await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})).toMatchObject({ status: 200 })

  const { id, url } = parties.createPresentationRequest()
  const request = await call('alice', 'POST', '/api/requests', { input: url })
  expect(await call('alice', 'POST', `/api/requests/${request.body.id}/approve`, {})).toMatchObject({ status: 200 })
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', claims: { given_name: 'Erika' } })

  const list = await call('alice', 'GET', '/api/credentials')
  expect(list.body).toMatchObject([{ name: 'Test PID', unusedCopies: 2 }])
  expect(JSON.stringify(list.body)).not.toContain('compact')
  expect(await call('alice', 'DELETE', `/api/credentials/${list.body[0].id}`)).toMatchObject({ status: 204 })
  expect((await call('alice', 'GET', '/api/credentials')).body).toEqual([])
})

test('attests the wallet with a provider that stays the same', async () => {
  const [certificate, again] = await Promise.all(
    [1, 2].map(async () => (await app.request('/api/wallet-provider/certificate.pem')).text())
  )
  expect(certificate).toContain('BEGIN CERTIFICATE')
  expect(again).toBe(certificate)

  parties.settings.requireWalletAttestation = true
  const input = parties.createOffer({ configurationId: 'pid-attested' })
  const offer = await call('alice', 'POST', '/api/requests', { input })
  expect(await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})).toMatchObject({ status: 200 })

  // The list that the attestations refer to
  const { uri } = (parties.attestations.wallet[0] as { client_status: { status: { status_list: { uri: string } } } })
    .client_status.status.status_list
  expect(uri).toBe('https://wallet.example/api/wallet-provider/status-list')
  const list = await app.request(new URL(uri).pathname)
  expect(list.headers.get('Content-Type')).toBe('application/statuslist+jwt')
  expect(decodeProtectedHeader(await list.text())).toMatchObject({ typ: 'statuslist+jwt', x5c: [expect.any(String)] })
})

test('trusts the parties on the trust lists, and keeps the lists in the database', async () => {
  const { url } = parties.createPresentationRequest({ signed: true })
  expect(await call('alice', 'POST', '/api/requests', { input: url })).toMatchObject({
    body: { verifier: { name: 'Test Verifier', trust: { trusted: true }, registration: { valid: true } } },
  })
  expect(await db.select().from(trustList)).toHaveLength(3)
  expect(await call(undefined, 'GET', '/api/trust-lists')).toMatchObject({ status: 401 })
  expect((await call('alice', 'GET', '/api/trust-lists')).body).toMatchObject([
    { list: { role: 'pid', entities: ['Test PID Authority'] } },
    { list: { role: 'access', entities: ['Test Access Authority'] } },
    { list: { role: 'registration', entities: ['Test Registrar'] } },
  ])
})

test('reads the setting for the trust lists', () => {
  expect(parseTrustLists('')).toHaveLength(4)
  expect(parseTrustLists('none')).toEqual([])
  expect(parseTrustLists(' https://a.example/x  https://b.example/y')).toEqual([
    'https://a.example/x',
    'https://b.example/y',
  ])
  expect(() => parseTrustLists('https://a.example, b')).toThrow('not a URL')
})

test('receives a credential after the user signed in at the issuer', async () => {
  const offer = await call('alice', 'POST', '/api/requests', {
    input: parties.createOffer({ grant: 'authorization_code' }),
  })
  const { body } = await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const url = await parties.signIn(body.url)
  expect(url).toContain('https://wallet.example/callback?')

  // Someone who gets the link of another user can't use it, and doesn't use it up
  expect(await call('bob', 'POST', '/api/authorization-responses', { url })).toMatchObject({ status: 404 })
  expect(await call('alice', 'POST', '/api/authorization-responses', { url })).toMatchObject({
    status: 200,
    body: { type: 'offer', credentials: [{ name: 'Test PID' }] },
  })
})

test('keeps users apart', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  expect(await call('bob', 'POST', `/api/requests/${offer.body.id}/approve`, {})).toMatchObject({ status: 404 })
  const { body } = await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})

  await call('bob', 'DELETE', `/api/credentials/${body.credentials[0].id}`)
  expect((await call('bob', 'GET', '/api/credentials')).body).toEqual([])
  expect((await call('alice', 'GET', '/api/credentials')).body).toHaveLength(1)
})

test('reports wallet errors with their code', async () => {
  expect(await call('alice', 'POST', '/api/requests', { input: 'hello' })).toMatchObject({
    status: 400,
    body: { error: 'invalid_request' },
  })
  expect(await call('alice', 'POST', '/api/requests', { link: 'hello' })).toMatchObject({
    status: 400,
    body: { error: 'invalid_request', message: expect.stringContaining('input') },
  })
})

test('serves what the issuer says about a credential: its images and status', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const { id, display } = (await call('alice', 'GET', '/api/credentials')).body[0]
  parties.faults.credentialStatus = 1
  expect((await call('alice', 'GET', '/api/credentials/statuses')).body).toEqual({ [id]: 'revoked' })

  const image = (userId: string, url: string) =>
    app.request(`/api/credentials/${id}/image?url=${encodeURIComponent(url)}`, { headers: { 'x-user': userId } })
  const response = await image('alice', display[0].logo)
  expect(response.headers.get('content-type')).toBe('image/png')
  expect((await image('alice', 'https://parties.example/registrar/status-list')).status).toBe(404)
  expect((await image('bob', display[0].logo)).status).toBe(404)
})

test('lets the user choose between credentials', async () => {
  for (const configurationId of ['pid', 'pid-mdoc'] as const) {
    const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer({ configurationId }) })
    await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  }
  const { id, url } = parties.createPresentationRequest({
    dcqlQuery: {
      credentials: [...DEFAULT_DCQL_QUERY.credentials, ...MDOC_DCQL_QUERY.credentials],
      credential_sets: [{ options: [['pid'], ['pid-mdoc']] }],
    },
  })
  const request = await call('alice', 'POST', '/api/requests', { input: url })
  await call('alice', 'POST', `/api/requests/${request.body.id}/approve`, { choices: [1] })
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', claims: { birth_date: '1984-08-12' } })
})
