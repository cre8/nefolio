import { and, eq, isNull } from 'drizzle-orm'
import { type Database, user } from './schema.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/** The oldest are forgotten above it, and only read from the database again. */
const MAX_USERS = 10_000

/**
 * Notes that a client uses a wallet, with one write a day. What the server does by itself is not a use. Returns `false` for
 * a wallet that is gone or just being deleted, see `abandoned-wallets.ts`.
 */
export function createUses(db: Database): (userId: string) => Promise<boolean> {
  /** Those that need no query. A wallet with a use of the last day is never abandoned. */
  const noted = new Map<string, number>()

  return async (userId) => {
    const now = Date.now()
    if ((noted.get(userId) ?? 0) > now - DAY_MS) return true
    const [found] = await db
      .select({ lastUsedAt: user.lastUsedAt, abandonedAt: user.abandonedAt })
      .from(user)
      .where(eq(user.id, userId))
    if (!found || found.abandonedAt) return false
    let at = found.lastUsedAt?.getTime() ?? 0
    if (at <= now - DAY_MS) {
      // The clean-up can have decided to delete it since then
      const saved = await db
        .update(user)
        .set({ lastUsedAt: new Date(now) })
        .where(and(eq(user.id, userId), isNull(user.abandonedAt)))
        .returning({ id: user.id })
      if (saved.length === 0) return false
      at = now
    }
    noted.delete(userId)
    const [oldest] = noted.keys()
    if (oldest !== undefined && noted.size >= MAX_USERS) noted.delete(oldest)
    noted.set(userId, at)
    return true
  }
}
