import { createListCache } from './list-cache.ts'
import { loggable } from './loggable.ts'
import { type Database, user } from './schema.ts'

const TIMEOUT_MS = 2000
/** Longer than a check can take, so that there is only one at a time however many ask. */
const REUSE_MS = 5000

/** Whether something can be used. Why it can't is only logged, as anyone can ask. */
export function createHealthCheck(name: string, check: () => Promise<unknown>): () => Promise<boolean> {
  let last: { at: number; healthy: Promise<boolean> } | undefined

  async function run(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`No answer within ${TIMEOUT_MS} ms`)), TIMEOUT_MS)
    })
    try {
      await Promise.race([check(), timeout])
      return true
    } catch (error) {
      console.error(`The ${name} can't be used:`, loggable(error))
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  return () => {
    const now = Date.now()
    if (!last || now - last.at >= REUSE_MS) last = { at: now, healthy: run() }
    return last.healthy
  }
}

/** Reads a table, as SQLite doesn't open the file for a query without one. */
export const createDatabaseCheck = (db: Database) =>
  createHealthCheck('database', async () => db.select({ id: user.id }).from(user).limit(1))

/** Always writes the same row, as reading also works when the disk is full. */
export const createWriteCheck = (db: Database) =>
  createHealthCheck('database', () => createListCache(db).put({ url: 'health', checkedAt: Date.now() }))
