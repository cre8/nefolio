import { and, desc, eq, gt, ne } from 'drizzle-orm'
import { type Database, pushSubscription, session } from './schema.ts'

/**
 * Where a user is signed in. Better Auth can list the sessions too, but only for a day after the sign-in, and with their
 * tokens.
 */
export function createSessions(options: { db: Database; userId: string; currentId: string }) {
  const { db, userId, currentId } = options

  return {
    async list() {
      const rows = await db
        .select({
          id: session.id,
          userAgent: session.userAgent,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        })
        .from(session)
        .where(and(eq(session.userId, userId), gt(session.expiresAt, new Date())))
        .orderBy(desc(session.updatedAt))
      return rows.map(({ id, userAgent, createdAt, updatedAt }) => ({
        id,
        userAgent: userAgent ?? undefined,
        createdAt: createdAt.getTime(),
        /** Better Auth updates it once a day, so it only tells the day. */
        lastActiveAt: updatedAt.getTime(),
        current: id === currentId,
      }))
    },

    async signOut(id: string) {
      await db.delete(session).where(and(eq(session.userId, userId), eq(session.id, id)))
      await db
        .delete(pushSubscription)
        .where(and(eq(pushSubscription.userId, userId), eq(pushSubscription.sessionId, id)))
    },

    async signOutOthers() {
      await db.delete(session).where(and(eq(session.userId, userId), ne(session.id, currentId)))
      await db
        .delete(pushSubscription)
        .where(and(eq(pushSubscription.userId, userId), ne(pushSubscription.sessionId, currentId)))
    },
  }
}
