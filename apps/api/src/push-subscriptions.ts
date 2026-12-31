import { WalletError, type WalletOptions } from '@wallet/core'
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, notInArray, sql } from 'drizzle-orm'
import { toBase64Url } from './base64.ts'
import type { EncryptedValue, KeyVault } from './key-vault.ts'
import { type Database, pushSubscription, user } from './schema.ts'
import { createStoredSecrets } from './stored-secrets.ts'
import { arePushKeys, encryptPushMessage, type PushIdentity, type PushKeys } from './web-push.ts'

const MINUTE_MS = 60 * 1000
/** The devices of one user. With more, the oldest goes. */
const MAX_PER_USER = 10
/** A push service that doesn't work in this many attempts gets nothing until there is something new. */
const MAX_ATTEMPTS = 5
/** Longer than sending can take, so that two servers don't send the same. */
const CLAIM_MS = 2 * MINUTE_MS
const TIMEOUT_MS = 10_000
/** How long a push service keeps it for a device that is off. */
const TTL_SECONDS = 3 * 24 * 60 * 60

/** All that a message says. It has nothing about the user, their credentials or an issuer. */
export type News = 'arrived' | 'failed'

/** What a browser gives to whoever may send to it. The address alone is enough to try, so all of it is a secret. */
export type PushSubscriptionData = { endpoint: string; keys: PushKeys } | { sealed: EncryptedValue }

export const subscriptionId = async (endpoint: string) =>
  toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))))

/** Notes what to tell the devices of a user. `createPushSender` sends it later, so that nobody has to wait for that. */
export const announce = async (db: Database, userId: string, news: News) => {
  await db
    .update(pushSubscription)
    .set({ pending: news, attempts: 0, nextAttemptAt: 0 })
    .where(eq(pushSubscription.userId, userId))
}

/** The devices of one user. */
export function createPushSubscriptions(options: { db: Database; vault: KeyVault; userId: string; sessionId: string }) {
  const { db, vault, userId, sessionId } = options
  const own = eq(pushSubscription.userId, userId)
  const secrets = createStoredSecrets(vault, 'push_subscription', userId)

  return {
    /** `current` is whether it belongs to this session, and not to an earlier one of the same browser or to another device. */
    async list(): Promise<{ id: string; current: boolean }[]> {
      const rows = await db.select().from(pushSubscription).where(own)
      for (const { id, data: stored } of rows) {
        const data = await secrets.upgrade(id, stored)
        if (data)
          await db
            .update(pushSubscription)
            .set({ data })
            .where(and(own, eq(pushSubscription.id, id)))
      }
      return rows.map(({ id, sessionId: session }) => ({ id, current: session === sessionId }))
    },

    async add(endpoint: string, keys: PushKeys): Promise<void> {
      const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined
      if (url?.protocol !== 'https:' || url.username || url.password || !(await arePushKeys(keys))) {
        throw new WalletError('invalid_request', 'This is not a push subscription of a browser')
      }
      const id = await subscriptionId(endpoint)
      const data = (await secrets.seal(id, { endpoint, keys })) as PushSubscriptionData
      // Someone else used this browser before
      await db.delete(pushSubscription).where(and(eq(pushSubscription.id, id), ne(pushSubscription.userId, userId)))
      await db
        .insert(pushSubscription)
        .values({ id, userId, sessionId, data, createdAt: Date.now() })
        .onConflictDoUpdate({ target: [pushSubscription.userId, pushSubscription.id], set: { sessionId, data } })
      const rows = await db
        .select({ id: pushSubscription.id })
        .from(pushSubscription)
        .where(own)
        .orderBy(asc(pushSubscription.createdAt))
      const surplus = rows.slice(0, Math.max(0, rows.length - MAX_PER_USER)).map(({ id }) => id)
      if (surplus.length > 0) await db.delete(pushSubscription).where(and(own, inArray(pushSubscription.id, surplus)))
    },

    async delete(id: string): Promise<void> {
      await db.delete(pushSubscription).where(and(own, eq(pushSubscription.id, id)))
    },

    /** The user saw it in the wallet. */
    async clearPending(): Promise<void> {
      await db.update(pushSubscription).set({ pending: null }).where(own)
    },
  }
}

/** Sends what is noted for the devices. */
export function createPushSender(options: {
  db: Database
  vault: KeyVault
  identity: PushIdentity
  /** The address is from the client, so this must not reach internal ones. */
  fetch: WalletOptions['fetch']
}) {
  const { db, vault, identity } = options
  const fetch = options.fetch as unknown as typeof globalThis.fetch
  type Row = typeof pushSubscription.$inferSelect
  const rowOf = ({ userId, id }: Row) => and(eq(pushSubscription.userId, userId), eq(pushSubscription.id, id))

  async function send(row: Row): Promise<void> {
    const { userId, id, pending, attempts } = row
    const remove = () => db.delete(pushSubscription).where(rowOf(row))
    const { data, complete } = await createStoredSecrets(vault, 'push_subscription', userId).open(id, row.data)
    if (!complete || !('endpoint' in data)) return void (await remove())

    const { endpoint, keys } = data
    let status = 0
    let reason: unknown
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: await identity.authorize(endpoint),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(TTL_SECONDS),
          // A later message replaces one that the device didn't get yet
          Topic: 'news',
        },
        body: await encryptPushMessage(new TextEncoder().encode(JSON.stringify({ news: pending })), keys),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      status = response.status
      reason = `status ${status}`
      // Nobody needs it, and it could be endless
      await response.body?.cancel()
    } catch (error) {
      reason = error instanceof Error ? error.message : error
    }

    if (status >= 200 && status < 300) {
      // Unless there is something else by now
      const unchanged = and(rowOf(row), eq(pushSubscription.pending, pending as News))
      await db.update(pushSubscription).set({ pending: null, attempts: 0 }).where(unchanged)
      return
    }
    // The browser gave it up
    if (status === 404 || status === 410) return void (await remove())
    console.warn(`The push service ${new URL(endpoint).host} did not take a message: ${reason}`)
    const temporary = status === 0 || status === 429 || status >= 500
    const next =
      temporary && attempts + 1 < MAX_ATTEMPTS
        ? { attempts: attempts + 1, nextAttemptAt: Date.now() + MINUTE_MS * 4 ** attempts }
        : { pending: null, attempts: 0 }
    await db.update(pushSubscription).set(next).where(rowOf(row))
  }

  return {
    /** Reserves up to `limit` messages, one for each user who isn't in `busy`, and returns what sends them. */
    async take(limit: number, busy: string[]): Promise<{ userId: string; send: () => Promise<void> }[]> {
      if (limit <= 0) return []
      const now = Date.now()
      const due = and(isNotNull(pushSubscription.pending), lte(pushSubscription.nextAttemptAt, now))
      const candidates = await db
        .select({ userId: pushSubscription.userId, id: sql<string>`min(${pushSubscription.id})` })
        .from(pushSubscription)
        .innerJoin(user, eq(user.id, pushSubscription.userId))
        .where(and(due, isNull(user.abandonedAt), busy.length > 0 ? notInArray(user.id, busy) : undefined))
        .groupBy(pushSubscription.userId)
        .orderBy(sql`random()`)
        .limit(limit)
      const taken = []
      for (const { userId, id } of candidates) {
        const [row] = await db
          .update(pushSubscription)
          .set({ nextAttemptAt: now + CLAIM_MS })
          .where(and(eq(pushSubscription.userId, userId), eq(pushSubscription.id, id), due))
          .returning()
        if (row) taken.push({ userId, send: () => send(row) })
      }
      return taken
    },
  }
}

export type PushSender = ReturnType<typeof createPushSender>
