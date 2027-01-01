import { createHmac } from 'node:crypto'
import { format } from 'node:util'
import { type PresentationSelection, Wallet } from '@wallet/core'
import {
  createTestParties,
  DEFAULT_DCQL_QUERY,
  MDOC_DCQL_QUERY,
  withMultiple,
  withoutHolderBinding,
} from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { decodeProtectedHeader } from 'jose'
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createAndroidApp } from './android.ts'
import { createApp } from './app.ts'
import { type Auth, createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createKeyVault } from './key-vault.ts'
import { createPushReceiver } from './push-receiver.ts'
import {
  credential,
  type Database,
  deferredCredential,
  holderKey,
  lease,
  passkey,
  pushSubscription,
  session,
  trustList,
  user,
  verification,
} from './schema.ts'
import { createSoftwarePasskey } from './software-passkey.ts'
import { createStores } from './stores.ts'
import { parseTrustLists } from './trust.ts'

const android = createAndroidApp(Array(32).fill('FB').join(':'))
let db: Database
let parties: Awaited<ReturnType<typeof createTestParties>>
let app: ReturnType<typeof createApp>
let reported: unknown[]
let passkeys: Record<'alice' | 'bob', Awaited<ReturnType<typeof createSoftwarePasskey>>>

beforeEach(async () => {
  db = await openDatabase(':memory:')
  reported = []
  const now = new Date()
  await db
    .insert(user)
    .values(
      ['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now }))
    )
  passkeys = { alice: await createSoftwarePasskey('alice'), bob: await createSoftwarePasskey('bob') }
  await db.insert(passkey).values(
    Object.entries(passkeys).map(([userId, { id, publicKey }]) => ({
      ...{ id: userId, userId, credentialID: id, publicKey, counter: 0 },
      ...{ deviceType: 'multiDevice', backedUp: true, transports: 'internal,hybrid' },
    }))
  )
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  app = createApp({
    db,
    webUrl: 'https://wallet.example',
    android,
    commit: '0123456789abcdef0123456789abcdef01234567',
    sentryDsn: 'https://key@o1.ingest.de.sentry.io/2',
    reportError: (error) => reported.push(error),
    trustLists: parties.trustListUrls,
    // The passkey login needs a browser. Here a header names the user that is signed in
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = headers.get('x-user')
          return id ? { user: { id, name: id }, session: { id: `${id}-1` } } : null
        },
      },
      handler: async () => Response.json({ handled: true }),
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

/** Approves a presentation like the web app: confirms it with the passkey of the user. */
const share = async (userId: 'alice' | 'bob', requestId: string, selection: PresentationSelection = {}) => {
  const options = await call(userId, 'POST', `/api/requests/${requestId}/confirmation`, selection)
  const confirmation = await passkeys[userId].confirm(options.body)
  return call(userId, 'POST', `/api/requests/${requestId}/approve`, { ...selection, confirmation })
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
  expect(await share('alice', request.body.id)).toMatchObject({ status: 200 })
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', claims: { given_name: 'Erika' } })

  const list = await call('alice', 'GET', '/api/credentials')
  expect(list.body).toMatchObject([{ name: 'Test PID', unusedCopies: 2 }])
  expect(JSON.stringify(list.body)).not.toContain('compact')
  expect(await call('alice', 'DELETE', `/api/credentials/${list.body[0].id}`)).toMatchObject({ status: 204 })
  expect((await call('alice', 'GET', '/api/credentials')).body).toEqual([])
})

test('receives a credential without a key, and shares the same copy at once and again', async () => {
  const input = parties.createOffer({ configurationId: 'pid-unbound' })
  const offer = await call('alice', 'POST', '/api/requests', { input })
  expect(offer.body.credentials).toMatchObject([{ unbound: true }])
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  expect(await db.select().from(holderKey)).toHaveLength(0)

  const present = async () => {
    const { id, url } = parties.createPresentationRequest({ dcqlQuery: withoutHolderBinding(DEFAULT_DCQL_QUERY) })
    const request = await call('alice', 'POST', '/api/requests', { input: url })
    expect(request.body.queries[0].options).toMatchObject([{ unbound: true }])
    // It still needs the passkey
    expect(await call('alice', 'POST', `/api/requests/${request.body.id}/approve`, {})).toMatchObject({ status: 403 })
    expect(await share('alice', request.body.id)).toMatchObject({ status: 200 })
    return parties.outcome(id)
  }
  for (const outcome of await Promise.all([present(), present()])) {
    expect(outcome).toMatchObject({ status: 'verified', claims: { given_name: 'Erika' } })
  }
  const { body } = await call('alice', 'GET', '/api/credentials')
  expect(body).toMatchObject([{ unbound: true, unusedCopies: 1 }])
  const [stored] = await db.select().from(credential)
  expect(stored?.data.copies).toEqual([{ encoded: expect.any(String), uses: 2 }])

  const { url } = parties.createPresentationRequest()
  expect((await call('alice', 'POST', '/api/requests', { input: url })).body).toMatchObject({ satisfiable: false })
  expect(await call('alice', 'DELETE', `/api/credentials/${body[0].id}`)).toMatchObject({ status: 204 })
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
  expect(uri).toBe('https://wallet.example/api/wallet-provider/status-lists/1')
  const list = await app.request(new URL(uri).pathname)
  expect(list.headers.get('Content-Type')).toBe('application/statuslist+jwt')
  expect(decodeProtectedHeader(await list.text())).toMatchObject({ typ: 'statuslist+jwt', x5c: [expect.any(String)] })
})

test('trusts the parties on the trust lists, and keeps the lists in the database', async () => {
  const { url } = parties.createPresentationRequest({ signed: true })
  expect(await call('alice', 'POST', '/api/requests', { input: url })).toMatchObject({
    body: { verifier: { name: 'Registered Verifier', trust: { trusted: true }, registration: { valid: true } } },
  })
  expect(await db.select().from(trustList)).toHaveLength(3)
  expect(await call(undefined, 'GET', '/api/trust-lists')).toMatchObject({ status: 401 })
  expect((await call('alice', 'GET', '/api/trust-lists')).body).toMatchObject([
    { list: { role: 'pid', entities: ['Test PID Authority'] } },
    { list: { role: 'access', entities: ['Test Access Authority'] } },
    { list: { role: 'registration', entities: ['Test Registrar'] } },
  ])
  expect(await call(undefined, 'POST', '/api/trust-lists/check')).toMatchObject({ status: 401 })
  expect((await call('alice', 'POST', '/api/trust-lists/check')).body).toHaveLength(3)
})

test('lists where a user is signed in, and signs them out', async () => {
  const now = Date.now()
  const add = (id: string, userId: string, expiresIn = 1000_000) => ({
    ...{ id, userId, token: `token-${id}`, userAgent: 'okhttp/4.12.0' },
    ...{ createdAt: new Date(now), updatedAt: new Date(now), expiresAt: new Date(now + expiresIn) },
  })
  await db
    .insert(session)
    .values([
      ...['alice-1', 'alice-2', 'alice-3', 'alice-4'].map((id) => add(id, 'alice')),
      ...[add('alice-expired', 'alice', -1000), add('bob-1', 'bob')],
    ])
  const idsOf = async (userId: string) =>
    (await call(userId, 'GET', '/api/sessions')).body.map(({ id }: { id: string }) => id).sort()

  const { body } = await call('alice', 'GET', '/api/sessions')
  expect(body.filter(({ current }: { current: boolean }) => current)).toEqual([
    { id: 'alice-1', userAgent: 'okhttp/4.12.0', createdAt: now, lastActiveAt: now, current: true },
  ])
  expect(JSON.stringify(body)).not.toContain('token')
  expect(await idsOf('alice')).toEqual(['alice-1', 'alice-2', 'alice-3', 'alice-4'])

  expect(await call('bob', 'DELETE', '/api/sessions/alice-2')).toMatchObject({ status: 204 })
  expect(await idsOf('alice')).toHaveLength(4)
  expect(await call('alice', 'DELETE', '/api/sessions/alice-2')).toMatchObject({ status: 204 })
  expect(await idsOf('alice')).toEqual(['alice-1', 'alice-3', 'alice-4'])

  expect(await call(undefined, 'DELETE', '/api/sessions/others')).toMatchObject({ status: 401 })
  expect(await call('alice', 'DELETE', '/api/sessions/others')).toMatchObject({ status: 204 })
  expect(await idsOf('alice')).toEqual(['alice-1'])
  expect(await idsOf('bob')).toEqual(['bob-1'])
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

test('waits for a credential that the issuer is still preparing', async () => {
  parties.settings.encryption = 'required'
  const input = parties.createOffer({ deferSeconds: 3600 })
  const offer = await call('alice', 'POST', '/api/requests', { input })
  const approved = await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  expect(approved.body).toMatchObject({ credentials: [], deferred: [{ name: 'Test PID' }] })
  const check = async (userId: string) => (await call(userId, 'POST', '/api/deferred-credentials/check')).body

  parties.finishDeferred()
  // It is not due yet
  expect(await check('alice')).toMatchObject({ changed: false, deferred: [{ name: 'Test PID' }] })
  await db.update(deferredCredential).set({ nextCheckAt: 0 })
  await call('bob', 'DELETE', `/api/deferred-credentials/${approved.body.deferred[0].id}`)
  expect(await check('bob')).toMatchObject({ changed: false, deferred: [] })

  const checks = await Promise.all([check('alice'), check('alice')])
  expect(checks.filter(({ changed }) => changed)).toHaveLength(1)
  expect((await call('alice', 'GET', '/api/credentials')).body).toMatchObject([{ unusedCopies: 3 }])
  expect((await call('alice', 'GET', '/api/history')).body).toMatchObject([{ status: 'completed' }])
  expect(await check('alice')).toMatchObject({ changed: false, deferred: [] })
})

test('marks what arrived later as new, until the user saw it', async () => {
  const input = parties.createOffer({ deferSeconds: 3600 })
  const offer = await call('alice', 'POST', '/api/requests', { input })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  parties.finishDeferred()
  await db.update(deferredCredential).set({ nextCheckAt: 0 })
  await call('alice', 'POST', '/api/deferred-credentials/check')
  const [{ id, ...entry }] = (await call('alice', 'GET', '/api/history')).body
  expect(entry).toMatchObject({ status: 'completed', unseen: true })

  expect(await call(undefined, 'POST', '/api/history/seen', { ids: [id] })).toMatchObject({ status: 401 })
  expect(await call('alice', 'POST', '/api/history/seen', { ids: [] })).toMatchObject({ status: 400 })
  expect(await call('bob', 'POST', '/api/history/seen', { ids: [id] })).toMatchObject({ status: 204 })
  expect((await call('alice', 'GET', '/api/history')).body).toMatchObject([{ unseen: true }])
  expect(await call('alice', 'POST', '/api/history/seen', { ids: [id, 'gone'] })).toMatchObject({ status: 204 })
  const { unseen: _, ...seen } = entry
  expect((await call('alice', 'GET', '/api/history')).body).toEqual([{ id, ...seen }])
})

test('takes no push subscriptions without a key of the operator', async () => {
  const { subscription } = await createPushReceiver('https://push.example/1')
  expect(await call(undefined, 'GET', '/api/push')).toMatchObject({ status: 401 })
  expect((await call('alice', 'GET', '/api/push')).body).toEqual({ publicKey: null, subscriptions: [] })
  expect(await call('alice', 'POST', '/api/push/subscriptions', subscription)).toMatchObject({ status: 422 })
  expect(await db.select().from(pushSubscription)).toEqual([])
})

test('a wallet that is being deleted can not be used', async () => {
  await db.update(user).set({ abandonedAt: new Date() }).where(eq(user.id, 'alice'))
  const message = 'This wallet was deleted'
  expect(await call('alice', 'GET', '/api/credentials')).toMatchObject({ status: 401, body: { message } })
  expect(await call('bob', 'GET', '/api/credentials')).toMatchObject({ status: 200 })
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
  // Clients that ask at once wait for the same answer
  const read = vi.spyOn(Wallet.prototype, 'credentialStatuses').mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
    return { [id]: 'valid' }
  })
  const ask = () => call('alice', 'GET', '/api/credentials/statuses')
  expect(await Promise.all([ask(), ask()])).toMatchObject([{ body: { [id]: 'valid' } }, { body: { [id]: 'valid' } }])
  expect(read).toHaveBeenCalledTimes(1)
  read.mockRestore()
  expect((await ask()).body).toEqual({ [id]: 'revoked' })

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
  await share('alice', request.body.id, { choices: [1] })
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', claims: { birth_date: '1984-08-12' } })
})

test('only shares what the user confirmed with their passkey', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const receive = async () => {
    const { id, url } = parties.createPresentationRequest()
    return { id, requestId: (await call('alice', 'POST', '/api/requests', { input: url })).body.id as string }
  }
  const [first, second] = [await receive(), await receive()]
  const start = async ({ requestId }: typeof first, selection = {}) =>
    (await call('alice', 'POST', `/api/requests/${requestId}/confirmation`, selection)).body
  const approve = ({ requestId }: typeof first, body: object) =>
    call('alice', 'POST', `/api/requests/${requestId}/approve`, body)
  const refused = { status: 403, body: { error: 'not_confirmed' } }

  expect(await start(first)).toMatchObject({ rpId: 'wallet.example', userVerification: 'required' })
  expect(await approve(first, {})).toMatchObject(refused)

  // For another request
  const other = await passkeys.alice.confirm(await start(second))
  await start(first)
  expect(await approve(first, { confirmation: other })).toMatchObject(refused)
  // For another selection
  const selected = await passkeys.alice.confirm(await start(first, { choices: [0] }))
  expect(await approve(first, { choices: [1], confirmation: selected })).toMatchObject(refused)
  // With the passkey of someone else, without a check of the user, and for another website
  expect(await approve(first, { confirmation: await passkeys.bob.confirm(await start(first)) })).toMatchObject(refused)
  const unverified = await passkeys.alice.confirm(await start(first), { userVerified: false })
  expect(await approve(first, { confirmation: unverified })).toMatchObject(refused)
  const phished = await passkeys.alice.confirm(await start(first), { origin: 'https://evil.example' })
  expect(await approve(first, { confirmation: phished })).toMatchObject(refused)
  // Too late
  const late = await passkeys.alice.confirm(await start(first))
  await db.update(verification).set({ expiresAt: new Date(Date.now() - 1) })
  expect(await approve(first, { confirmation: late })).toMatchObject(refused)
  expect(parties.outcome(first.id)).toMatchObject({ status: 'pending' })

  // None of that used up the request. A confirmation itself only works once
  const confirmation = await passkeys.alice.confirm(await start(first))
  expect(await approve(first, { confirmation })).toMatchObject({ status: 200 })
  expect(parties.outcome(first.id)).toMatchObject({ status: 'verified' })
  expect(await db.select().from(verification)).toHaveLength(0)
  expect(await approve(second, { confirmation })).toMatchObject(refused)

  expect(await call('bob', 'POST', `/api/requests/${second.requestId}/confirmation`, {})).toMatchObject({ status: 404 })
})

test.each([
  ['pid', DEFAULT_DCQL_QUERY],
  ['pid-mdoc', MDOC_DCQL_QUERY],
] as const)('shares several credentials, but only those that were confirmed (%s)', async (configurationId, query) => {
  for (let index = 0; index < 3; index++) {
    const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer({ configurationId }) })
    await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  }
  const { id, url } = parties.createPresentationRequest({ dcqlQuery: withMultiple(query) })
  const { body } = await call('alice', 'POST', '/api/requests', { input: url })
  const [{ queryId, options }] = body.queries
  const [a, b, c] = options.map(({ credentialId }: { credentialId: string }) => credentialId)
  const post = (path: 'confirmation' | 'approve', selected: unknown, confirmation?: unknown) =>
    call('alice', 'POST', `/api/requests/${body.id}/${path}`, { selection: { [queryId]: selected }, confirmation })
  const confirm = async (selected: unknown) => passkeys.alice.confirm((await post('confirmation', selected)).body)

  // Also not when it is the same text in the other form
  for (const [confirmed, selected] of [
    [a, [a, b]],
    [[a], [a, b]],
    [[a, b], [a]],
    [[a, b], a],
    [
      [a, b],
      [a, c],
    ],
    [
      [a, b],
      [a, b, c],
    ],
    [[a, b], `${a},${b}`],
    [[a, b], JSON.stringify([a, b])],
  ]) {
    expect(await post('approve', selected, await confirm(confirmed))).toMatchObject({
      status: 403,
      body: { error: 'not_confirmed' },
    })
  }
  for (const selected of [[], '', null, [1], [[a]], { a }, 'x'.repeat(101), Array(101).fill(a)]) {
    for (const path of ['confirmation', 'approve'] as const) {
      expect(await post(path, selected)).toMatchObject({ status: 400, body: { error: 'invalid_request' } })
    }
  }
  expect(await post('approve', [a, a], await confirm([a, a]))).toMatchObject({ status: 400 })
  expect(parties.outcome(id)).toEqual({ status: 'pending' })
  const unused = async () =>
    (await call('alice', 'GET', '/api/credentials')).body.map((entry: { unusedCopies: number }) => entry.unusedCopies)
  expect(await unused()).toEqual([3, 3, 3])

  expect(await post('approve', [a, b], await confirm([a, b]))).toMatchObject({ status: 200 })
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', presentations: [{ id: queryId }, { id: queryId }] })
  expect((await unused()).sort()).toEqual([2, 2, 3])
  const history = (await call('alice', 'GET', '/api/history')).body
  const entry = history.find(({ type }: { type: string }) => type === 'presentation')
  expect(entry.credentials).toMatchObject([{ credentialId: a }, { credentialId: b }])
})

test('still accepts one credential as text, as older clients send it', async () => {
  for (let index = 0; index < 2; index++) {
    const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
    await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  }
  const { id, url } = parties.createPresentationRequest()
  const { body } = await call('alice', 'POST', '/api/requests', { input: url })
  const [{ credentialId: first }, { credentialId: second }] = body.queries[0].options
  // Not several, as the verifier did not ask for that
  expect(await share('alice', body.id, { selection: { pid: [first, second] } })).toMatchObject({ status: 400 })
  expect(await share('alice', body.id, { selection: { pid: second }, choices: [0] })).toMatchObject({ status: 200 })
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', presentations: [{ id: 'pid' }] })
  const history = (await call('alice', 'GET', '/api/history')).body
  expect(history.find(({ type }: { type: string }) => type === 'presentation').credentials).toMatchObject([
    { credentialId: second },
  ])
})

test('does not add another passkey to a wallet', async () => {
  for (const path of ['generate-register-options', 'verify-registration']) {
    expect(await call('alice', 'POST', `/api/auth/passkey/${path}`)).toMatchObject({ status: 403 })
    expect(await call(undefined, 'POST', `/api/auth/passkey/${path}`)).toMatchObject({ status: 200 })
  }
})

test('does not delete the only passkey of a wallet', async () => {
  const webUrl = 'https://wallet.example'
  const auth = createAuth({ db, secret: 'x'.repeat(32), webUrl })
  const real = createApp({ db, webUrl, trustLists: [], auth, fetch: async () => new Response() })
  const key = await createSoftwarePasskey('carol')
  const headers = { origin: webUrl, 'Content-Type': 'application/json' }
  const post = (path: string, body: object, cookie = '') =>
    real.request(`${webUrl}/api/auth/passkey/${path}`, {
      method: 'POST',
      headers: { ...headers, cookie },
      body: JSON.stringify(body),
    })
  const cookieOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ')

  const options = await real.request(`${webUrl}/api/auth/passkey/generate-register-options?name=carol&context=carol`)
  const response = await key.register(await options.json(), { origin: webUrl })
  const registered = await post(
    'verify-registration',
    { response, name: 'carol', createSession: true },
    cookieOf(options)
  )
  expect(registered.status).toBe(200)
  const session = cookieOf(registered)
  expect((await real.request(`${webUrl}/api/credentials`, { headers: { cookie: session } })).status).toBe(200)

  const [own] = await db.select().from(passkey).where(eq(passkey.credentialID, key.id))
  for (const path of ['delete-passkey', 'delete-passkey/', '/delete-passkey']) {
    expect((await post(path, { id: own?.id }, session)).status).toBe(404)
  }
  expect(await db.select().from(passkey).where(eq(passkey.credentialID, key.id))).toHaveLength(1)
})

test('uses another copy for each presentation, also at once', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const statuses = await Promise.all(
    [1, 2, 3].map(async () => {
      const request = await call('alice', 'POST', '/api/requests', { input: parties.createPresentationRequest().url })
      return (await share('alice', request.body.id)).status
    })
  )
  expect(statuses).toEqual([200, 200, 200])
  const [stored] = await db.select().from(credential)
  expect(stored?.data.copies.map(({ uses }) => uses)).toEqual([1, 1, 1])
})

test('changes a credential in one step, and reserves something for one client', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const { storage } = createStores(db, 'alice', createKeyVault(db, undefined))
  const { storage: other } = createStores(db, 'bob', createKeyVault(db, undefined))
  const [{ id } = { id: '' }] = await storage.listCredentials()

  await Promise.all(
    [1, 2, 3].map(() => storage.updateCredential(id, (current) => ({ ...current, name: `${current.name}+` })))
  )
  expect((await storage.listCredentials())[0]?.name).toBe('Test PID+++')
  expect(await other.updateCredential(id, (current) => current)).toBeUndefined()

  const later = Date.now() + 60_000
  expect(await Promise.all([storage.acquireLease('x', later), storage.acquireLease('x', later + 1)])).toEqual([
    true,
    false,
  ])
  expect(await other.acquireLease('x', later)).toBe(true)
  // Not the one of the other client
  await storage.releaseLease('x', later + 1)
  expect(await storage.acquireLease('x', later)).toBe(false)
  await storage.releaseLease('x', later)
  expect(await storage.acquireLease('x', Date.now() - 1)).toBe(true)
  // Expired
  expect(await storage.acquireLease('x', later)).toBe(true)
})

test('renews a credential once when two clients ask for it', async () => {
  parties.settings.refreshTokens = true
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const [{ id }] = (await call('alice', 'GET', '/api/credentials')).body
  const renew = () => call('alice', 'POST', `/api/credentials/${id}/renew`)

  const results = await Promise.all([renew(), renew()])
  expect(results.map(({ status }) => status).sort()).toEqual([200, 502])
  expect(results.find(({ status }) => status === 502)?.body.message).toContain('already being renewed')
  expect(await db.select().from(lease)).toHaveLength(0)
  expect(await renew()).toMatchObject({ status: 200, body: { unusedCopies: 3 } })
})

test('says which commit is deployed', async () => {
  expect(await call(undefined, 'GET', '/api/health')).toEqual({
    status: 200,
    body: { status: 'ok', commit: '0123456' },
  })
})

test('has a problem without a database', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await db.run('PRAGMA foreign_keys = OFF')
  await db.run('DROP TABLE user')
  expect(await call(undefined, 'GET', '/api/health')).toEqual({
    status: 503,
    body: { status: 'unavailable', commit: '0123456' },
  })
  expect(await call(undefined, 'GET', '/api/health/live')).toMatchObject({ status: 503 })
  log.mockRestore()
})

test('has a problem when nothing can be saved, which a restart does not help with', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await db.run('PRAGMA query_only = ON')
  expect(await call(undefined, 'GET', '/api/health')).toMatchObject({ status: 503 })
  expect(await call(undefined, 'GET', '/api/health/live')).toMatchObject({ status: 200 })
  log.mockRestore()
})

test('limits what a user can make the wallet request, and nobody else', async () => {
  // However long the requests take
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => void vi.useRealTimers())
  const receive = (userId: string) => call(userId, 'POST', '/api/requests', { input: 'not a link' })
  for (let count = 0; count < 60; count++) expect(await receive('alice')).toMatchObject({ status: 400 })
  expect(await receive('alice')).toEqual({
    status: 429,
    body: { error: 'too_many_requests', message: 'Too many requests. Try again in 1 s' },
  })
  const approval = await app.request('/api/requests/x/approve', { method: 'POST', headers: { 'x-user': 'alice' } })
  expect(approval.status).toBe(429)
  expect(approval.headers.get('Retry-After')).toBe('1')

  // The clients can still show the credentials
  expect(await call('alice', 'GET', '/api/credentials')).toMatchObject({ status: 200 })
  expect(await receive('bob')).toMatchObject({ status: 400 })
})

test('limits the images of credentials more than other requests, as the server can have to keep them', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => void vi.useRealTimers())
  const load = async (path: string) =>
    (await app.request(`/api/${path}/x/image?url=https://issuer.example/logo.png`, { headers: { 'x-user': 'alice' } }))
      .status
  // Both count together
  for (let count = 0; count < 200; count++) {
    expect(await load(count % 2 ? 'credentials' : 'requests')).not.toBe(429)
  }
  expect(await load('credentials')).toBe(429)
  expect(await load('requests')).toBe(429)
  expect(await call('alice', 'GET', '/api/credentials')).toMatchObject({ status: 200 })
})

test('refuses a body that is too large', async () => {
  expect(await call('alice', 'POST', '/api/requests', { input: 'x'.repeat(1024 * 1024) })).toEqual({
    status: 413,
    body: { error: 'too_large', message: 'The request is too large' },
  })
  // The largest input, with characters that take three bytes
  expect(await call('alice', 'POST', '/api/requests', { input: '€'.repeat(100_000) })).toMatchObject({ status: 400 })
})

test('does not let other websites frame the wallet or run code in it', async () => {
  const page = await app.request('/api/health')
  expect(page.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")
  expect(page.headers.get('Content-Security-Policy')).toContain("script-src 'self';")
  expect(page.headers.get('X-Content-Type-Options')).toBe('nosniff')
})

test('asks for the passkey as well when an issuer asks for a presentation', async () => {
  const receive = async (options: Parameters<typeof parties.createOffer>[0] = {}) => {
    const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer(options) })
    return (await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})).body
  }
  await receive()
  parties.settings.presentationDuringIssuance = true
  const { request } = await receive({ grant: 'authorization_code', configurationId: 'pid-mdoc' })
  expect(await call('alice', 'POST', `/api/requests/${request.id}/approve`, {})).toMatchObject({ status: 403 })
  expect(await share('alice', request.id)).toMatchObject({ status: 200, body: { type: 'offer' } })
})

test('keeps the history and the images of an offer to the user', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  const [{ display, claims }] = offer.body.credentials
  expect(claims).toMatchObject([{ path: ['given_name'] }, { path: ['birthdate'] }])
  const image = (userId: string, url: string) =>
    app.request(`/api/requests/${offer.body.id}/image?${new URLSearchParams({ url })}`, {
      headers: { 'x-user': userId },
    })
  const response = await image('alice', display[0].logo)
  expect([response.status, response.headers.get('content-type')]).toEqual([200, 'image/png'])
  expect(response.headers.get('Content-Security-Policy')).toContain('sandbox')
  expect((await image('bob', display[0].logo)).status).toBe(404)
  expect((await image('alice', 'https://parties.example/other.png')).status).toBe(404)

  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const history = await call('alice', 'GET', '/api/history')
  expect(history.body).toMatchObject([{ id: offer.body.id, type: 'issuance', status: 'completed' }])
  expect((await call('bob', 'GET', '/api/history')).body).toEqual([])
  await call('bob', 'DELETE', `/api/history/${offer.body.id}`)
  expect((await call('alice', 'GET', '/api/history')).body).toHaveLength(1)
  await call('alice', 'DELETE', `/api/history/${offer.body.id}`)
  expect((await call('alice', 'GET', '/api/history')).body).toEqual([])
})

test('answers the Digital Credentials API once the user confirmed it', async () => {
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const { id, request } = await parties.createDcApiRequest({ signed: true, origin: 'https://shop.example' })
  const input = { ...request, origin: 'https://shop.example' }
  expect(await call(undefined, 'POST', '/api/requests/dc-api', input)).toMatchObject({ status: 401 })
  const view = await call('alice', 'POST', '/api/requests/dc-api', input)
  expect(view).toMatchObject({ status: 201, body: { website: 'https://shop.example' } })

  expect(await call('alice', 'POST', `/api/requests/${view.body.id}/approve`, {})).toMatchObject({ status: 403 })
  const { body } = await share('alice', view.body.id)
  expect(await parties.completeDcApi(id, body.response.data)).toMatchObject({ status: 'verified' })
})

test('receives a credential that a website offers with the Digital Credentials API', async () => {
  const input = { ...parties.createDcApiOffer(), origin: 'https://shop.example' }
  const view = await call('alice', 'POST', '/api/requests/dc-api', input)
  expect(view).toMatchObject({ status: 201, body: { type: 'offer', website: 'https://shop.example' } })
  expect(await call('alice', 'POST', `/api/requests/${view.body.id}/approve`, {})).toMatchObject({
    status: 200,
    body: { credentials: [{ name: 'Test PID' }], response: { protocol: 'openid4vci-v1', data: {} } },
  })
})

test('answers a website with the protocol org-iso-mdoc, with what the user confirmed', async () => {
  const offer = await call('alice', 'POST', '/api/requests', {
    input: parties.createOffer({ configurationId: 'pid-mdoc' }),
  })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const origin = 'https://shop.example'
  const receive = async () => {
    const { id, request } = await parties.createIsoMdocDcApiRequest({
      origin,
      signed: 'each',
      documents: [{ elements: ['given_name'] }, { elements: ['family_name'] }],
      version: '1.1',
      useCases: [{ mandatory: true, documentSets: [[0], [1]] }],
    })
    const { status, body } = await call('alice', 'POST', '/api/requests/dc-api', { ...request, origin })
    expect(status).toBe(201)
    return { id, view: body }
  }
  const { id, view } = await receive()
  const other = await receive()
  const path = `/api/requests/${view.id}`
  const confirm = async (requestId: string, selection: object) =>
    passkeys.alice.confirm((await call('alice', 'POST', `/api/requests/${requestId}/confirmation`, selection)).body)
  const refused = { status: 403, body: { error: 'not_confirmed' } }

  expect(await call('alice', 'POST', `${path}/approve`, {})).toMatchObject(refused)
  const forOther = await confirm(other.view.id, { choices: [1] })
  expect(await call('alice', 'POST', `${path}/approve`, { choices: [1], confirmation: forOther })).toMatchObject(
    refused
  )
  const forFirst = await confirm(view.id, { choices: [0] })
  expect(await call('alice', 'POST', `${path}/approve`, { choices: [1], confirmation: forFirst })).toMatchObject(
    refused
  )

  const { body } = await share('alice', view.id, { choices: [1] })
  expect(body.response.protocol).toBe('org-iso-mdoc')
  expect(await parties.completeDcApi(id, body.response.data)).toMatchObject({
    status: 'verified',
    claims: { family_name: 'Mustermann' },
  })
  const { request } = await parties.createIsoMdocDcApiRequest({ origin })
  const send = (deviceRequest: string) =>
    call('alice', 'POST', '/api/requests/dc-api', { ...request, data: { ...request.data, deviceRequest }, origin })
  expect(await send('AAAA')).toMatchObject({ status: 400, body: { error: 'invalid_request' } })
  expect(await send('A'.repeat(100_001))).toMatchObject({ status: 400 })
})

test('accepts the passkey in the Android app, and in no other app', async () => {
  const origin = `android:apk-key-hash:${Buffer.alloc(32, 0xfb).toString('base64url')}`
  const links = await call(undefined, 'GET', '/.well-known/assetlinks.json')
  expect(links.body).toMatchObject([
    {
      target: { package_name: 'dev.eudiwallet.nefolio', sha256_cert_fingerprints: [Array(32).fill('FB').join(':')] },
    },
  ])

  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  const shareFrom = async (origin: string) => {
    const request = await call('alice', 'POST', '/api/requests', { input: parties.createPresentationRequest().url })
    const path = `/api/requests/${request.body.id}`
    const options = await call('alice', 'POST', `${path}/confirmation`, {})
    const confirmation = await passkeys.alice.confirm(options.body, { origin })
    return call('alice', 'POST', `${path}/approve`, { confirmation })
  }
  expect(await shareFrom(origin)).toMatchObject({ status: 200 })
  expect(await shareFrom(`android:apk-key-hash:${Buffer.alloc(32, 1).toString('base64url')}`)).toMatchObject({
    status: 403,
  })
  expect(createAndroidApp('none')).toBeUndefined()
  // The published app, also when the variable is there but empty, as with Docker
  expect(createAndroidApp('')).toEqual(createAndroidApp(undefined))
  expect(createAndroidApp('')?.assetLinks).toMatchObject([
    { target: { sha256_cert_fingerprints: [expect.stringMatching(/^42:BC:.*:A7:84$/)] } },
  ])
  expect(() => createAndroidApp('AB:CD')).toThrow('fingerprint')
})

test('reports errors that nobody expected, but not those of issuers, verifiers and requests', async () => {
  expect((await call('alice', 'POST', '/api/requests', { input: 'nonsense' })).status).toBe(400)
  expect(reported).toEqual([])

  await db.run('DROP TABLE history_entry')
  expect(await call('alice', 'GET', '/api/history')).toMatchObject({ status: 500, body: { error: 'server_error' } })
  expect(reported).toHaveLength(1)
})

test('logs which query failed, but not its values', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => log.mockRestore())
  const logged = () => log.mock.calls.map((values) => format(...values)).join('\n')

  // With a credential, whose claims are in the values
  await db.run("CREATE TRIGGER stop BEFORE INSERT ON credential BEGIN SELECT RAISE(ABORT, 'stopped'); END")
  const offer = await call('alice', 'POST', '/api/requests', { input: parties.createOffer() })
  const approval = await call('alice', 'POST', `/api/requests/${offer.body.id}/approve`, {})
  expect(approval).toMatchObject({ status: 500, body: { error: 'server_error' } })
  expect(String(reported[0])).toContain('Erika')
  expect(logged()).toContain('insert into "credential"')
  expect(logged()).toContain('stopped')
  expect(logged()).toContain('stores.ts')
  expect(logged()).not.toContain('Erika')

  // With a session token. Better Auth logs this one itself, and then it is the cause of another error
  log.mockClear()
  const webUrl = 'https://wallet.example'
  const secret = 'x'.repeat(32)
  const auth = createAuth({ db, secret, webUrl })
  const real = createApp({ db, webUrl, trustLists: [], auth, fetch: async () => new Response() })
  const signature = createHmac('sha256', secret).update('session-token').digest('base64')
  const cookie = `__Secure-better-auth.session_token=${encodeURIComponent(`session-token.${signature}`)}`
  await db.run('DROP TABLE session')
  expect((await real.request('/api/credentials', { headers: { cookie } })).status).toBe(500)
  expect(log).toHaveBeenCalledTimes(2)
  expect(logged()).toContain('from "session"')
  expect(logged()).toContain('no such table: session')
  expect(logged()).not.toContain('session-token')
})

test('lets the web app send reports to Sentry, and to nobody else', async () => {
  const policy = (await app.request('/api/health')).headers.get('content-security-policy')
  expect(policy).toContain("connect-src 'self' https://o1.ingest.de.sentry.io;")
})
