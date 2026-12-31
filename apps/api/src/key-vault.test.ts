import { createTestParties } from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, test } from 'vitest'
import { createApp } from './app.ts'
import type { Auth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createKeyVault } from './key-vault.ts'
import { type Database, holderKey, user, walletProvider } from './schema.ts'
import { createStores } from './stores.ts'

const SECRET = 'a secret of the operator, not a real one'
const OTHER_SECRET = 'another secret of the operator, not real'
const data = new TextEncoder().encode('data')
let db: Database

beforeEach(async () => {
  db = await openDatabase(':memory:')
  const now = new Date()
  await db
    .insert(user)
    .values(
      ['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now }))
    )
})

// As after a restart with this secret
const keysOf = (secret?: string, userId = 'alice') => createStores(db, userId, createKeyVault(db, secret)).keys
const provider = (secret?: string) => createKeyVault(db, secret).providerIdentity()
const storedKey = async (id: string) => (await db.select().from(holderKey).where(eq(holderKey.id, id)))[0]?.privateJwk
const storedProvider = async () => (await db.select().from(walletProvider))[0]?.identity

async function verifies(keys: ReturnType<typeof keysOf>, { keyId, publicJwk }: { keyId: string; publicJwk: object }) {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const key = await crypto.subtle.importKey('jwk', publicJwk as JsonWebKey, algorithm, false, ['verify'])
  return crypto.subtle.verify(algorithm, key, (await keys.sign(keyId, data)) as Uint8Array<ArrayBuffer>, data)
}

test('writes keys encrypted, each with its own IV', async () => {
  const keys = keysOf(SECRET)
  const [first, second] = [await keys.create(), await keys.create()]
  const stored = [await storedKey(first.keyId), await storedKey(second.keyId), await storedProvider()]
  for (const value of stored) {
    expect(value).toEqual({ encrypted: 'A256GCM', iv: expect.any(String), ciphertext: expect.any(String) })
  }
  expect(new Set(stored.map((value) => (value as { iv: string }).iv)).size).toBe(3)

  expect(await verifies(keys, first)).toBe(true)
  expect(await verifies(keysOf(SECRET), second)).toBe(true)
  expect((await provider(SECRET)).rootCertificate).toBe((await provider(SECRET)).rootCertificate)
})

test('works without a secret as before', async () => {
  const key = await keysOf().create()
  expect(await storedKey(key.keyId)).toMatchObject({ kty: 'EC', d: expect.any(String) })
  expect(await storedProvider()).toBeUndefined()
  expect(await verifies(keysOf(''), key)).toBe(true)
  const identity = await provider()
  expect(await storedProvider()).toEqual(identity)
  expect(() => createKeyVault(db, 'short')).toThrow('at least 32')
})

test('encrypts keys from before when they are used', async () => {
  const [used, unused] = [await keysOf().create(), await keysOf().create()]
  const identity = await provider()

  const keys = keysOf(SECRET)
  // Two clients at once
  expect(await Promise.all([verifies(keys, used), verifies(keysOf(SECRET), used)])).toEqual([true, true])
  expect(await storedKey(used.keyId)).toMatchObject({ encrypted: 'A256GCM' })
  expect(await storedKey(unused.keyId)).toHaveProperty('d')
  expect(await verifies(keysOf(SECRET), used)).toBe(true)

  expect(await storedProvider()).toMatchObject({ encrypted: 'A256GCM' })
  expect(await provider(SECRET)).toEqual(identity)
})

test('says so when the secret is missing or wrong, and changes nothing', async () => {
  const old = await keysOf().create()
  const key = await keysOf(SECRET).create()
  const before = [await db.select().from(holderKey), await storedProvider()]

  for (const [secret, message] of [
    [undefined, 'KEY_ENCRYPTION_SECRET is not set'],
    [OTHER_SECRET, 'KEY_ENCRYPTION_SECRET is not the one'],
  ] as const) {
    await expect(keysOf(secret).sign(key.keyId, data)).rejects.toThrow(message)
    // Neither in the clear nor with a second secret
    await expect(keysOf(secret).create()).rejects.toThrow(message)
    await expect(provider(secret)).rejects.toThrow(message)
  }
  await expect(keysOf(OTHER_SECRET).sign(old.keyId, data)).rejects.toThrow('is not the one')
  expect(await verifies(keysOf(), old)).toBe(true)
  expect([await db.select().from(holderKey), await storedProvider()]).toEqual(before)
  expect(await verifies(keysOf(SECRET), key)).toBe(true)
})

test('does not read a key that was moved to another row', async () => {
  const [first, second] = [await keysOf(SECRET).create(), await keysOf(SECRET).create()]
  const stolen = await storedKey(first.keyId)
  if (!stolen) throw new Error('Not stored')

  await db.update(holderKey).set({ privateJwk: stolen }).where(eq(holderKey.id, second.keyId))
  await expect(keysOf(SECRET).sign(second.keyId, data)).rejects.toThrow('could not be decrypted')
  await db.insert(holderKey).values({ id: first.keyId, userId: 'bob', privateJwk: stolen })
  await expect(keysOf(SECRET, 'bob').sign(first.keyId, data)).rejects.toThrow('could not be decrypted')
  expect(await verifies(keysOf(SECRET), first)).toBe(true)
})

test('receives and shares with encrypted keys, and reports a missing secret', async () => {
  const parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [
      await (await appWith(SECRET).request('/api/wallet-provider/certificate.pem')).text(),
    ],
  })
  const appWith = (keyEncryptionSecret?: string) =>
    createApp({
      ...{ db, webUrl: 'https://wallet.example', trustLists: [], keyEncryptionSecret },
      auth: {
        api: { getSession: async () => ({ user: { id: 'alice', name: 'alice' }, session: { id: '1' } }) },
      } as unknown as Auth,
      fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
    })
  const receive = async (app: ReturnType<typeof appWith>) => {
    const post = async (path: string, body: object) => {
      const headers = { 'Content-Type': 'application/json' }
      const response = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() }
    }
    const offer = await post('/api/requests', { input: parties.createOffer() })
    return offer.status === 201 ? post(`/api/requests/${offer.body.id}/approve`, {}) : offer
  }
  expect(await receive(appWith(SECRET))).toMatchObject({ status: 200, body: { credentials: [{ name: 'Test PID' }] } })
  const rows = await db.select().from(holderKey)
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.every(({ privateJwk }) => 'encrypted' in privateJwk)).toBe(true)

  const message = expect.stringContaining('KEY_ENCRYPTION_SECRET is not set')
  expect(await receive(appWith())).toMatchObject({ status: 500, body: { error: 'server_error', message } })
  const certificate = await appWith().request('/api/wallet-provider/certificate.pem')
  expect([certificate.status, await certificate.json()]).toMatchObject([500, { message }])
})
