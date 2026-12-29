import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import * as schema from './schema.ts'

/** Opens the database, and brings its schema up to date. */
export async function openDatabase(url: string) {
  const db = drizzle({ connection: { url }, schema })
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) })
  return db
}

export type Database = Awaited<ReturnType<typeof openDatabase>>
