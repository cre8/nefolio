import type { TrustListCache } from '@wallet/core'
import { and, eq, gte, lt, sql } from 'drizzle-orm'
import { type Database, trustList } from './schema.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/** The outdated ones that are removed each time, so that it stays quick. More are removed than are added. */
const CLEAN_UP = 5

/** Keeps what the server loads in the table of the trust lists. Nothing is removed from it. */
export const createListCache = (db: Database): TrustListCache => ({
  get: async (url) => (await db.select().from(trustList).where(eq(trustList.url, url)))[0]?.state,
  async put(state) {
    await db
      .insert(trustList)
      .values({ url: state.url, state })
      .onConflictDoUpdate({ target: trustList.url, set: { state } })
  },
})

/**
 * The rows whose key starts with a prefix that ends with `:`. As `;` follows `:`, these are all keys in between. This way it
 * uses the index, and doesn't read the lists.
 */
export const hasPrefix = (prefix: string) =>
  and(gte(trustList.url, prefix), lt(trustList.url, `${prefix.slice(0, -1)};`))

/**
 * The same for lists that users choose. Of those with a prefix only the `max` that were loaded last are kept, and with the last
 * prefix none that was not loaded for a day.
 */
export function createLimitedCache(db: Database, limits: { prefix: string; max: number }[]): TrustListCache {
  const { get, put } = createListCache(db)
  return {
    get,
    async put(state) {
      // As a new row, so that the order of the rows is that in which they were loaded
      await db.delete(trustList).where(eq(trustList.url, state.url))
      await put(state)

      for (const { prefix, max } of limits) {
        const newest = sql`select rowid from ${trustList} where ${hasPrefix(prefix)} order by rowid desc limit ${max}`
        await db.delete(trustList).where(and(hasPrefix(prefix), sql`rowid not in (${newest})`))
      }
      const all = hasPrefix(limits.at(-1)?.prefix ?? '')
      const oldest = sql`select rowid from ${trustList} where ${all} order by rowid limit ${CLEAN_UP}`
      const isOutdated = sql`json_extract(${trustList.state}, '$.checkedAt') < ${Date.now() - DAY_MS}`
      await db.delete(trustList).where(and(sql`rowid in (${oldest})`, isOutdated))
    },
  }
}
