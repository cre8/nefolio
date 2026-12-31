import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestParties, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createKeyVault } from './key-vault.ts'
import { type MoveOptions, moveToSigner } from './move-to-signer.ts'
import { checkHasNoKeys, createRemoteSigners } from './remote-signer.ts'
import { credential, holderKey, passkey, user, walletProvider } from './schema.ts'
import { createSignerApp } from './signer-app.ts'
import { createSoftwarePasskey } from './software-passkey.ts'

const origin = 'https://wallet.example'
const walletSecret = 'w'.repeat(32)
const signerSecret = 's'.repeat(32)
const token = 't'.repeat(32)

let folder: string
let walletUrl: string
let signerUrl: string
let opened: Awaited<ReturnType<typeof openDatabase>>[]
let parties: Awaited<ReturnType<typeof createTestParties>>
let app: ReturnType<typeof createApp>

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'move-to-signer-'))
  walletUrl = `file:${join(folder, 'wallet.db')}`
  signerUrl = `file:${join(folder, 'signer.db')}`
  opened = []
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  parties.settings.refreshTokens = true
})
afterEach(() => {
  stop()
  rmSync(folder, { recursive: true })
})

async function open(url: string) {
  const db = await openDatabase(url)
  opened.push(db)
  return db
}
const stop = () => {
  for (const db of opened.splice(0)) db.$client.close()
}

const partiesFetch = async (url: unknown, init?: unknown) =>
  parties.app.fetch(new Request(String(url), init as RequestInit))

/** The server as it was before. */
async function startWithoutSigner(keyEncryptionSecret?: string) {
  const db = await open(walletUrl)
  app = createApp({
    ...{ db, webUrl: origin, trustLists: [], keyEncryptionSecret },
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin }),
    fetch: partiesFetch as never,
  })
  return db
}

async function startWithSigner(keyEncryptionSecret?: string) {
  const [db, signerDb] = [await open(walletUrl), await open(signerUrl)]
  await checkHasNoKeys(db)
  const signer = createSignerApp({ db: signerDb, token, keyEncryptionSecret: signerSecret, webUrl: origin })
  const remote = createRemoteSigners({
    webUrl: origin,
    ...{ db, url: 'http://signer', token },
    fetch: (request) => signer.fetch(request),
  })
  app = createApp({
    ...{ db, webUrl: origin, trustLists: [], keyEncryptionSecret, signers: remote.signers },
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin, enroll: remote.enroll }),
    fetch: partiesFetch as never,
  })
  return { db, signerDb }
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

async function signUp(name: string) {
  const key = await createSoftwarePasskey(name)
  const options = await request('', 'GET', `/api/auth/passkey/generate-register-options?name=${name}&context=${name}`)
  const response = await key.register(options.body, { origin })
  const body = { response, name, createSession: true }
  const { cookie, status } = await request(options.cookie, 'POST', '/api/auth/passkey/verify-registration', body)
  expect(status).toBe(200)
  // The session is in the database of the wallet, so it is still there after the move
  return { key, call: (method: string, path: string, body?: unknown) => request(cookie, method, path, body) }
}
type User = Awaited<ReturnType<typeof signUp>>

async function receive({ call }: User, configurationId: 'pid' | 'pid-mdoc' = 'pid') {
  const offer = await call('POST', '/api/requests', { input: parties.createOffer({ configurationId }) })
  expect(await call('POST', `/api/requests/${offer.body.id}/approve`, {})).toMatchObject({ status: 200 })
}

async function present({ call, key }: User, dcqlQuery?: unknown) {
  const { id, url } = parties.createPresentationRequest({ dcqlQuery })
  const path = `/api/requests/${(await call('POST', '/api/requests', { input: url })).body.id}`
  const confirmation = await key.confirm((await call('POST', `${path}/confirmation`, {})).body)
  expect(await call('POST', `${path}/approve`, { confirmation })).toMatchObject({ status: 200 })
  return parties.outcome(id)
}

const move = (options: Partial<MoveOptions> = {}) =>
  moveToSigner({ walletUrl, signerUrl, signerSecret, move: true, ...options })

/** Everything that is left of a database. */
const bytesOf = (name: string) =>
  Buffer.concat(
    readdirSync(folder)
      .filter((file) => file.startsWith(name))
      .map((file) => readFileSync(join(folder, file)))
  )

/** Reads the private keys, before they are moved. */
async function privateKeys(secret?: string) {
  const db = await open(walletUrl)
  const vault = createKeyVault(db, secret)
  const rows = await db.select().from(holderKey)
  const keys = await Promise.all(rows.map(async (row) => String((await vault.readHolderKey(row)).d)))
  const stored = rows.map(({ privateJwk }) => String('encrypted' in privateJwk ? privateJwk.ciphertext : privateJwk.d))
  stop()
  return { keys, stored }
}

/** Fails like a process that is stopped there, as SQLite undoes a step that didn't get to its end. */
async function interruptAt(url: string, event: 'DELETE' | 'INSERT') {
  const db = await open(url)
  const when = event === 'INSERT' ? 'WHEN (SELECT count(*) FROM holder_key) = 2' : ''
  await db.run(
    sql.raw(`CREATE TRIGGER stop BEFORE ${event} ON holder_key ${when} BEGIN SELECT RAISE(ABORT, 'stopped'); END`)
  )
  stop()
  return async () => {
    await (await open(url)).run(sql`DROP TRIGGER stop`)
    stop()
  }
}

async function countKeys(url: string) {
  const count = (await (await open(url)).select().from(holderKey)).length
  stop()
  return count
}

test.each([undefined, walletSecret])(
  'a wallet still shares and renews after its keys were moved (%s)',
  async (secret) => {
    await startWithoutSigner(secret)
    const [alice, bob] = [await signUp('alice'), await signUp('bob')]
    await receive(alice)
    await receive(alice, 'pid-mdoc')
    await receive(bob)
    stop()
    const { keys, stored } = await privateKeys(secret)
    expect(keys.length).toBeGreaterThanOrEqual(9)
    for (const key of stored) expect(bytesOf('wallet.db').includes(key)).toBe(true)

    const counts = {
      users: { found: 2, missing: 2 },
      passkeys: { found: 2, missing: 2 },
      keys: { found: keys.length, missing: keys.length },
      refusedPasskeys: 0,
    }
    // By default it only says what it would do
    const before = bytesOf('wallet.db')
    expect(await move({ walletSecret: secret, move: false })).toEqual(counts)
    expect(bytesOf('wallet.db').equals(before)).toBe(true)
    expect(existsSync(join(folder, 'signer.db'))).toBe(false)

    expect(await move({ walletSecret: secret })).toEqual(counts)
    for (const key of [...keys, ...stored]) expect(bytesOf('wallet.db').includes(key)).toBe(false)
    for (const key of keys) expect(bytesOf('signer.db').includes(key)).toBe(false)

    const { db, signerDb } = await startWithSigner(secret)
    expect(await signerDb.select().from(user)).toMatchObject([{ name: 'Wallet' }, { name: 'Wallet' }])
    expect((await signerDb.select().from(passkey)).map(({ name }) => name)).toEqual([null, null])
    expect(await signerDb.select().from(credential)).toEqual([])
    expect(await db.select().from(walletProvider)).toHaveLength(1)

    expect(await present(alice)).toMatchObject({ status: 'verified', claims: { given_name: 'Erika' } })
    expect(await present(alice, MDOC_DCQL_QUERY)).toMatchObject({ status: 'verified', encrypted: true })
    expect(await present(bob)).toMatchObject({ status: 'verified' })
    for (const { id } of (await alice.call('GET', '/api/credentials')).body) {
      expect(await alice.call('POST', `/api/credentials/${id}/renew`)).toMatchObject({ status: 200 })
    }
    expect(await db.select().from(holderKey)).toEqual([])
    expect(await present(alice)).toMatchObject({ status: 'verified' })
  }
)

test('moves keys in the clear and encrypted ones together, and leaves no copy from before they were encrypted', async () => {
  await startWithoutSigner()
  const alice = await signUp('alice')
  await receive(alice)
  stop()
  const { keys } = await privateKeys()
  // With a secret, the keys that are used are encrypted, and the others stay
  const db = await startWithoutSigner(walletSecret)
  await present(alice)
  const encrypted = (await db.select().from(holderKey)).filter(({ privateJwk }) => 'encrypted' in privateJwk)
  expect(encrypted.length).toBeGreaterThan(0)
  expect(encrypted.length).toBeLessThan(keys.length)
  stop()

  await expect(move()).rejects.toThrow('WALLET_KEY_ENCRYPTION_SECRET is missing')
  await move({ walletSecret })
  for (const key of keys) expect(bytesOf('wallet.db').includes(key)).toBe(false)
  await startWithSigner(walletSecret)
  expect(await present(alice)).toMatchObject({ status: 'verified' })
})

test('changes nothing with a wrong secret', async () => {
  await startWithoutSigner(walletSecret)
  await receive(await signUp('alice'))
  stop()
  const count = await countKeys(walletUrl)
  for (const move_ of [false, true]) {
    const wrong = move({ walletSecret: 'y'.repeat(32), move: move_ })
    await expect(wrong).rejects.toThrow('WALLET_KEY_ENCRYPTION_SECRET is missing, or not the one')
    await expect(move({ walletSecret: signerSecret, move: move_ })).rejects.toThrow('a secret of its own')
  }
  expect(await countKeys(signerUrl)).toBe(0)
  expect(await countKeys(walletUrl)).toBe(count)

  // The signer was used with another one
  const signer = createKeyVault(await open(signerUrl), 'z'.repeat(32))
  await signer.providerIdentity()
  stop()
  await expect(move({ walletSecret })).rejects.toThrow('SIGNER_KEY_ENCRYPTION_SECRET is missing, or not the one')
  expect(await countKeys(walletUrl)).toBe(count)
})

test('can be interrupted and run again', async () => {
  await startWithoutSigner(walletSecret)
  const alice = await signUp('alice')
  await receive(alice)
  stop()
  const { keys, stored } = await privateKeys(walletSecret)

  // While the signer gets them: it has none of them then, also no user without keys
  const goOnWriting = await interruptAt(signerUrl, 'INSERT')
  await expect(move({ walletSecret })).rejects.toThrow()
  expect([await countKeys(walletUrl), await countKeys(signerUrl)]).toEqual([keys.length, 0])
  expect(await (await open(signerUrl)).select().from(user)).toEqual([])
  await goOnWriting()

  // Before the wallet deletes them: both have them
  const goOnDeleting = await interruptAt(walletUrl, 'DELETE')
  await expect(move({ walletSecret })).rejects.toThrow()
  expect([await countKeys(walletUrl), await countKeys(signerUrl)]).toEqual([keys.length, keys.length])
  await goOnDeleting()
  expect(await move({ walletSecret, move: false })).toMatchObject({
    users: { found: 1, missing: 0 },
    keys: { found: keys.length, missing: 0 },
  })

  // Before the file is written anew
  const db = await open(walletUrl)
  await db.delete(holderKey)
  stop()
  expect(stored.some((key) => bytesOf('wallet.db').includes(key))).toBe(true)
  expect(await move({ walletSecret })).toMatchObject({ keys: { found: 0, missing: 0 }, refusedPasskeys: 0 })
  for (const key of stored) expect(bytesOf('wallet.db').includes(key)).toBe(false)

  await startWithSigner(walletSecret)
  expect(await present(alice)).toMatchObject({ status: 'verified' })
})

test('keeps the keys in the wallet when the signer does not have them as they were', async () => {
  await startWithoutSigner(walletSecret)
  await receive(await signUp('alice'))
  stop()
  const count = await countKeys(walletUrl)
  // Each key ends up as something else than what was written
  await (await open(signerUrl)).run(sql`CREATE TRIGGER damage AFTER INSERT ON holder_key BEGIN
    UPDATE holder_key SET private_jwk = '{"d":"another"}' WHERE user_id = NEW.user_id AND id = NEW.id; END`)
  stop()
  await expect(move({ walletSecret })).rejects.toThrow('The wallet keeps all keys')
  expect(await countKeys(walletUrl)).toBe(count)
})

test('adds what is new to a signer that has some of it, but no passkey to a user that it has', async () => {
  await startWithoutSigner()
  const alice = await signUp('alice')
  await receive(alice)
  stop()
  await move()
  // The server ran without the signer once more
  const db = await startWithoutSigner()
  const bob = await signUp('bob')
  await receive(bob)
  await receive(alice, 'pid-mdoc')
  const [first] = await db.select().from(passkey).where(eq(passkey.credentialID, alice.key.id))
  if (!first) throw new Error('No passkey')
  await db.insert(passkey).values({ ...first, id: 'late', credentialID: 'late' })
  stop()

  expect(await move()).toMatchObject({
    users: { found: 2, missing: 1 },
    passkeys: { found: 3, missing: 1 },
    refusedPasskeys: 1,
  })
  const { signerDb } = await startWithSigner()
  expect((await signerDb.select().from(passkey)).map(({ credentialID }) => credentialID).sort()).toEqual(
    [alice.key.id, bob.key.id].sort()
  )
  expect(await present(alice, MDOC_DCQL_QUERY)).toMatchObject({ status: 'verified' })
  expect(await present(bob)).toMatchObject({ status: 'verified' })
})

test('refuses when the signer has something else in its place', async () => {
  await startWithoutSigner()
  await receive(await signUp('alice'))
  stop()
  const count = await countKeys(walletUrl)
  await move({ move: false })
  const [row] = await (await open(walletUrl)).select().from(holderKey)
  if (!row) throw new Error('No key')
  const signerDb = await open(signerUrl)
  const now = new Date()
  await signerDb.insert(user).values({ id: row.userId, name: '', email: '', createdAt: now, updatedAt: now })
  await createKeyVault(signerDb, signerSecret).addHolderKey(row.userId, row.id, { d: 'another' })
  stop()
  await expect(move()).rejects.toThrow('another key with the id')
  expect(await countKeys(walletUrl)).toBe(count)

  await expect(move({ signerUrl: walletUrl })).rejects.toThrow('a database each')
  await expect(move({ walletUrl: `file:${join(folder, 'missing.db')}` })).rejects.toThrow('no database of the wallet')
  expect(existsSync(join(folder, 'missing.db'))).toBe(false)
})

test('shows what it would move also for a database from before an update', async () => {
  const db = await startWithoutSigner()
  await receive(await signUp('alice'))
  // Only the move brings it up to date
  for (const column of ['last_used_at', 'abandoned_at']) await db.run(sql.raw(`ALTER TABLE user DROP COLUMN ${column}`))
  stop()
  expect(await move({ move: false })).toMatchObject({ users: { found: 1, missing: 1 } })
})

test('leaves nothing in a write-ahead log', async () => {
  const db = await startWithoutSigner()
  await db.$client.execute('PRAGMA journal_mode = WAL')
  await receive(await signUp('alice'))
  stop()
  const { keys } = await privateKeys()
  await move()
  for (const key of keys) expect(bytesOf('wallet.db').includes(key)).toBe(false)
})

test('refuses while someone writes to one of the databases', async () => {
  await startWithoutSigner()
  await receive(await signUp('alice'))
  stop()
  await move({ move: false })
  for (const url of [walletUrl, signerUrl]) {
    const transaction = await (await open(url)).$client.transaction('write')
    await expect(move()).rejects.toThrow('A database is in use')
    await transaction.rollback()
    stop()
  }
  expect(await countKeys(signerUrl)).toBe(0)
})

/** As an operator runs it. */
function run(args: string[], env: Record<string, string> = {}) {
  const script = fileURLToPath(new URL('./move-to-signer-main.ts', import.meta.url))
  const settings = {
    DATABASE_URL: walletUrl,
    SIGNER_DATABASE_URL: signerUrl,
    WALLET_KEY_ENCRYPTION_SECRET: walletSecret,
    SIGNER_KEY_ENCRYPTION_SECRET: signerSecret,
    // Where nothing listens
    WALLET_URL: 'http://127.0.0.1:9',
    SIGNER_URL: 'http://127.0.0.1:9',
  }
  return new Promise<{ code: unknown; output: string }>((resolve) => {
    execFile(process.execPath, [script, ...args], { env: { ...settings, ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, output: stdout + stderr })
    )
  })
}

test('the command only moves with --move, not while the server runs, and never shows a secret', {
  timeout: 60_000,
}, async () => {
  await startWithoutSigner(walletSecret)
  await receive(await signUp('alice'))
  stop()
  const { keys, stored } = await privateKeys(walletSecret)

  const dry = await run([])
  expect(dry).toMatchObject({ code: 0, output: expect.stringContaining(`keys: ${keys.length}\n`) })
  expect(dry.output).toMatch(/Nothing was changed.*back up/)
  const wrong = await run(['--move'], { WALLET_KEY_ENCRYPTION_SECRET: 'wrong-secret-'.repeat(4) })
  expect(wrong).toMatchObject({ code: 1, output: expect.stringContaining('not the one they were encrypted with') })
  const short = await run([], { SIGNER_KEY_ENCRYPTION_SECRET: 'too-short' })
  expect(short).toMatchObject({ code: 1, output: expect.stringContaining('SIGNER_KEY_ENCRYPTION_SECRET') })
  expect((await run(['--mvoe'])).code).toBe(1)

  const server = createServer((_, response) => response.end('{"status":"ok"}')).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  for (const name of ['WALLET_URL', 'SIGNER_URL']) {
    expect(await run(['--move'], { [name]: url })).toMatchObject({
      code: 1,
      output: expect.stringContaining('is running'),
    })
  }
  server.close()
  expect(await countKeys(walletUrl)).toBe(keys.length)

  const moved = await run(['--move'])
  expect(moved).toMatchObject({ code: 0, output: expect.stringContaining('Done.') })
  expect(await countKeys(walletUrl)).toBe(0)
  expect(await countKeys(signerUrl)).toBe(keys.length)
  const outputs = [dry, wrong, short, moved].map(({ output }) => output).join()
  for (const secret of [...keys, ...stored, walletSecret, signerSecret, 'wrong-secret', 'too-short']) {
    expect(outputs).not.toContain(secret)
  }
})
