import { readFileSync } from 'node:fs'
import { createTestParties } from '@wallet/test-parties'
import { eq, getTableColumns, getTableName, is, sql } from 'drizzle-orm'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createKeyVault } from './key-vault.ts'
import { createOwnListCache } from './own-lists.ts'
import { createPushReceiver } from './push-receiver.ts'
import { createRemoteSigners } from './remote-signer.ts'
import * as schema from './schema.ts'
import {
  backgroundTask,
  type Database,
  holderKey,
  lease,
  passkey,
  protocolLog,
  trustList,
  user,
  verification,
} from './schema.ts'
import { createSignerApp, UNUSED_DAYS } from './signer-app.ts'
import { createLocalSigners, type Signers } from './signers.ts'
import { createSoftwarePasskey } from './software-passkey.ts'
import { deleteUnusedWallet } from './wallet-deletion.ts'

const origin = 'https://wallet.example'
const refused = { status: 403, body: { error: 'not_confirmed' } }
const DAY_MS = 24 * 60 * 60 * 1000

let db: Database
/** The same as `db` without a separate signer. */
let signerDb: Database
let signers: Signers
let app: ReturnType<typeof createApp>
let parties: Awaited<ReturnType<typeof createTestParties>>
let reported: unknown[]
/** Runs before or after what the wallet asks the signer for. */
let onSignerCall: ((method: string, send: () => Promise<Response>) => Promise<Response>) | undefined
/** Runs once the parties answered. */
let onAnswer: ((url: string) => Promise<void>) | undefined

async function start(separate: boolean) {
  db = await openDatabase(':memory:')
  signerDb = separate ? await openDatabase(':memory:') : db
  onSignerCall = onAnswer = undefined
  reported = []
  const signer = createSignerApp({
    db: signerDb,
    token: 't'.repeat(32),
    keyEncryptionSecret: 'k'.repeat(32),
    webUrl: origin,
  })
  const remote = createRemoteSigners({
    ...{ db, webUrl: origin, url: 'http://signer', token: 't'.repeat(32) },
    fetch: async (request) => {
      const { method } = await request.clone().json()
      const send = async () => signer.fetch(request)
      return onSignerCall ? onSignerCall(method, send) : send()
    },
  })
  signers = separate ? remote.signers : createLocalSigners({ db, webUrl: origin, vault: createKeyVault(db, undefined) })
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  parties.settings.refreshTokens = true
  app = createApp({
    ...{ db, signers, webUrl: origin, trustLists: [], pushKey: 'key', reportError: (error) => reported.push(error) },
    auth: createAuth({
      ...{ db, secret: 'x'.repeat(32), webUrl: origin },
      enroll: separate ? remote.enroll : undefined,
    }),
    fetch: async (url, init) => {
      const response = await parties.app.fetch(new Request(String(url), init as RequestInit))
      await onAnswer?.(String(url))
      return response
    },
  })
}

afterEach(() => void vi.restoreAllMocks())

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

async function signUp(name: string) {
  const key = await createSoftwarePasskey(name)
  const options = await request('', 'GET', `/api/auth/passkey/generate-register-options?name=${name}&context=${name}`)
  const response = await key.register(options.body, { origin })
  const body = { response, name, createSession: true }
  const { status, cookie } = await request(options.cookie, 'POST', '/api/auth/passkey/verify-registration', body)
  expect(status).toBe(200)
  const [row] = await db.select().from(passkey).where(eq(passkey.credentialID, key.id))
  const call = (method: string, path: string, body?: unknown) => request(cookie, method, `/api${path}`, body)
  return { key, call, cookie, userId: row?.userId ?? '' }
}
type User = Awaited<ReturnType<typeof signUp>>

async function signIn({ key }: User) {
  const options = await request('', 'GET', '/api/auth/passkey/generate-authenticate-options')
  const response = await key.confirm(options.body)
  return request(options.cookie, 'POST', '/api/auth/passkey/verify-authentication', { response })
}

async function receive({ call }: User) {
  const { id } = (await call('POST', '/requests', { input: parties.createOffer() })).body
  return call('POST', `/requests/${id}/approve`, {})
}

async function remove({ call, key }: User) {
  const options = await call('POST', '/wallet/deletion')
  expect(options.status).toBe(200)
  return call('POST', '/wallet/delete', { confirmation: await key.confirm(options.body) })
}

const tables = Object.values(schema).flatMap((value): SQLiteTable[] => (is(value, SQLiteTable) ? [value] : []))

/** The tables of both databases that have something of a user, wherever it is in a row. */
async function tracesOf(userId: string) {
  const found: string[] = []
  for (const database of new Set([db, signerDb])) {
    for (const table of tables) {
      const rows = await database.select().from(table)
      if (JSON.stringify(rows).includes(userId)) found.push(getTableName(table))
    }
  }
  return found
}

test('every table with a user loses its rows with the user, or the user in them', () => {
  for (const table of tables.filter((table) => 'userId' in getTableColumns(table))) {
    const [key] = getTableConfig(table).foreignKeys
    const expected = table === schema.attestationStatus ? 'set null' : 'cascade'
    expect([getTableName(table), key?.onDelete]).toEqual([getTableName(table), expected])
  }
})

test('counts wallets from before as used when the signer began to note it', async () => {
  const migration = readFileSync(new URL('../drizzle/0009_count_unused_from_now.sql', import.meta.url), 'utf8')
  await start(true)
  const { userId } = await signUp('alice')
  await signerDb.update(user).set({ updatedAt: new Date(0) })
  await signerDb.run(sql.raw(migration))
  const [row] = await signerDb.select().from(user).where(eq(user.id, userId))
  expect(Math.abs(Date.now() - (row?.updatedAt.getTime() ?? 0))).toBeLessThan(5000)
})

describe.each([
  ['in the wallet', false],
  ['of its own', true],
])('with a signer %s', (_, separate) => {
  let alice: User
  let bob: User
  beforeEach(async () => {
    await start(separate)
    alice = await signUp('alice')
    bob = await signUp('bob')
  })

  test('deletes everything of the user, and nothing of others', async () => {
    for (const { call, userId } of [alice, bob]) {
      expect(await receive({ call } as User)).toMatchObject({ status: 200 })
      const trustLists = { mode: 'add', sources: ['https://lists.example/own.jwt'] }
      expect(await call('PATCH', '/settings', { trustLists })).toMatchObject({ status: 200 })
      await call('GET', '/trust-lists')
      parties.settings.deferSeconds = 60
      await receive({ call } as User)
      parties.settings.deferSeconds = undefined
      await call('POST', '/requests', { input: parties.createOffer() })
      await db.insert(lease).values({ name: 'old', userId, expiresAt: 0 })
      await db.insert(backgroundTask).values({ type: 'renewal', userId, id: 'credential' })
      const subscription = await createPushReceiver(`https://push.example/${userId}`)
      expect(await call('POST', '/push/subscriptions', subscription.subscription)).toMatchObject({ status: 204 })
      await call('POST', '/passkeys/registration', { name: 'x' })
      const { id } = (await call('POST', '/requests', { input: parties.createPresentationRequest().url })).body
      await call('POST', `/requests/${id}/confirmation`, {})
      // A challenge of Better Auth for someone who is signed in
      const { cookie } = userId === alice.userId ? alice : bob
      await request(cookie, 'GET', '/api/auth/passkey/generate-authenticate-options')
    }
    const before = await tracesOf(bob.userId)
    // All that can have something of a user
    const expected = tables.map(getTableName).filter((name) => !['account', 'wallet_provider'].includes(name))
    expect(new Set(before)).toEqual(new Set(expected))

    expect(await remove(alice)).toMatchObject({ status: 204 })
    expect(await tracesOf(alice.userId)).toEqual([])
    expect(await tracesOf(bob.userId)).toEqual(before)
    expect(await alice.call('GET', '/credentials')).toMatchObject({ status: 401 })
    expect((await signIn(alice)).status).toBeGreaterThanOrEqual(400)
    expect((await bob.call('GET', '/credentials')).body).toHaveLength(1)
    expect(reported).toEqual([])

    // The passkey is free again, for an authenticator that uses the same id
    const again = await signUp('alice')
    expect((await again.call('GET', '/credentials')).body).toEqual([])
  })

  test('refuses it without a confirmation of exactly that', async () => {
    await receive(alice)
    const attempt = async (confirmation: unknown) => alice.call('POST', '/wallet/delete', { confirmation })
    const options = async () => (await alice.call('POST', '/wallet/deletion')).body

    expect(await request('', 'POST', '/api/wallet/deletion')).toMatchObject({ status: 401 })
    expect(await alice.call('POST', '/wallet/delete', {})).toMatchObject({ status: 400 })
    expect(await attempt(await bob.key.confirm(await options()))).toMatchObject(refused)
    expect(await attempt(await alice.key.confirm(await options(), { userVerified: false }))).toMatchObject(refused)
    expect(await attempt(await alice.key.confirm(await options(), { origin: 'https://evil.example' }))).toMatchObject(
      refused
    )
    // That of a presentation, of signing in, and of another user
    const { id } = (await alice.call('POST', '/requests', { input: parties.createPresentationRequest().url })).body
    const sharing = (await alice.call('POST', `/requests/${id}/confirmation`, {})).body
    await options()
    expect(await attempt(await alice.key.confirm(sharing))).toMatchObject(refused)
    const signingIn = (await request('', 'GET', '/api/auth/passkey/generate-authenticate-options')).body
    await options()
    expect(await attempt(await alice.key.confirm(signingIn))).toMatchObject(refused)
    const ofBob = (await bob.call('POST', '/wallet/deletion')).body
    await options()
    expect(await attempt(await alice.key.confirm(ofBob))).toMatchObject(refused)
    // It is no confirmation for a presentation either
    const deletion = await alice.key.confirm(await options())
    expect(await alice.call('POST', `/requests/${id}/approve`, { confirmation: deletion })).toMatchObject(refused)
    // Too late, and only the last one counts
    const late = await alice.key.confirm(await options())
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
    expect(await attempt(late)).toMatchObject(refused)
    vi.restoreAllMocks()

    expect((await alice.call('GET', '/credentials')).body).toHaveLength(1)
    expect(await signerDb.select().from(user)).toHaveLength(2)
  })

  test('tells the issuer when it interrupts a renewal, and gives that client no odd error', async () => {
    await receive(alice)
    const [{ id }] = (await alice.call('GET', '/credentials')).body
    let removed: ReturnType<typeof remove> | undefined
    onAnswer = async (url) => {
      if (!url.endsWith('/credential')) return
      onAnswer = undefined
      removed = remove(alice)
      // Until the credential is gone
      await vi.waitFor(async () => expect(await db.select().from(schema.credential)).toEqual([]))
    }
    const renewal = await alice.call('POST', `/credentials/${id}/renew`)
    expect([401, 404]).toContain(renewal.status)
    expect(renewal.body.message).toContain('was deleted')
    expect(await removed).toMatchObject({ status: 204 })
    expect(parties.notifications.map(({ event }) => event)).toEqual(['credential_accepted', 'credential_deleted'])
    expect(await tracesOf(alice.userId)).toEqual([])
    expect(reported).toEqual([])
  })

  test('does not wait long for a renewal that hangs', async () => {
    await db.insert(lease).values({ name: 'refresh:x', userId: alice.userId, expiresAt: Date.now() + 120_000 })
    const start = performance.now()
    expect(await remove(alice)).toMatchObject({ status: 204 })
    expect(performance.now() - start).toBeLessThan(5000)
    expect(await tracesOf(alice.userId)).toEqual([])
  })

  test.each(['/token', '/credential', '/notification'])(
    'leaves nothing of a credential that is received at the same time (%s)',
    async (path) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      onAnswer = async (url) => {
        if (!url.endsWith(path)) return
        onAnswer = undefined
        expect(await remove(alice)).toMatchObject({ status: 204 })
      }
      const received = await receive(alice)
      expect(received).toMatchObject({ status: 401, body: { message: 'This wallet was deleted' } })
      expect(await tracesOf(alice.userId)).toEqual([])
      expect(await signerDb.select().from(holderKey)).toEqual([])
      expect(reported).toEqual([])
    }
  )

  test('keeps no list or confirmation that another client adds afterwards', async () => {
    const lists = createOwnListCache(db, alice.userId)
    const own = signers(alice.userId)
    expect(await remove(alice)).toMatchObject({ status: 204 })
    await lists.put({ url: 'https://lists.example/own.jwt', checkedAt: Date.now() })
    expect(await db.select().from(trustList)).toEqual([])
    await expect(own.passkeys.startAdding({ name: 'x', userName: 'x' })).rejects.toThrow('was deleted')
    expect(await tracesOf(alice.userId)).toEqual([])
    expect(await db.select().from(verification).where(sql`identifier like '%:%'`)).toEqual([])
  })

  test('limits how often it can be tried', async () => {
    // Otherwise one more is allowed each second, and a slow computer never reaches the limit
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => void vi.useRealTimers())
    const statuses: number[] = []
    for (let i = 0; i < 61; i++) statuses.push((await alice.call('POST', '/wallet/deletion')).status)
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true)
    expect(statuses.at(-1)).toBe(429)
  })
})

describe('when it is interrupted', () => {
  let alice: User
  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await start(true)
    alice = await signUp('alice')
    await receive(alice)
  })
  const keys = () => signerDb.select().from(holderKey)

  test('changes nothing while the signer is down', async () => {
    const { body } = await alice.call('POST', '/wallet/deletion')
    onSignerCall = async () => {
      throw new TypeError('fetch failed')
    }
    expect(await alice.call('POST', '/wallet/deletion')).toMatchObject({ status: 500 })
    const confirmation = await alice.key.confirm(body)
    expect(await alice.call('POST', '/wallet/delete', { confirmation })).toMatchObject({ status: 500 })
    onSignerCall = undefined
    expect((await alice.call('GET', '/credentials')).body).toHaveLength(1)
    expect(await keys()).not.toEqual([])
  })

  test.each([
    ['before the signer deleted the keys', false],
    ['after the signer deleted the keys', true],
  ])('can be repeated %s, also after signing in again', async (_, done) => {
    onSignerCall = async (method, send) => {
      if (method !== 'delete') return send()
      if (done) await send()
      throw new TypeError('fetch failed')
    }
    expect(await remove(alice)).toMatchObject({ status: 500 })
    expect((await keys()).length > 0).toBe(!done)
    expect(await signerDb.select().from(user)).toHaveLength(done ? 0 : 1)
    onSignerCall = undefined

    if (done) {
      const { url } = parties.createPresentationRequest()
      const { id } = (await alice.call('POST', '/requests', { input: url })).body
      const shared = await alice.call('POST', `/requests/${id}/confirmation`, {})
      expect(shared).toMatchObject({ status: 404, body: { message: expect.stringContaining('was deleted') } })
      // Still with the passkey, although the signer has none any more
      const bob = await signUp('bob')
      const { body } = await alice.call('POST', '/wallet/deletion')
      const confirmation = await bob.key.confirm(body)
      expect(await alice.call('POST', '/wallet/delete', { confirmation })).toMatchObject(refused)
      await remove(bob)
    }

    const { cookie, status } = await signIn(alice)
    expect(status).toBe(200)
    const call: User['call'] = (method, path, body) => request(cookie, method, `/api${path}`, body)
    expect(await remove({ ...alice, call })).toMatchObject({ status: 204 })
    expect(await tracesOf(alice.userId)).toEqual([])
    expect(await keys()).toEqual([])
  })

  test('an approval of the signer is only for this wallet', async () => {
    const bob = await signUp('bob')
    let approvalId = ''
    onSignerCall = async (method, send) => {
      if (method === 'delete') throw new TypeError('fetch failed')
      const response = await send()
      if (method === 'approveDeletion') approvalId = (await response.clone().json()).result
      return response
    }
    await remove(alice)
    expect(approvalId).not.toBe('')
    onSignerCall = undefined
    // As a wallet server that was taken over would
    const signer = createSignerApp({
      ...{ db: signerDb, token: 't'.repeat(32), keyEncryptionSecret: 'k'.repeat(32), webUrl: origin },
    })
    const send = (userId: string, approvalId: string) =>
      signer.request(`/users/${userId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${'t'.repeat(32)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'delete', approvalId }),
      })
    expect((await send(bob.userId, approvalId)).status).toBe(422)
    expect((await send(bob.userId, 'guess')).status).toBe(422)
    expect(await signerDb.select().from(user)).toHaveLength(2)
  })
})

describe('without the user', () => {
  const later = (days: number) => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + days * DAY_MS)

  test('deletes a wallet that the signer has not seen for long, and can be repeated', async () => {
    await start(true)
    const [alice, bob] = [await signUp('alice'), await signUp('bob')]
    await receive(alice)
    await receive(bob)
    const remaining = await tracesOf(bob.userId)
    later(UNUSED_DAYS + 2)
    // Interrupted once the signer is done
    onSignerCall = async (_, send) => {
      await send()
      throw new TypeError('fetch failed')
    }
    await expect(deleteUnusedWallet({ db, signers }, alice.userId)).rejects.toThrow('fetch failed')
    onSignerCall = undefined
    await deleteUnusedWallet({ db, signers }, alice.userId)
    await deleteUnusedWallet({ db, signers }, alice.userId)
    expect(await tracesOf(alice.userId)).toEqual([])
    expect(await tracesOf(bob.userId)).toEqual(remaining)
  })

  test('deletes nothing when the signer knows of a use, whatever the wallet says', async () => {
    await start(true)
    const alice = await signUp('alice')
    await receive(alice)
    const before = await tracesOf(alice.userId)
    // The database of the wallet doesn't matter
    await db.update(user).set({ updatedAt: new Date(0), createdAt: new Date(0) })
    await expect(deleteUnusedWallet({ db, signers }, alice.userId)).rejects.toMatchObject({ code: 'not_confirmed' })

    later(UNUSED_DAYS - 1)
    // This counts as a use, and it starts anew
    await signers(alice.userId).signer.createKey()
    later(UNUSED_DAYS - 1)
    await expect(deleteUnusedWallet({ db, signers }, alice.userId)).rejects.toMatchObject({ code: 'not_confirmed' })
    // Asking for it or deleting a key doesn't
    await signers(alice.userId).signer.deleteKey('unknown')
    expect(await tracesOf(alice.userId)).toEqual(before)
    later(3)
    await deleteUnusedWallet({ db, signers }, alice.userId)
    expect(await tracesOf(alice.userId)).toEqual([])
  })

  test('leaves the decision to the caller without a separate signer', async () => {
    await start(false)
    const alice = await signUp('alice')
    await receive(alice)
    expect(await db.select().from(protocolLog)).not.toEqual([])
    await deleteUnusedWallet({ db, signers }, alice.userId)
    expect(await tracesOf(alice.userId)).toEqual([])
  })
})
