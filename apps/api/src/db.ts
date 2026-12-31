import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import * as schema from './schema.ts'

/**
 * How long to wait while another program uses the file, such as one that copies it. Without it SQLite fails at once, also when
 * a refresh token that can't be used again has to be saved. Nothing else is done while it waits.
 */
const BUSY_TIMEOUT_MS = 5000

/** Opens the database, and brings its schema up to date. */
export async function openDatabase(url: string, { timeout = BUSY_TIMEOUT_MS } = {}) {
  const db = drizzle({ connection: { url, timeout }, schema })
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) })
  return db
}

/** For a command next to the server. It changes nothing, also not the schema. Don't use a transaction, as that has its own connection. */
export async function openToRead(url: string) {
  const db = drizzle({ connection: { url, timeout: BUSY_TIMEOUT_MS }, schema })
  await db.run('PRAGMA query_only = on')
  return db
}
