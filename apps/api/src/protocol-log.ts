import type { LogFlow, LogPart, ProtocolLog } from '@wallet/core'
import { and, asc, desc, eq, gte, isNotNull, lt, lte, notInArray } from 'drizzle-orm'
import { type Database, historyEntry, protocolLog } from './schema.ts'

const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
/** In characters of JSON, for all logs of a user. */
const MAX_SIZE = 4_000_000

/** A request that failed without an entry in the history, as the wallet could not even show it. */
export interface FailedRequest {
  id: string
  createdAt: number
  flow: LogFlow
  party?: string
  message: string
}

export interface ProtocolLogStore extends ProtocolLog {
  get(id: string): Promise<LogPart[]>
  listFailed(): Promise<FailedRequest[]>
}

export const deleteExpiredLogs = async (db: Database) => {
  await db.delete(protocolLog).where(lt(protocolLog.createdAt, Date.now() - LIFETIME_MS))
}

/** What the wallet of one user exchanged. The wallet already removed the secrets and the values of claims. */
export function createProtocolLog(db: Database, userId: string): ProtocolLogStore {
  const own = eq(protocolLog.userId, userId)
  const ownLog = (id: string) => and(own, eq(protocolLog.logId, id))
  const isCurrent = () => gte(protocolLog.createdAt, Date.now() - LIFETIME_MS)

  /** Removes the oldest parts when there are too many. */
  const limitSize = async () => {
    const rows = await db
      .select({ id: protocolLog.id, size: protocolLog.size })
      .from(protocolLog)
      .where(own)
      .orderBy(desc(protocolLog.id))
    let total = 0
    const oldest = rows.find(({ size }) => {
      total += size
      return total > MAX_SIZE
    })
    if (oldest) await db.delete(protocolLog).where(and(own, lte(protocolLog.id, oldest.id)))
  }

  return {
    async add(id, part, { replace } = {}) {
      // Of all users, as someone who doesn't come back would keep theirs
      await deleteExpiredLogs(db)
      const { createdAt, action, flow, party, steps } = part
      if (replace) await db.delete(protocolLog).where(and(ownLog(id), eq(protocolLog.action, action)))
      const error = steps.find((step) => step.type === 'error')
      await db.insert(protocolLog).values({
        ...{ userId, logId: id, createdAt, action, data: part },
        size: JSON.stringify(part).length,
        failure: error && { flow, party, message: error.messages[0] ?? 'Something went wrong' },
      })
      await limitSize()
    },
    async copy(from, to) {
      const rows = await db.select().from(protocolLog).where(ownLog(from)).orderBy(asc(protocolLog.id))
      // One by one, as D1 only takes 100 values in a query
      for (const { id: _, ...row } of rows) await db.insert(protocolLog).values({ ...row, logId: to })
      await limitSize()
    },
    async delete(id) {
      await db.delete(protocolLog).where(ownLog(id))
    },
    async get(id) {
      const rows = await db
        .select({ data: protocolLog.data })
        .from(protocolLog)
        .where(and(ownLog(id), isCurrent()))
        .orderBy(asc(protocolLog.createdAt), asc(protocolLog.id))
      return rows.map(({ data }) => data)
    },
    async listFailed() {
      const entries = db.select({ id: historyEntry.id }).from(historyEntry).where(eq(historyEntry.userId, userId))
      const rows = await db
        .select({ id: protocolLog.logId, createdAt: protocolLog.createdAt, failure: protocolLog.failure })
        .from(protocolLog)
        .where(and(own, isCurrent(), isNotNull(protocolLog.failure), notInArray(protocolLog.logId, entries)))
        .orderBy(desc(protocolLog.id))
      const failed = new Map<string, FailedRequest>()
      for (const { id, createdAt, failure } of rows) {
        // The last failure of each
        if (failure && !failed.has(id)) failed.set(id, { id, createdAt, ...failure })
      }
      return [...failed.values()]
    },
  }
}
