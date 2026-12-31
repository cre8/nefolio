import type { DeferredCredential, KeyStore, StoredCredential, WalletStorage } from '@wallet/core'
import { and, asc, desc, eq, inArray, lt, lte, sql } from 'drizzle-orm'
import { createKeyStore, type KeyVault } from './key-vault.ts'
import { announce } from './push-subscriptions.ts'
import { credential, type Database, deferredCredential, historyEntry, lease, pendingRequest } from './schema.ts'
import { createStoredSecrets } from './stored-secrets.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/** Each time another client changed the credential first, so even a few in a row are unlikely. */
const UPDATE_ATTEMPTS = 10

/** Requests that were never answered, of all users. */
export async function deleteExpiredRequests(
  db: Database,
  deleteKey: (owner: string, keyId: string) => Promise<void>
): Promise<void> {
  const expired = await db
    .select()
    .from(pendingRequest)
    .where(lt(pendingRequest.createdAt, Date.now() - DAY_MS))
  // Without decrypting them, as they are of others
  for (const { id, userId: owner, data } of expired) {
    // First, as nothing would know of the key any more when that fails
    if (data.type === 'authorization') await deleteKey(owner, data.key.keyId)
    await db.delete(pendingRequest).where(and(eq(pendingRequest.userId, owner), eq(pendingRequest.id, id)))
  }
}

/** The stores of one user. Every query has the user id in it, so one user can't reach the data of another. */
export function createStores(
  db: Database,
  userId: string,
  vault: KeyVault,
  /** Also for keys of others, as what expired is cleaned up for all users at once. */
  deleteKey = (owner: string, keyId: string) => vault.deleteHolderKey(owner, keyId),
  /** Whether saving a request deletes those of all users that expired. */
  { cleanUp = true } = {}
): { storage: WalletStorage; keys: KeyStore } {
  const ownCredential = (id: string) => and(eq(credential.userId, userId), eq(credential.id, id))

  const ownDeferred = (id: string) => and(eq(deferredCredential.userId, userId), eq(deferredCredential.id, id))
  const ownRequest = (id: string) => and(eq(pendingRequest.userId, userId), eq(pendingRequest.id, id))

  const secrets = {
    credential: createStoredSecrets(vault, 'credential', userId),
    deferred: createStoredSecrets(vault, 'deferred_credential', userId),
    request: createStoredSecrets(vault, 'pending_request', userId),
  }

  // A row with secrets that can't be read must not make the rest of the wallet useless. `id` is that of the row, as the one
  // in its JSON moves with it

  /** Then the credential can still be shown and shared, but not renewed. */
  async function openCredential(id: string, stored: StoredCredential): Promise<StoredCredential> {
    const { data, complete } = await secrets.credential.open(id, stored)
    return complete ? data : { ...data, refresh: undefined }
  }

  /** Then the issuer refuses this token, which ends the issuance. An empty one would not be a valid request. */
  async function openDeferred(id: string, stored: Omit<DeferredCredential, 'nextCheckAt'>) {
    const { data, complete } = await secrets.deferred.open(id, stored)
    return complete ? data : { ...data, accessToken: 'unreadable' }
  }

  return {
    keys: createKeyStore(vault, userId),

    storage: {
      async listCredentials() {
        const rows = await db
          .select()
          .from(credential)
          .where(eq(credential.userId, userId))
          .orderBy(asc(credential.createdAt))
        return Promise.all(
          rows.map(async ({ id, data: stored, revision }) => {
            const data = await secrets.credential.upgrade(id, stored)
            if (data) {
              const unchanged = and(ownCredential(id), eq(credential.revision, revision))
              await db.update(credential).set({ data }).where(unchanged)
            }
            return openCredential(id, stored)
          })
        )
      },
      async saveCredential(plain) {
        const data = await secrets.credential.seal(plain.id, plain)
        await db
          .insert(credential)
          .values({ id: data.id, userId, data, createdAt: data.createdAt })
          .onConflictDoUpdate({
            target: [credential.userId, credential.id],
            set: { data, revision: sql`${credential.revision} + 1` },
          })
      },
      async updateCredential(id, change) {
        for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
          const [row] = await db.select().from(credential).where(ownCredential(id))
          if (!row) return undefined
          const changed = change(await openCredential(id, row.data))
          const data = await secrets.credential.seal(id, changed)
          const saved = await db
            .update(credential)
            .set({ data, revision: row.revision + 1 })
            .where(and(ownCredential(id), eq(credential.revision, row.revision)))
            .returning({ id: credential.id })
          if (saved.length > 0) return changed
        }
        throw new Error('The credential is changed by too many clients at once')
      },
      async deleteCredential(id) {
        await db.delete(credential).where(ownCredential(id))
      },
      async listDeferred() {
        const rows = await db
          .select()
          .from(deferredCredential)
          .where(eq(deferredCredential.userId, userId))
          .orderBy(asc(deferredCredential.createdAt))
        return Promise.all(
          rows.map(async ({ id, data: stored, nextCheckAt }) => {
            const data = await secrets.deferred.upgrade(id, stored)
            if (data) {
              // Another client can have saved it with new tokens in the meantime, which are then encrypted
              const inTheClear = sql`json_extract(${deferredCredential.data}, '$.sealed') is null`
              await db
                .update(deferredCredential)
                .set({ data })
                .where(and(ownDeferred(id), inTheClear))
            }
            return { ...(await openDeferred(id, stored)), nextCheckAt }
          })
        )
      },
      async saveDeferred({ nextCheckAt, ...plain }) {
        const data = await secrets.deferred.seal(plain.id, plain)
        await db
          .insert(deferredCredential)
          .values({ id: data.id, userId, data, nextCheckAt, createdAt: data.createdAt })
          .onConflictDoUpdate({
            target: [deferredCredential.userId, deferredCredential.id],
            set: { data, nextCheckAt },
          })
      },
      async claimDeferred(id, nextCheckAt) {
        const [row] = await db
          .update(deferredCredential)
          .set({ nextCheckAt })
          .where(and(ownDeferred(id), lte(deferredCredential.nextCheckAt, Date.now())))
          .returning()
        return row && { ...(await openDeferred(id, row.data)), nextCheckAt }
      },
      async deleteDeferred(id) {
        await db.delete(deferredCredential).where(ownDeferred(id))
      },
      async acquireLease(name, expiresAt) {
        const acquired = await db
          .insert(lease)
          .values({ name, userId, expiresAt })
          .onConflictDoUpdate({
            target: [lease.userId, lease.name],
            set: { expiresAt },
            setWhere: lte(lease.expiresAt, Date.now()),
          })
          .returning({ name: lease.name })
        return acquired.length > 0
      },
      async releaseLease(name, expiresAt) {
        await db
          .delete(lease)
          .where(and(eq(lease.userId, userId), eq(lease.name, name), eq(lease.expiresAt, expiresAt)))
      },
      async saveRequest(plain) {
        const data = await secrets.request.seal(plain.id, plain)
        if (cleanUp) await deleteExpiredRequests(db, deleteKey)
        await db.insert(pendingRequest).values({ id: data.id, userId, data, createdAt: data.createdAt })
      },
      async takeRequest(id) {
        const [row] = await db.select().from(pendingRequest).where(ownRequest(id))
        if (!row) return undefined
        // Before it is removed, so that it is not lost when the server has the wrong secret
        const { data, complete } = await secrets.request.open(id, row.data)
        const taken = await db.delete(pendingRequest).where(ownRequest(id)).returning({ id: pendingRequest.id })
        if (taken.length === 0) return undefined
        if (complete) return data
        if (data.type === 'authorization') await deleteKey(userId, data.key.keyId)
        return undefined
      },
      async getRequest(id) {
        const [row] = await db.select().from(pendingRequest).where(ownRequest(id))
        const opened = row && (await secrets.request.open(id, row.data))
        return opened?.complete ? opened.data : undefined
      },
      async listHistory() {
        const rows = await db
          .select()
          .from(historyEntry)
          .where(eq(historyEntry.userId, userId))
          .orderBy(desc(historyEntry.createdAt))
        return rows.map(({ data }) => data)
      },
      async saveHistoryEntry(data) {
        const { id, createdAt } = data
        await db
          .insert(historyEntry)
          .values({ id, userId, data, createdAt })
          .onConflictDoUpdate({ target: [historyEntry.userId, historyEntry.id], set: { data, createdAt } })
        if (data.unseen) await announce(db, userId, data.status === 'failed' ? 'failed' : 'arrived')
      },
      async deleteHistoryEntry(id) {
        await db.delete(historyEntry).where(and(eq(historyEntry.userId, userId), eq(historyEntry.id, id)))
      },
      async markHistorySeen(ids) {
        await db
          .update(historyEntry)
          .set({ data: sql`json_remove(${historyEntry.data}, '$.unseen')` })
          .where(and(eq(historyEntry.userId, userId), inArray(historyEntry.id, ids)))
      },
    },
  }
}
