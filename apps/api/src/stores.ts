import type { KeyStore, WalletStorage } from '@wallet/core'
import { generateEs256KeyPair, signEs256 } from '@wallet/core/webcrypto'
import { and, asc, desc, eq, inArray, lt, lte, sql } from 'drizzle-orm'
import type { KeyVault } from './key-vault.ts'
import {
  credential,
  type Database,
  deferredCredential,
  historyEntry,
  holderKey,
  lease,
  pendingRequest,
} from './schema.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/** Each time another client changed the credential first, so even a few in a row are unlikely. */
const UPDATE_ATTEMPTS = 10

/** The stores of one user. Every query has the user id in it, so one user can't reach the data of another. */
export function createStores(
  db: Database,
  userId: string,
  vault: KeyVault
): { storage: WalletStorage; keys: KeyStore } {
  const ownKey = (id: string) => and(eq(holderKey.userId, userId), eq(holderKey.id, id))
  const ownCredential = (id: string) => and(eq(credential.userId, userId), eq(credential.id, id))

  const ownDeferred = (id: string) => and(eq(deferredCredential.userId, userId), eq(deferredCredential.id, id))
  const ownRequest = (id: string) => and(eq(pendingRequest.userId, userId), eq(pendingRequest.id, id))

  return {
    keys: {
      async create() {
        const { publicJwk, privateJwk } = await generateEs256KeyPair()
        const keyId = crypto.randomUUID()
        await vault.addHolderKey(userId, keyId, privateJwk)
        return { keyId, publicJwk }
      },
      async sign(keyId, data) {
        const privateJwk = await vault.holderKey(userId, keyId)
        if (!privateJwk) throw new Error('Unknown key')
        return signEs256(privateJwk as Parameters<typeof signEs256>[0], data)
      },
      async delete(keyId) {
        await db.delete(holderKey).where(ownKey(keyId))
      },
    },

    storage: {
      async listCredentials() {
        const rows = await db
          .select()
          .from(credential)
          .where(eq(credential.userId, userId))
          .orderBy(asc(credential.createdAt))
        return rows.map(({ data }) => data)
      },
      async saveCredential(data) {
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
          const data = change(row.data)
          const saved = await db
            .update(credential)
            .set({ data, revision: row.revision + 1 })
            .where(and(ownCredential(id), eq(credential.revision, row.revision)))
            .returning({ id: credential.id })
          if (saved.length > 0) return data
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
        return rows.map(({ data, nextCheckAt }) => ({ ...data, nextCheckAt }))
      },
      async saveDeferred({ nextCheckAt, ...data }) {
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
        return row && { ...row.data, nextCheckAt }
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
      async saveRequest(data) {
        // Requests that were never answered, of all users
        const expired = await db
          .delete(pendingRequest)
          .where(lt(pendingRequest.createdAt, Date.now() - DAY_MS))
          .returning()
        const keyIds = expired.flatMap(({ data }) => (data.type === 'authorization' ? [data.key.keyId] : []))
        if (keyIds.length > 0) await db.delete(holderKey).where(inArray(holderKey.id, keyIds))
        await db.insert(pendingRequest).values({ id: data.id, userId, data, createdAt: data.createdAt })
      },
      async takeRequest(id) {
        const [row] = await db.delete(pendingRequest).where(ownRequest(id)).returning()
        return row?.data
      },
      async getRequest(id) {
        const [row] = await db.select().from(pendingRequest).where(ownRequest(id))
        return row?.data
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
      },
      async deleteHistoryEntry(id) {
        await db.delete(historyEntry).where(and(eq(historyEntry.userId, userId), eq(historyEntry.id, id)))
      },
    },
  }
}
