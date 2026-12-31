import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { expect, onTestFinished, test } from 'vitest'
import { revokedAt, revokedEntries, revokeWallet, takeStatus } from './attestation-status.ts'
import { openDatabase } from './db.ts'
import { createSettingsStore } from './own-settings.ts'
import { credential } from './schema.ts'

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url))

/** A database with the first migrations only. */
async function createOldDatabase(migrations: number) {
  const folder = mkdtempSync(join(tmpdir(), 'nefolio-db-'))
  onTestFinished(() => rmSync(folder, { recursive: true }))
  const url = `file:${folder}/wallet.db`

  // The migrations of then, as the server only applies those that are in the journal
  const migrationsFolder = join(folder, 'drizzle')
  cpSync(MIGRATIONS, migrationsFolder, { recursive: true })
  const journal = join(migrationsFolder, 'meta/_journal.json')
  const { entries, ...rest } = JSON.parse(readFileSync(journal, 'utf8'))
  writeFileSync(
    journal,
    JSON.stringify({ ...rest, entries: entries.filter(({ idx }: { idx: number }) => idx < migrations) })
  )
  const before = drizzle({ connection: { url } })
  await migrate(before, { migrationsFolder })
  return { url, before }
}

test('adds the settings of users to a database from before they had any', async () => {
  const { url, before } = await createOldDatabase(8)
  await before.run(sql`insert into user values ('alice', 'alice', 'alice@wallet.invalid', 0, null, 0, 0)`)
  await before.run(sql`insert into credential values ('one', 'alice', '{"id":"one"}', 0, 0)`)
  await expect(before.run(sql`select * from wallet_settings`)).rejects.toThrow()
  before.$client.close()

  const db = await openDatabase(url)
  onTestFinished(() => db.$client.close())
  expect(await db.select().from(credential)).toMatchObject([{ id: 'one', userId: 'alice', data: { id: 'one' } }])
  const settings = createSettingsStore(db, 'alice')
  expect(await settings.read()).toEqual({ own: {}, revision: 0 })
  await settings.change({ clientId: 'mine' })
  expect(await settings.read()).toEqual({ own: { clientId: 'mine' }, revision: 1 })
})

test('lets users revoke a wallet from before that was possible', async () => {
  const { url, before } = await createOldDatabase(11)
  await before.run(sql`insert into user (id, name, email, email_verified, created_at, updated_at)
    values ('alice', 'alice', 'alice@wallet.invalid', 0, 0, 0)`)
  before.$client.close()

  const db = await openDatabase(url)
  onTestFinished(() => db.$client.close())
  expect(await revokedAt(db, 'alice')).toBeUndefined()
  const { list, idx } = await takeStatus(db, 'alice', Date.now() + 1000)
  expect(await revokedEntries(db, list)).toEqual([])
  await revokeWallet(db, 'alice')
  expect(await revokedEntries(db, list)).toEqual([idx])
})

test('waits while another program uses the file', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'nefolio-db-'))
  onTestFinished(() => rmSync(folder, { recursive: true }))
  const path = join(folder, 'wallet.db')
  const db = await openDatabase(`file:${path}`)
  onTestFinished(() => db.$client.close())
  // Another process, as this one does nothing else while it waits
  const script = `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])
    db.exec('BEGIN EXCLUSIVE')
    console.log('locked')
    setTimeout(() => db.exec('COMMIT'), 300)`
  const other = spawn(process.execPath, ['--no-warnings', '-e', script, path])
  await once(other.stdout, 'data')
  await createSettingsStore(db, 'nobody').read()
  await db.run(sql`insert into user (id, name, email, email_verified, created_at, updated_at)
    values ('alice', 'alice', 'alice@wallet.invalid', 0, 0, 0)`)
  if (other.exitCode === null) await once(other, 'exit')
  expect(other.exitCode).toBe(0)
})
