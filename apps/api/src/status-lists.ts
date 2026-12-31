import { STATUS_LIST_PREFIX, type TrustListCache } from '@wallet/core'
import { createLimitedCache } from './list-cache.ts'
import type { Database } from './schema.ts'

/** Users choose the issuers, so without a limit anyone could fill the database. */
const MAX_LISTS = 100

/** Keeps the status lists of credentials for all users, next to the trust lists. */
export const createStatusListCache = (db: Database): TrustListCache =>
  createLimitedCache(db, [{ prefix: STATUS_LIST_PREFIX, max: MAX_LISTS }])
