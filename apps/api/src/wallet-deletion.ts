import { and, eq, gt, or, sql } from 'drizzle-orm'
import { type ConfirmationOptions, type ConfirmedAction, createConfirmer } from './confirmation.ts'
import { createOwnListCache } from './own-lists.ts'
import { credential, type Database, deferredCredential, lease, pendingRequest, user, verification } from './schema.ts'
import type { Signers, UserSigner } from './signers.ts'

/** How long a deletion waits for renewals that are running, so that they can tell the issuer. */
const WAIT_MS = 3000
/** Not more often, as Cloudflare limits how many queries a request can make. */
const POLL_MS = 250

interface WalletServer {
  db: Database
  signers: Signers
}

/**
 * Deletes a wallet that its user confirmed to delete. When it is interrupted, the user can do it again: the user and their
 * passkeys here go last, and `remote-signer.ts` doesn't need those in the signer once they are gone there.
 */
export async function deleteWallet({ db, signers }: WalletServer, userId: string, confirmation: unknown) {
  const deleteKeys = await signers(userId).deletion.approve(confirmation)
  await endIssuances(db, userId)
  // Before the user here, as nobody could ask the signer to delete them afterwards
  await deleteKeys()
  await deleteUserData(db, userId)
}

/**
 * Deletes a wallet without its user, for one that was abandoned. The caller decides which ones are. A signer that runs apart
 * doesn't rely on that, and throws when it knows of a use in the last `UNUSED_DAYS` days. Then nothing is deleted. It can
 * be called again after it was interrupted.
 */
export async function deleteUnusedWallet({ db, signers }: WalletServer, userId: string): Promise<void> {
  await signers(userId).deletion.deleteUnused()
  await deleteUserData(db, userId)
}

/**
 * A renewal that is running finds its credential gone, and tells the issuer that the user no longer wants it. That is signed
 * with a key of the wallet, so the keys have to stay for a moment.
 */
async function endIssuances(db: Database, userId: string): Promise<void> {
  for (const table of [credential, deferredCredential, pendingRequest]) {
    await db.delete(table).where(eq(table.userId, userId))
  }
  const deadline = Date.now() + WAIT_MS
  const running = and(eq(lease.userId, userId), gt(lease.expiresAt, Date.now()))
  while (Date.now() < deadline) {
    if ((await db.select({ name: lease.name }).from(lease).where(running).limit(1)).length === 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

/** Everything that a database has of a user, that of the wallet or that of the signer. */
export async function deleteUserData(db: Database, userId: string): Promise<void> {
  /** The rows that don't refer to the user in a way that SQLite knows. */
  const deleteOthers = async () => {
    await createOwnListCache(db, userId).clear()
    // Confirmations have the user in their name, and those of Better Auth in their value
    const ofUser = or(
      sql`instr(${verification.identifier}, ${`:${userId}:`}) > 0`,
      sql`instr(${verification.value}, ${JSON.stringify(userId)}) > 0`
    )
    await db.delete(verification).where(ofUser)
  }
  await deleteOthers()
  // SQLite deletes the rows of all other tables in the same step, and then refuses new ones
  await db.delete(user).where(eq(user.id, userId))
  // Again, for what another client added in between. What it adds from now on it removes itself
  await deleteOthers()
}

/** Asks for the passkey, and has nothing to delete by itself, as the keys are in the same database as the user. */
export function createDeletion(options: ConfirmationOptions): UserSigner['deletion'] {
  const confirmer = createConfirmer(options)
  const action: ConfirmedAction = { type: 'delete-wallet', id: '', details: [options.userId] }
  return {
    start: () => confirmer.start(action),
    async approve(confirmation) {
      await confirmer.verify(action, confirmation)
      return async () => {}
    },
    deleteUnused: async () => {},
  }
}
