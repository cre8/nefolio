import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openDatabase, openToRead } from './db.ts'
import { backgroundTask, credential, deferredCredential, historyEntry, user } from './schema.ts'
import { readStats } from './stats.ts'

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000)

let folder: string
let url: string
let db: Awaited<ReturnType<typeof openDatabase>>

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'stats-'))
  url = `file:${join(folder, 'wallet.db')}`
  db = await openDatabase(url)
})
afterEach(() => {
  db.$client.close()
  rmSync(folder, { recursive: true })
})

const addUser = (id: string, more: Partial<typeof user.$inferInsert> = {}) =>
  db
    .insert(user)
    .values({ id, name: id, email: `${id}@wallet.invalid`, createdAt: daysAgo(500), updatedAt: daysAgo(500), ...more })
const addCredential = (userId: string, id: string, format: string) =>
  db.insert(credential).values({ id, userId, data: { format } as never, createdAt: 1 })
const addRenewal = (userId: string, id: string, nextAttemptAt: number | null, attempts: number) =>
  db.insert(backgroundTask).values({ type: 'renewal', userId, id, nextAttemptAt, attempts })
const run = (databaseUrl: string) =>
  promisify(execFile)(process.execPath, [fileURLToPath(new URL('./stats-main.ts', import.meta.url))], {
    env: { DATABASE_URL: databaseUrl },
  })

test('is all zero for a new server', async () => {
  expect(await readStats(db)).toEqual({
    wallets: { total: 0, empty: 0, revoked: 0, usedIn7Days: 0, usedIn30Days: 0 },
    credentials: { total: 0, byFormat: {}, deferred: 0 },
    renewals: { due: 0, givenUp: 0 },
  })
})

test('counts the wallets', async () => {
  await addUser('today')
  await addUser('last week', { lastUsedAt: daysAgo(8) })
  await addUser('long ago', { lastUsedAt: daysAgo(31), walletRevokedAt: daysAgo(31) })
  await addUser('unknown', { lastUsedAt: null })
  await addCredential('today', 'a', 'dc+sd-jwt')
  await db.insert(historyEntry).values({ id: 'h', userId: 'last week', data: {} as never, createdAt: 1 })
  await db
    .insert(deferredCredential)
    .values({ id: 'd', userId: 'long ago', data: {} as never, nextCheckAt: 1, createdAt: 1 })
  expect((await readStats(db)).wallets).toEqual({ total: 4, empty: 1, revoked: 1, usedIn7Days: 1, usedIn30Days: 2 })
})

test('counts the credentials, and those that wait', async () => {
  await addUser('alice')
  await addUser('bob')
  await addCredential('alice', 'a', 'dc+sd-jwt')
  await addCredential('alice', 'b', 'mso_mdoc')
  await addCredential('bob', 'a', 'dc+sd-jwt')
  await db
    .insert(deferredCredential)
    .values({ id: 'd', userId: 'bob', data: {} as never, nextCheckAt: 1, createdAt: 1 })
  expect((await readStats(db)).credentials).toEqual({
    total: 3,
    byFormat: { 'dc+sd-jwt': 2, mso_mdoc: 1 },
    deferred: 1,
  })
})

test('tells the renewals that were given up from those that wait for the issuer', async () => {
  await addUser('alice')
  for (const id of ['due', 'failed once', 'given up', 'being prepared']) await addCredential('alice', id, 'mso_mdoc')
  await addRenewal('alice', 'due', 1, 0)
  await addRenewal('alice', 'failed once', 1, 1)
  await addRenewal('alice', 'given up', null, 5)
  await addRenewal('alice', 'being prepared', null, 0)
  await addRenewal('alice', 'deleted', null, 5)
  await db.insert(backgroundTask).values({ type: 'deferred', userId: 'alice', id: 'due', nextAttemptAt: 1 })
  expect((await readStats(db)).renewals).toEqual({ due: 2, givenUp: 1 })
})

test('the command prints totals while the server has the database open', async () => {
  await addUser('alice')
  await addCredential('alice', 'a', 'dc+sd-jwt')
  const { stdout } = await run(url)
  expect(stdout).toMatch(/^Wallets +1$/m)
  expect(stdout).toMatch(/^ {2}dc\+sd-jwt +1$/m)
  expect(stdout).not.toContain('alice')
})

test('the command creates no database', async () => {
  const missing = join(folder, 'missing.db')
  await expect(run(`file:${missing}`)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('no database'),
  })
  expect(existsSync(missing)).toBe(false)
})

test('the command says when the database is from another version, and leaves it as it is', async () => {
  await db.run('ALTER TABLE background_task RENAME COLUMN attempts TO other')
  await expect(run(url)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/^The database is from another version/),
  })
  await expect(db.run('SELECT other FROM background_task')).resolves.toBeDefined()
})

test('can not write', async () => {
  await addUser('alice')
  const reader = await openToRead(url)
  await expect(reader.delete(user)).rejects.toThrow()
  reader.$client.close()
  expect(await db.$count(user)).toBe(1)
})
