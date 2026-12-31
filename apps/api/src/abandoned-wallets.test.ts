import { readFileSync } from 'node:fs'
import { WalletError } from '@wallet/core'
import { eq, sql } from 'drizzle-orm'
import { beforeEach, expect, test, vi } from 'vitest'
import { type AbandonedWalletOptions, deleteAbandonedWallets, MIN_ABANDONED_DAYS } from './abandoned-wallets.ts'
import { openDatabase } from './db.ts'
import { deleteExpiredRows } from './expired-rows.ts'
import { createKeyVault } from './key-vault.ts'
import {
  backgroundTask,
  credential,
  type Database,
  historyEntry,
  lease,
  pendingRequest,
  protocolLog,
  session,
  user,
  verification,
} from './schema.ts'
import { UNUSED_DAYS } from './signer-app.ts'
import { createLocalSigners, type Signers } from './signers.ts'
import { createUses } from './uses.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS)

let db: Database
let signers: Signers
/** What the signer does before it deletes. */
let onDelete: (userId: string) => Promise<void>

beforeEach(async () => {
  db = await openDatabase(':memory:')
  const local = createLocalSigners({ db, webUrl: 'https://wallet.example', vault: createKeyVault(db, undefined) })
  onDelete = async () => {}
  signers = (userId) => {
    const signer = local(userId)
    return { ...signer, deletion: { ...signer.deletion, deleteUnused: () => onDelete(userId) } }
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const addUser = (id: string, lastUsedAt: Date | null, more: Partial<typeof user.$inferInsert> = {}) =>
  db.insert(user).values({
    ...{ id, name: id, email: `${id}@wallet.invalid`, createdAt: daysAgo(500), updatedAt: daysAgo(500), lastUsedAt },
    ...more,
  })
const addSession = (userId: string, updatedAt: Date, id = `session of ${userId}`) =>
  db.insert(session).values({ id, token: id, userId, expiresAt: new Date(), createdAt: updatedAt, updatedAt })
const addCredential = (userId: string) =>
  db.insert(credential).values({ id: 'c', userId, data: {} as never, createdAt: 1 })
const run = (options: Partial<AbandonedWalletOptions> = { afterDays: 90 }, isStopping?: () => boolean) =>
  deleteAbandonedWallets({ db, signers, ...options }, isStopping)
const users = async () => (await db.select().from(user)).map(({ id }) => id).sort()

test('deletes nothing unless the operator wants it', async () => {
  await addUser('old', daysAgo(5000))
  expect(await run({})).toEqual({ deleted: 0, refused: 0 })
  expect(await users()).toEqual(['old'])
})

test('deletes only the wallets that nobody used for that time', async () => {
  await addUser('abandoned', daysAgo(91))
  await addUser('used', daysAgo(89))
  // Signed in, and nothing more
  await addUser('signed in', daysAgo(400))
  await addSession('signed in', daysAgo(1))
  await addSession('abandoned', daysAgo(100))
  await addUser('unknown', null)
  expect(await run()).toEqual({ deleted: 1, refused: 0 })
  expect(await users()).toEqual(['signed in', 'unknown', 'used'])
  expect(await run()).toEqual({ deleted: 0, refused: 0 })
})

test('counts wallets from before the migration from then on', async () => {
  await addUser('before', daysAgo(400))
  const migration = readFileSync(new URL('../drizzle/0010_wallet_lifecycle.sql', import.meta.url), 'utf8')
  await db.run(sql.raw(migration.split('--> statement-breakpoint').at(-1) ?? ''))
  const [row] = await db.select().from(user)
  expect(Math.abs(Date.now() - (row?.lastUsedAt?.getTime() ?? 0))).toBeLessThan(5000)
  expect(await run()).toEqual({ deleted: 0, refused: 0 })
})

test('deletes empty wallets sooner, only if the operator wants that too', async () => {
  for (const id of ['empty', 'with a credential', 'with activity']) await addUser(id, daysAgo(10))
  await addUser('new', daysAgo(6))
  await addCredential('with a credential')
  await db.insert(historyEntry).values({ id: 'h', userId: 'with activity', data: {} as never, createdAt: 1 })
  expect(await run()).toMatchObject({ deleted: 0 })
  expect(await run({ emptyAfterDays: 7 })).toMatchObject({ deleted: 1 })
  expect(await users()).toEqual(['new', 'with a credential', 'with activity'])
})

test('a use at the same moment either keeps the wallet, or finds it deleted', async () => {
  for (let round = 0; round < 30; round++) {
    await addUser('alice', daysAgo(100))
    const [{ deleted }, kept] = await Promise.all([run(), createUses(db)('alice')])
    expect([round, await users()]).toEqual([round, kept ? ['alice'] : []])
    expect(deleted).toBe(kept ? 0 : 1)
    await db.delete(user)
  }
})

test('a use after it was chosen, and before it is marked, keeps it', async () => {
  await addUser('a', daysAgo(100))
  await addUser('b', daysAgo(100))
  // Both are on the same page by then
  onDelete = async () => void (await createUses(db)('b'))
  expect(await run()).toEqual({ deleted: 1, refused: 0 })
  expect(await users()).toEqual(['b'])
})

test('nobody can use a wallet while it is deleted, and an interrupted deletion goes on', async () => {
  await addUser('alice', daysAgo(100))
  const reported: unknown[] = []
  onDelete = async (userId) => {
    expect(await createUses(db)(userId)).toBe(false)
    throw new Error('The signer is down')
  }
  expect(await run({ afterDays: 90, reportError: (error) => reported.push(error) })).toEqual({ deleted: 0, refused: 0 })
  expect(reported).toEqual([new Error('The signer is down')])
  expect(await createUses(db)('alice')).toBe(false)
  onDelete = async () => {}
  expect(await run()).toEqual({ deleted: 1, refused: 0 })
  expect(await users()).toEqual([])
})

test('marks no wallet while the signer is down, and stops when that happens', async () => {
  for (const id of ['a', 'b', 'c']) await addUser(id, daysAgo(100))
  let healthy = false
  const options = { afterDays: 90, checkSigner: async () => healthy }
  expect(await run(options)).toEqual({ deleted: 0, refused: 0 })
  expect(await createUses(db)('a')).toBe(true)
  await db.update(user).set({ lastUsedAt: daysAgo(100) })

  healthy = true
  onDelete = async () => {
    healthy = false
  }
  expect(await run(options)).toEqual({ deleted: 1, refused: 0 })
  expect(await db.select({ id: user.id, abandonedAt: user.abandonedAt }).from(user)).toEqual([
    { id: 'b', abandonedAt: null },
    { id: 'c', abandonedAt: null },
  ])
})

test('keeps an expired request for the next run when its key could not be deleted', async () => {
  await addUser('alice', new Date())
  const data = { type: 'authorization', key: { keyId: 'key' } } as never
  await db.insert(pendingRequest).values({ id: 'old', userId: 'alice', data, createdAt: daysAgo(2).getTime() })
  const down = () => Promise.reject(new Error('The signer is down'))
  await expect(deleteExpiredRows(db, down)).rejects.toThrow('The signer is down')
  expect(await db.select().from(pendingRequest)).toHaveLength(1)
  await deleteExpiredRows(db, async () => {})
  expect(await db.select().from(pendingRequest)).toEqual([])
})

test.each([{}, { afterDays: 365 }, { emptyAfterDays: 365 }])(
  'keeps what was not deleted yet when the operator changes it to %j',
  async (options) => {
    await addUser('alice', daysAgo(100))
    onDelete = () => Promise.reject(new Error('The signer is down'))
    await run()
    onDelete = async () => {}
    expect(await run(options)).toEqual({ deleted: 0, refused: 0 })
    expect(await createUses(db)('alice')).toBe(true)
  }
)

test('keeps what the signer knows a later use of', async () => {
  await addUser('alice', daysAgo(100))
  onDelete = () => Promise.reject(new WalletError('not_confirmed', 'The wallet was used'))
  expect(await run()).toEqual({ deleted: 0, refused: 1 })
  expect(await createUses(db)('alice')).toBe(true)
})

test('goes through all of them, and stops in between when the server does', async () => {
  for (let index = 0; index < 250; index++) await addUser(`user ${index}`, daysAgo(index % 2 ? 100 : 1))
  let left = 20
  expect(await run({ afterDays: 90 }, () => left-- === 0)).toMatchObject({ deleted: 20 })
  expect(await run()).toMatchObject({ deleted: 105 })
  expect(await users()).toHaveLength(125)
})

test('can not be set to less than a signer of its own allows', () => {
  expect(MIN_ABANDONED_DAYS).toBeGreaterThanOrEqual(UNUSED_DAYS)
})

test('notes a use once a day', async () => {
  await addUser('alice', daysAgo(3))
  const update = vi.spyOn(db, 'update')
  const note = createUses(db)
  for (let index = 0; index < 5; index++) expect(await note('alice')).toBe(true)
  // Another server
  expect(await createUses(db)('alice')).toBe(true)
  expect(update).toHaveBeenCalledTimes(1)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DAY_MS + 1)
  expect(await note('alice')).toBe(true)
  expect(update).toHaveBeenCalledTimes(2)
  vi.restoreAllMocks()
  expect(await note('nobody')).toBe(false)
})

test('deletes what expired, and nothing else', async () => {
  await addUser('alice', new Date())
  const [past, future] = [new Date(Date.now() - 1000), new Date(Date.now() + 60_000)]
  for (const [id, expiresAt] of [
    ['old', past],
    ['new', future],
  ] as const) {
    await db.insert(session).values({ id, token: id, userId: 'alice', expiresAt, createdAt: past, updatedAt: past })
    await db.insert(verification).values({ id, identifier: id, value: id, expiresAt, createdAt: past, updatedAt: past })
    await db.insert(lease).values({ name: id, userId: 'alice', expiresAt: expiresAt.getTime() })
  }
  await addCredential('alice')
  for (const id of ['c', 'gone']) await db.insert(backgroundTask).values({ type: 'renewal', userId: 'alice', id })
  const data = (keyId: string) => ({ type: 'authorization', key: { keyId } }) as never
  await db.insert(pendingRequest).values([
    { id: 'old', userId: 'alice', data: data('key of old'), createdAt: daysAgo(2).getTime() },
    { id: 'new', userId: 'alice', data: data('key of new'), createdAt: Date.now() },
  ])
  const deleted: string[] = []
  await deleteExpiredRows(db, async (userId, keyId) => void deleted.push(`${userId}: ${keyId}`))

  expect(await db.select().from(session)).toMatchObject([{ id: 'new' }])
  expect(await db.select().from(verification)).toMatchObject([{ id: 'new' }])
  expect(await db.select().from(lease)).toMatchObject([{ name: 'new' }])
  expect(await db.select().from(backgroundTask)).toMatchObject([{ id: 'c' }])
  expect(await db.select().from(pendingRequest)).toMatchObject([{ id: 'new' }])
  expect(deleted).toEqual(['alice: key of old'])
  expect(await db.select().from(protocolLog)).toEqual([])
  expect(await db.select().from(user).where(eq(user.id, 'alice'))).toHaveLength(1)
})
