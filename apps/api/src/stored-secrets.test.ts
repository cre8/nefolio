import type { DeferredCredential, PendingRequest, StoredCredential } from '@wallet/core'
import { createTestParties } from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createApp } from './app.ts'
import type { Auth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createKeyVault } from './key-vault.ts'
import { credential, type Database, deferredCredential, holderKey, pendingRequest, user } from './schema.ts'
import { createStores } from './stores.ts'

const SECRET = 'a secret of the operator, not a real one'
const OTHER_SECRET = 'another secret of the operator, not real'
const DAY_MS = 24 * 60 * 60 * 1000
const PRE_AUTHORIZED = 'urn:ietf:params:oauth:grant-type:pre-authorized_code'
let db: Database

beforeEach(async () => {
  db = await openDatabase(':memory:')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const now = new Date()
  await db
    .insert(user)
    .values(
      ['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now }))
    )
})
afterEach(() => vi.restoreAllMocks())

// As after a restart with this secret
const storageOf = (secret?: string, userId = 'alice') => createStores(db, userId, createKeyVault(db, secret)).storage

const instanceKey = { keyId: 'key', publicJwk: { kty: 'EC' } }
const createCredential = (id = 'one') =>
  ({
    ...{ id, name: 'PID', createdAt: 1, copies: [], claims: { given_name: 'Erika' } },
    refresh: {
      token: 'secret-refresh',
      authorizationServer: 'https://as.example',
      configurationId: 'pid',
      instanceKey,
    },
  }) as unknown as StoredCredential
const createDeferred = (id = 'one') =>
  ({
    ...{ id, createdAt: 1, nextCheckAt: 0, name: 'PID', keys: [], instanceKey },
    ...{ accessToken: 'secret-access', refreshToken: 'secret-refresh' },
  }) as unknown as DeferredCredential
const createAuthorization = (id = 'one', createdAt = Date.now()) =>
  ({
    ...{ id, createdAt, type: 'authorization', key: instanceKey, pkceCodeVerifier: 'secret-verifier' },
    offer: {
      credential_issuer: 'https://issuer.example',
      grants: { [PRE_AUTHORIZED]: { 'pre-authorized_code': 'secret-code' } },
    },
  }) as unknown as PendingRequest

const saveAll = async (storage: ReturnType<typeof storageOf>) => {
  await storage.saveCredential(createCredential())
  await storage.saveDeferred(createDeferred())
  await storage.saveRequest(createAuthorization('one', 1_000_000_000_000_000))
}
const rows = async () => [
  ...(await db.select().from(credential)),
  ...(await db.select().from(deferredCredential)),
  ...(await db.select().from(pendingRequest)),
]
const SEALED = { encrypted: 'A256GCM', iv: expect.any(String), ciphertext: expect.any(String) }

test('stores what gives access to an issuer encrypted, and returns it as it was', async () => {
  const storage = storageOf(SECRET)
  await saveAll(storage)
  const stored = await rows()
  expect(JSON.stringify(stored)).not.toContain('secret-')
  expect(stored).toMatchObject(Array(3).fill({ data: { sealed: SEALED } }))
  expect(JSON.stringify(stored)).toContain('Erika')

  expect(await storage.listCredentials()).toEqual([createCredential()])
  expect(await storage.listDeferred()).toEqual([createDeferred()])
  expect(await storage.claimDeferred('one', 5)).toEqual({ ...createDeferred(), nextCheckAt: 5 })
  const request = createAuthorization('one', 1_000_000_000_000_000)
  expect(await storage.getRequest('one')).toEqual(request)
  expect(await storage.takeRequest('one')).toEqual(request)
  expect(await storage.takeRequest('one')).toBeUndefined()
})

test('changes a credential in one step, also with other clients', async () => {
  await storageOf(SECRET).saveCredential(createCredential())
  const setToken = (token: string) => (current: StoredCredential) => {
    if (!current.refresh) throw new Error('No token')
    return { ...current, name: `${current.name}!`, refresh: { ...current.refresh, token } }
  }
  await Promise.all(['secret-a', 'secret-b'].map((token) => storageOf(SECRET).updateCredential('one', setToken(token))))
  const [changed] = await storageOf(SECRET).listCredentials()
  expect(changed).toMatchObject({ name: 'PID!!', refresh: { token: expect.stringMatching(/^secret-[ab]$/) } })
  expect(JSON.stringify(await rows())).not.toContain('secret-')

  const result = await storageOf(SECRET).updateCredential('one', ({ refresh: _, ...rest }) => rest)
  expect(result).not.toHaveProperty('sealed')
  expect(await rows()).not.toMatchObject([{ data: { sealed: SEALED } }])
})

test('changes nothing without a secret', async () => {
  const storage = storageOf()
  await saveAll(storage)
  expect((await rows()).map(({ data }) => data)).toEqual([
    createCredential(),
    expect.objectContaining({ accessToken: 'secret-access', refreshToken: 'secret-refresh' }),
    createAuthorization('one', 1_000_000_000_000_000),
  ])
  expect(await storage.listCredentials()).toEqual([createCredential()])
})

test('encrypts values from before when they are used', async () => {
  await saveAll(storageOf())
  const storage = storageOf(SECRET)
  expect(await storage.getRequest('one')).toMatchObject({ pkceCodeVerifier: 'secret-verifier' })
  // Two clients at once
  for (const list of await Promise.all([storage.listCredentials(), storageOf(SECRET).listCredentials()])) {
    expect(list).toEqual([createCredential()])
  }
  expect(await storage.listDeferred()).toEqual([createDeferred()])
  const taken = await storage.takeRequest('one')
  if (taken) await storage.saveRequest(taken)
  expect(JSON.stringify(await rows())).not.toContain('secret-')
  expect(await storageOf(SECRET).listCredentials()).toEqual([createCredential()])
  expect(await storageOf(SECRET).listDeferred()).toEqual([createDeferred()])
})

test('says so when the secret is missing or wrong, and loses nothing', async () => {
  await saveAll(storageOf(SECRET))
  const before = await rows()
  for (const [secret, message] of [
    [undefined, 'KEY_ENCRYPTION_SECRET is not set'],
    [OTHER_SECRET, 'KEY_ENCRYPTION_SECRET is not the one'],
  ] as const) {
    const storage = storageOf(secret)
    for (const attempt of [
      () => storage.listCredentials(),
      () => storage.updateCredential('one', (current) => current),
      () => storage.listDeferred(),
      () => storage.getRequest('one'),
      () => storage.takeRequest('one'),
      () => storage.saveCredential(createCredential('two')),
      () => storage.saveDeferred(createDeferred('two')),
      () => storage.saveRequest(createAuthorization('two')),
    ]) {
      await expect(attempt()).rejects.toThrow(message)
    }
  }
  expect(await rows()).toEqual(before)
  expect(await storageOf(SECRET).listCredentials()).toEqual([createCredential()])
})

test('does not read what was moved to another row, and still lists the others', async () => {
  const [alice, bob] = [storageOf(SECRET), storageOf(SECRET, 'bob')]
  await saveAll(alice)
  await alice.saveCredential(createCredential('two'))
  const [stolen] = await db.select().from(credential).where(eq(credential.id, 'one'))
  const [deferred] = await db.select().from(deferredCredential)
  const [request] = await db.select().from(pendingRequest)
  if (!stolen || !deferred || !request) throw new Error('Not stored')
  await bob.saveCredential(createCredential('two'))
  await db.insert(credential).values({ ...stolen, userId: 'bob' })
  await db.insert(deferredCredential).values({ ...deferred, userId: 'bob' })
  await db.insert(pendingRequest).values({ ...request, userId: 'bob' })
  await db.insert(holderKey).values({ id: 'key', userId: 'bob', privateJwk: {} })
  // Between two rows of one user
  await db.update(credential).set({ data: stolen.data }).where(eq(credential.id, 'two'))

  const listed = await bob.listCredentials()
  expect(listed.map(({ refresh }) => refresh)).toEqual([undefined, undefined])
  expect(listed).toMatchObject([{ claims: { given_name: 'Erika' } }, {}])
  expect(await bob.updateCredential('one', (current) => ({ ...current, name: 'New' }))).toMatchObject({ name: 'New' })
  // The issuer refuses this, and then it is removed
  expect(await bob.listDeferred()).toMatchObject([{ accessToken: 'unreadable' }])
  expect((await bob.listDeferred())[0]).not.toHaveProperty('refreshToken')
  expect(await bob.getRequest('one')).toBeUndefined()
  expect(await bob.takeRequest('one')).toBeUndefined()
  expect(await db.select().from(holderKey)).toEqual([])

  const refreshes = (await alice.listCredentials()).map(({ refresh }) => refresh?.token)
  expect(refreshes.sort()).toEqual(['secret-refresh', undefined])
  expect(await alice.takeRequest('one')).toMatchObject({ pkceCodeVerifier: 'secret-verifier' })
})

test('cleans up expired requests of others without reading them', async () => {
  await storageOf(SECRET, 'bob').saveRequest(createAuthorization('old', Date.now()))
  const [old] = await db.select().from(pendingRequest)
  if (!old) throw new Error('Not stored')
  const data = { ...old.data, sealed: { encrypted: 'A256GCM', iv: 'AAAA', ciphertext: 'AAAA' } }
  await db.update(pendingRequest).set({ data, createdAt: Date.now() - 2 * DAY_MS })
  await db.insert(holderKey).values({ id: 'key', userId: 'bob', privateJwk: {} })

  await storageOf(SECRET).saveRequest(createAuthorization('new'))
  expect((await db.select().from(pendingRequest)).map(({ id }) => id)).toEqual(['new'])
  expect(await db.select().from(holderKey)).toEqual([])
})

/** The API for alice, as after a restart with this secret. */
async function startApi() {
  const appWith = (keyEncryptionSecret?: string) =>
    createApp({
      ...{ db, webUrl: 'https://wallet.example', trustLists: [], keyEncryptionSecret },
      auth: {
        api: { getSession: async () => ({ user: { id: 'alice', name: 'alice' }, session: { id: '1' } }) },
      } as unknown as Auth,
      fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
    })
  const parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [
      await (await appWith(SECRET).request('/api/wallet-provider/certificate.pem')).text(),
    ],
  })
  parties.settings.refreshTokens = true
  const call = async (method: string, path: string, body?: object, secret: string | undefined = SECRET) => {
    const headers = { 'Content-Type': 'application/json' }
    const response = await appWith(secret).request(path, { method, headers, body: body && JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  return { parties, call }
}

test('receives, waits for and renews credentials with encrypted tokens', async () => {
  const { parties, call } = await startApi()
  const encrypted = async () => (await rows()).every(({ data }) => 'sealed' in data)

  const offer = await call('POST', '/api/requests', { input: parties.createOffer({ grant: 'authorization_code' }) })
  const { body } = await call('POST', `/api/requests/${offer.body.id}/approve`, {})
  expect([(await rows()).length, await encrypted()]).toEqual([1, true])
  const url = await parties.signIn(body.url)
  const received = await call('POST', '/api/authorization-responses', { url })
  expect(received.body).toMatchObject({ credentials: [{ name: 'Test PID', renewable: true }] })
  expect(received.body.credentials[0]).not.toHaveProperty('sealed')
  const { id } = received.body.credentials[0]
  // The issuer replaces the refresh token each time
  for (let round = 0; round < 2; round++) {
    expect(await call('POST', `/api/credentials/${id}/renew`)).toMatchObject({ status: 200, body: { id } })
  }

  const slow = await call('POST', '/api/requests', { input: parties.createOffer({ deferSeconds: 3600 }) })
  await call('POST', `/api/requests/${slow.body.id}/approve`, {})
  expect([(await rows()).length, await encrypted()]).toEqual([2, true])

  // The user learns that it is the server, and nothing is lost
  const message = expect.stringContaining('KEY_ENCRYPTION_SECRET is not set')
  expect(await call('GET', '/api/credentials', undefined, '')).toMatchObject({ status: 500, body: { message } })
  parties.finishDeferred()
  await db.update(deferredCredential).set({ nextCheckAt: 0 })
  expect((await call('POST', '/api/deferred-credentials/check')).body).toMatchObject({ changed: true, deferred: [] })
  expect((await call('GET', '/api/credentials')).body).toMatchObject([{ renewable: true }, { renewable: true }])
})

test('gives up on a deferred credential whose tokens can not be read', async () => {
  const { parties, call } = await startApi()
  const { body } = await call('POST', '/api/requests', { input: parties.createOffer({ deferSeconds: 3600 }) })
  await call('POST', `/api/requests/${body.id}/approve`, {})
  const [row] = await db.select().from(deferredCredential)
  if (!row) throw new Error('Not stored')
  const data = { ...row.data, sealed: { encrypted: 'A256GCM', iv: 'AAAA', ciphertext: 'AAAA' } }
  await db.update(deferredCredential).set({ data, nextCheckAt: 0 })
  expect((await call('POST', '/api/deferred-credentials/check')).body).toMatchObject({ changed: true, deferred: [] })
  expect((await call('GET', '/api/history')).body).toMatchObject([{ status: 'failed' }])
  expect(await db.select().from(holderKey)).toEqual([])
})
