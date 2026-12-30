import { STATUS_LIST_PREFIX, type TrustListCache } from '@wallet/core'
import { and, eq, gte, lt, sql } from 'drizzle-orm'
import { type Database, trustList } from './schema.ts'
import { createListCache } from './trust.ts'

/** Users choose the issuers, so without a limit anyone could fill the database. */
const MAX_LISTS = 100
const DAY_MS = 24 * 60 * 60 * 1000
/** The outdated ones that are removed each time, so that it stays quick. More are removed than are added. */
const CLEAN_UP = 5

/** `;` follows `:`, so these are all keys with the prefix. This way it uses the index, and doesn't read the lists. */
const isStatusList = and(
  gte(trustList.url, STATUS_LIST_PREFIX),
  lt(trustList.url, `${STATUS_LIST_PREFIX.slice(0, -1)};`)
)

/** Keeps the status lists of credentials for all users, next to the trust lists. */
export function createStatusListCache(db: Database): TrustListCache {
  const { get, put } = createListCache(db)
  return {
    get,
    async put(state) {
      // As a new row, so that the order of the rows is that in which they were loaded
      await db.delete(trustList).where(eq(trustList.url, state.url))
      await put(state)

      const newest = sql`select rowid from ${trustList} where ${isStatusList} order by rowid desc limit ${MAX_LISTS}`
      await db.delete(trustList).where(and(isStatusList, sql`rowid not in (${newest})`))
      const oldest = sql`select rowid from ${trustList} where ${isStatusList} order by rowid limit ${CLEAN_UP}`
      const isOutdated = sql`json_extract(${trustList.state}, '$.checkedAt') < ${Date.now() - DAY_MS}`
      await db.delete(trustList).where(and(sql`rowid in (${oldest})`, isOutdated))
    },
  }
}
