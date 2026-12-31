import { and, eq, lt, notExists, or } from 'drizzle-orm'
import { deleteExpiredLogs } from './protocol-log.ts'
import {
  attestationStatus,
  backgroundTask,
  credential,
  type Database,
  deferredCredential,
  lease,
  session,
  verification,
} from './schema.ts'
import { deleteExpiredRequests } from './stores.ts'

/**
 * Deletes what nobody can use any more. Most of it is also deleted when someone uses the wallet or signs in, but not for
 * those who don't come back.
 */
export async function deleteExpiredRows(db: Database, deleteKey: (userId: string, keyId: string) => Promise<void>) {
  const now = Date.now()
  await db.delete(session).where(lt(session.expiresAt, new Date(now)))
  await db.delete(verification).where(lt(verification.expiresAt, new Date(now)))
  await db.delete(lease).where(lt(lease.expiresAt, now))
  await db.delete(attestationStatus).where(lt(attestationStatus.expiresAt, now))
  // Of credentials that are gone, or no longer deferred
  const isMissing = (type: 'renewal' | 'deferred', table: typeof credential | typeof deferredCredential) =>
    and(
      eq(backgroundTask.type, type),
      notExists(
        db
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.userId, backgroundTask.userId), eq(table.id, backgroundTask.id)))
      )
    )
  await db.delete(backgroundTask).where(or(isMissing('renewal', credential), isMissing('deferred', deferredCredential)))
  await deleteExpiredLogs(db)
  await deleteExpiredRequests(db, deleteKey)
}
