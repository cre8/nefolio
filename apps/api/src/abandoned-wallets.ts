import { WalletError } from '@wallet/core'
import { and, asc, eq, gt, gte, isNotNull, isNull, lt, notExists, or, type SQL } from 'drizzle-orm'
import { loggable } from './loggable.ts'
import { credential, type Database, deferredCredential, historyEntry, session, user } from './schema.ts'
import type { Signers } from './signers.ts'
import { deleteUnusedWallet } from './wallet-deletion.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const PAGE_SIZE = 100

/** Shorter times are refused, as this can't be undone. A signer of its own also needs this one, see `UNUSED_DAYS` there. */
export const MIN_ABANDONED_DAYS = 90
/** For those that nothing was ever added to. */
export const MIN_ABANDONED_EMPTY_DAYS = 7

export interface AbandonedWalletOptions {
  db: Database
  signers: Signers
  /** After how many days without a use a wallet is deleted. By default never. */
  afterDays?: number
  /** The same for wallets without a credential and without any activity. */
  emptyAfterDays?: number
  /** Whether the signer can be used, when it is not this server itself. */
  checkSigner?: () => Promise<boolean>
  reportError?: (error: unknown) => void
}

/** For a query of `user`: the wallets that never had a credential or any activity. */
export const isEmpty = (db: Database) =>
  and(
    ...[credential, deferredCredential, historyEntry].map((table) =>
      notExists(db.select({ id: table.id }).from(table).where(eq(table.userId, user.id)))
    )
  )

/**
 * Deletes the wallets that nobody used for the time that the operator set. Each one is first marked, in one step with the
 * check that it wasn't used. From then on it can't be used any more, and before that a use keeps it. So nobody can come
 * back to a wallet of which a part is gone.
 */
export async function deleteAbandonedWallets(
  options: AbandonedWalletOptions,
  isStopping = () => false
): Promise<{ deleted: number; refused: number }> {
  const { db, signers, afterDays, emptyAfterDays, checkSigner, reportError } = options
  const result = { deleted: 0, refused: 0 }
  const now = Date.now()
  const daysAgo = (days: number) => new Date(now - days * DAY_MS)

  // The operator can have turned it off, or set a longer time, while the signer was down. Without its part the user can still
  // delete the rest
  const shortest = Math.min(afterDays ?? Number.POSITIVE_INFINITY, emptyAfterDays ?? Number.POSITIVE_INFINITY)
  const isKept = shortest === Number.POSITIVE_INFINITY ? undefined : gte(user.lastUsedAt, daysAgo(shortest))
  await db
    .update(user)
    .set({ abandonedAt: null })
    .where(and(isNotNull(user.abandonedAt), isKept))
  if (shortest === Number.POSITIVE_INFINITY) return result

  const unusedFor = (days: number) => {
    const before = daysAgo(days)
    // The session is also there for someone who just signed in, and didn't do anything yet
    const recent = db
      .select({ id: session.id })
      .from(session)
      .where(and(eq(session.userId, user.id), gte(session.updatedAt, before)))
    return and(lt(user.lastUsedAt, before), notExists(recent))
  }
  const abandoned: (SQL | undefined)[] = [
    ...(afterDays === undefined ? [] : [unusedFor(afterDays)]),
    ...(emptyAfterDays === undefined ? [] : [and(unusedFor(emptyAfterDays), isEmpty(db))]),
  ]
  const toMark = and(isNull(user.abandonedAt), or(...abandoned))

  let last = ''
  while (true) {
    // Also those that were marked when the server stopped or the signer was down
    const page = await db
      .select({ id: user.id, abandonedAt: user.abandonedAt })
      .from(user)
      .where(and(gt(user.id, last), or(isNotNull(user.abandonedAt), toMark)))
      .orderBy(asc(user.id))
      .limit(PAGE_SIZE)
    for (const { id, abandonedAt } of page) {
      if (isStopping()) return result
      // Otherwise all of them would be marked, and nobody could use theirs until the signer is back
      if (checkSigner && !(await checkSigner())) return result
      last = id
      if (!abandonedAt) {
        const marked = await db
          .update(user)
          .set({ abandonedAt: new Date() })
          .where(and(eq(user.id, id), toMark))
          .returning({ id: user.id })
        // It was used in the meantime
        if (marked.length === 0) continue
      }
      try {
        await deleteUnusedWallet({ db, signers }, id)
        result.deleted++
      } catch (error) {
        if (error instanceof WalletError && error.code === 'not_confirmed') {
          // The signer knows of a later use, and deleted nothing
          await db.update(user).set({ abandonedAt: null }).where(eq(user.id, id))
          result.refused++
          continue
        }
        // It stays marked, as the signer may have deleted its part. The next run goes on with it
        console.error('A wallet that nobody uses could not be deleted yet:', loggable(error))
        reportError?.(error)
      }
    }
    if (page.length < PAGE_SIZE) return result
  }
}
