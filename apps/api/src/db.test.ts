import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { expect, onTestFinished, test } from 'vitest'
import { openDatabase } from './db.ts'
import { createSettingsStore } from './own-settings.ts'
import { credential } from './schema.ts'

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url))

test('adds the settings of users to a database from before they had any', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'nefolio-db-'))
  onTestFinished(() => rmSync(folder, { recursive: true }))
  const url = `file:${folder}/wallet.db`

  // The migrations of then, as the server only applies those that are in the journal
  const migrationsFolder = join(folder, 'drizzle')
  cpSync(MIGRATIONS, migrationsFolder, { recursive: true })
  const journal = join(migrationsFolder, 'meta/_journal.json')
  const { entries, ...rest } = JSON.parse(readFileSync(journal, 'utf8'))
  writeFileSync(journal, JSON.stringify({ ...rest, entries: entries.filter(({ idx }: { idx: number }) => idx < 8) }))
  const before = drizzle({ connection: { url } })
  await migrate(before, { migrationsFolder })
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
