import {
  createDecodeBudget,
  decodeFullLog,
  type FullLog,
  type LogFlow,
  type LogPart,
  type ProtocolLog,
} from '@wallet/core'
import { and, asc, desc, eq, gte, isNotNull, lt, lte, notInArray, sql } from 'drizzle-orm'
import type { EncryptedValue, KeyVault } from './key-vault.ts'
import { type Database, historyEntry, protocolLog } from './schema.ts'

const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
/** In characters of JSON, for all logs of a user. */
const MAX_SIZE = 4_000_000
/** The same for what is kept with all secrets and data. When there is more, the oldest logs are only left without it. */
const MAX_FULL_SIZE = 16_000_000

/** A request that failed without an entry in the history, as the wallet could not even show it. */
export interface FailedRequest {
  id: string
  createdAt: number
  flow: LogFlow
  party?: string
  message: string
}

export interface StoredLogPart extends LogPart {
  /** Whether this part was also kept with everything, and whether `steps` has that. */
  full?: 'available' | 'included'
}

export interface ProtocolLogStore extends ProtocolLog {
  /** With `full` the steps have all secrets and data of the user, as far as they were kept. */
  get(id: string, options?: { full?: boolean }): Promise<StoredLogPart[]>
  listFailed(): Promise<FailedRequest[]>
}

export const deleteExpiredLogs = async (db: Database) => {
  await db.delete(protocolLog).where(lt(protocolLog.createdAt, Date.now() - LIFETIME_MS))
}

/** Lets the server answer others before it goes on. */
const giveWay = () => new Promise<void>((resolve) => setTimeout(resolve))

const isEncrypted = (value: FullLog | EncryptedValue): value is EncryptedValue => 'encrypted' in value

/**
 * What the wallet of one user exchanged. The wallet already removed the secrets and the values of claims. With `keepsAll`
 * it also passes on everything as it was, which is kept in a column of its own.
 */
export function createProtocolLog(
  db: Database,
  userId: string,
  { vault, keepsAll = false }: { vault: KeyVault; keepsAll?: boolean }
): ProtocolLogStore {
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

  const limitFullSize = async () => {
    const rows = await db
      .select({ id: protocolLog.id, size: sql<number>`length(${protocolLog.full})` })
      .from(protocolLog)
      .where(and(own, isNotNull(protocolLog.full)))
      .orderBy(desc(protocolLog.id))
    let total = 0
    const oldest = rows.find(({ size }) => {
      total += size
      return total > MAX_FULL_SIZE
    })
    if (!oldest) return
    await db
      .update(protocolLog)
      .set({ full: null })
      .where(and(own, lte(protocolLog.id, oldest.id)))
  }

  // Not the id of the log, as a copy has another one
  const placeOf = (createdAt: number) => ['protocol_log', userId, String(createdAt)]
  const open = async (createdAt: number, full: FullLog | EncryptedValue) =>
    isEncrypted(full) ? vault.open<FullLog>(full, placeOf(createdAt)) : full

  return {
    keepsAll,
    async add(id, part, { replace, full } = {}) {
      // Of all users, as someone who doesn't come back would keep theirs
      await deleteExpiredLogs(db)
      const { createdAt, action, flow, party, steps } = part
      if (replace) await db.delete(protocolLog).where(and(ownLog(id), eq(protocolLog.action, action)))
      const error = steps.find((step) => step.type === 'error')
      await db.insert(protocolLog).values({
        ...{ userId, logId: id, createdAt, action, data: part },
        full: full && ((await vault.seal(full, placeOf(createdAt))) ?? full),
        size: JSON.stringify(part).length,
        failure: error && { flow, party, message: error.messages[0] ?? 'Something went wrong' },
      })
      await limitSize()
      if (full) await limitFullSize()
    },
    async copy(from, to) {
      const rows = await db.select().from(protocolLog).where(ownLog(from)).orderBy(asc(protocolLog.id))
      // One by one, as D1 only takes 100 values in a query
      for (const { id: _, ...row } of rows) await db.insert(protocolLog).values({ ...row, logId: to })
      await limitSize()
      if (rows.some(({ full }) => full)) await limitFullSize()
    },
    async delete(id) {
      await db.delete(protocolLog).where(ownLog(id))
    },
    async get(id, { full = false } = {}) {
      const rows = await db
        .select({
          data: protocolLog.data,
          createdAt: protocolLog.createdAt,
          hasFull: sql<number>`${protocolLog.full} is not null`,
          full: full ? protocolLog.full : sql<null>`null`,
        })
        .from(protocolLog)
        .where(and(ownLog(id), isCurrent()))
        .orderBy(asc(protocolLog.createdAt), asc(protocolLog.id))
      const parts: StoredLogPart[] = []
      const budget = createDecodeBudget()
      // One after the other, as decoding them keeps the server from anything else
      for (const { data, createdAt, hasFull, full } of rows) {
        const opened = full && (await open(createdAt, full))
        if (opened) {
          parts.push({ ...data, steps: decodeFullLog(opened, budget), full: 'included' })
          await giveWay()
        } else parts.push(hasFull ? { ...data, full: 'available' } : data)
      }
      return parts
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
