import { WalletError } from '@wallet/core'
import { WALLET_STATUS_LIST_SIZE } from '@wallet/core/provider'
import { and, eq, exists, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm'
import { attestationStatus, type Database, user } from './schema.ts'
import { isDeleted } from './users.ts'

/** How many entries are tried before one is taken. How many of them are used also shows how full the list is. */
const CANDIDATES = 32
/**
 * A new list starts when more of them are used. That is more than half, as each attestation looks again and one unlucky look is
 * enough: with 16 it would happen at a quarter already.
 */
const MAX_USED = 25
/** Each time another wallet took the same entry first, which hardly happens even once. */
const ATTEMPTS = 10

/**
 * Takes an entry on a status list for a new attestation, at random and never one that was used before. So issuers can't tell
 * which attestations are of the same wallet. A new list starts once about half of the last one is used: that is estimated,
 * as counting would read all of its entries each time.
 *
 * It is one statement with the check that the wallet isn't revoked. So whatever happens at the same time, an attestation is
 * either refused or among those that `revokeWallet` revokes.
 */
export async function takeStatus(
  db: Database,
  userId: string,
  expiresAt: number
): Promise<{ list: string; idx: number }> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const [last] = await db.select({ list: max(attestationStatus.list) }).from(attestationStatus)
    let list = last?.list ?? 1
    const candidates = [...crypto.getRandomValues(new Uint32Array(CANDIDATES))].map(
      (random) => random % WALLET_STATUS_LIST_SIZE
    )
    const rows = await db
      .select({ idx: attestationStatus.idx })
      .from(attestationStatus)
      .where(and(eq(attestationStatus.list, list), inArray(attestationStatus.idx, candidates)))
    const used = new Set(rows.map(({ idx }) => idx))
    if (used.size > MAX_USED) {
      list++
      used.clear()
    }
    const idx = candidates.find((candidate) => !used.has(candidate))
    if (idx === undefined) continue
    const taken = await db.all(sql`
      insert into attestation_status (list, idx, user_id, expires_at)
      select ${list}, ${idx}, id, ${expiresAt} from user where id = ${userId} and wallet_revoked_at is null
      on conflict do nothing returning idx`)
    if (taken.length > 0) return { list: String(list), idx }
    if ((await revokedAt(db, userId)) !== undefined) {
      throw new WalletError('wallet_revoked', 'You revoked this wallet, so it gets no attestation for issuers any more')
    }
    if (await isDeleted(db, userId)) throw new WalletError('request_not_found', 'This wallet was deleted')
  }
  throw new Error('No free entry was found on the status list')
}

/** In milliseconds, or `undefined` when the wallet isn't revoked. */
export async function revokedAt(db: Database, userId: string): Promise<number | undefined> {
  const [found] = await db.select({ at: user.walletRevokedAt }).from(user).where(eq(user.id, userId))
  return found?.at?.getTime()
}

/**
 * Revokes all attestations of a wallet, for good. The user is marked first, as from then on `takeStatus` adds none. When it is
 * interrupted after that, `revokedEntries` still knows, and it can be done again. Returns when it was revoked first.
 */
export async function revokeWallet(db: Database, userId: string): Promise<number> {
  await db
    .update(user)
    .set({ walletRevokedAt: new Date() })
    .where(and(eq(user.id, userId), isNull(user.walletRevokedAt)))
  await finishRevocation(db, userId)
  const at = await revokedAt(db, userId)
  if (at === undefined) throw new WalletError('request_not_found', 'This wallet was deleted')
  return at
}

/** Marks the entries of a wallet if it was revoked. They have to say so by themselves once the user is deleted. */
export async function finishRevocation(db: Database, userId: string): Promise<void> {
  const revoked = db
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.id, userId), isNotNull(user.walletRevokedAt)))
  await db
    .update(attestationStatus)
    .set({ revoked: true })
    .where(and(eq(attestationStatus.userId, userId), exists(revoked)))
}

/** The revoked entries of a list, or `undefined` when no attestation refers to it. */
export async function revokedEntries(db: Database, id: string): Promise<number[] | undefined> {
  const list = Number(id)
  // Each list has one address
  if (!Number.isSafeInteger(list) || String(list) !== id) return undefined
  const ofList = eq(attestationStatus.list, list)
  const [any] = await db.select({ idx: attestationStatus.idx }).from(attestationStatus).where(ofList).limit(1)
  if (!any) return undefined
  // Before the others, so that an entry is not missed when it is marked in between. The cross join makes SQLite start with the
  // revoked users. It would else read the whole list, each time that it is signed
  const unfinished = await db
    .select({ idx: attestationStatus.idx })
    .from(user)
    .crossJoin(attestationStatus)
    .where(
      and(
        isNotNull(user.walletRevokedAt),
        eq(attestationStatus.userId, user.id),
        eq(attestationStatus.revoked, false),
        ofList
      )
    )
  // Written like in the index, as SQLite doesn't use it otherwise
  const revoked = await db
    .select({ idx: attestationStatus.idx })
    .from(attestationStatus)
    .where(and(ofList, sql`revoked = 1`))
  return [...unfinished, ...revoked].map(({ idx }) => idx)
}
