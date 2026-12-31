import { existsSync } from 'node:fs'
import { openToRead } from './db.ts'
import { formatStats, readStats } from './stats.ts'

/** Prints how much the server is used, also while it runs, see docs/monitoring.md. */

const url = process.env.DATABASE_URL || 'file:wallet.db'

/** Whether a table or a column is missing, which the server adds when it starts. */
const isOtherVersion = (error: unknown): boolean =>
  error instanceof Error && (/no such (table|column)/.test(error.message) || isOtherVersion(error.cause))

async function main(): Promise<void> {
  // SQLite would create it
  if (url.startsWith('file:') && !existsSync(url.replace(/^file:(\/\/(?=\/))?/, ''))) {
    throw new Error(`There is no database at ${url}. Set DATABASE_URL to the one of the server`)
  }
  const db = await openToRead(url)
  try {
    console.log(formatStats(await readStats(db)))
  } catch (error) {
    if (!isOtherVersion(error)) throw error
    throw new Error(
      'The database is from another version than this command. Start the server of this version once, which updates it'
    )
  } finally {
    db.$client.close()
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
