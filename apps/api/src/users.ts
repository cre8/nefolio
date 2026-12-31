import { eq } from 'drizzle-orm'
import { type Database, user } from './schema.ts'

/** Whether another client deleted the wallet in the meantime. Nothing can be saved for it any more. */
export async function isDeleted(db: Database, userId: string): Promise<boolean> {
  const [found] = await db.select({ id: user.id }).from(user).where(eq(user.id, userId))
  return !found
}
