import { and, count, eq, exists, gt, gte, isNotNull, isNull, sql } from 'drizzle-orm'
import { isEmpty } from './abandoned-wallets.ts'
import { backgroundTask, credential, type Database, deferredCredential, user } from './schema.ts'

const DAY_MS = 24 * 60 * 60 * 1000

export interface Stats {
  wallets: { total: number; empty: number; revoked: number; usedIn7Days: number; usedIn30Days: number }
  credentials: { total: number; byFormat: Record<string, number>; deferred: number }
  renewals: { due: number; givenUp: number }
}

/**
 * How much the server is used. Only totals: never add a user, an issuer or a verifier, as someone who tests their own can be
 * recognized by its address.
 */
export async function readStats(db: Database): Promise<Stats> {
  // Not for one day, as `uses.ts` only notes a use when the last one is older than that
  const usedIn = (days: number) => db.$count(user, gte(user.lastUsedAt, new Date(Date.now() - days * DAY_MS)))
  const formats = await db
    .select({ format: sql<string>`json_extract(${credential.data}, '$.format')`, count: count() })
    .from(credential)
    .groupBy(sql`1`)
    .orderBy(sql`1`)
  // The task of a credential that was deleted stays until the next clean-up
  const isRenewal = and(
    eq(backgroundTask.type, 'renewal'),
    exists(
      db
        .select({ id: credential.id })
        .from(credential)
        .where(and(eq(credential.userId, backgroundTask.userId), eq(credential.id, backgroundTask.id)))
    )
  )

  return {
    wallets: {
      total: await db.$count(user),
      empty: await db.$count(user, isEmpty(db)),
      revoked: await db.$count(user, isNotNull(user.walletRevokedAt)),
      usedIn7Days: await usedIn(7),
      usedIn30Days: await usedIn(30),
    },
    credentials: {
      total: formats.reduce((sum, { count }) => sum + count, 0),
      byFormat: Object.fromEntries(formats.map(({ format, count }) => [format, count])),
      deferred: await db.$count(deferredCredential),
    },
    renewals: {
      due: await db.$count(backgroundTask, and(isRenewal, isNotNull(backgroundTask.nextAttemptAt))),
      // Without a failed attempt, the issuer is preparing the new version, see `background.ts`
      givenUp: await db.$count(
        backgroundTask,
        and(isRenewal, isNull(backgroundTask.nextAttemptAt), gt(backgroundTask.attempts, 0))
      ),
    },
  }
}

export function formatStats({ wallets, credentials, renewals }: Stats): string {
  const rows: [string, number][] = [
    ['Wallets', wallets.total],
    ['  Empty', wallets.empty],
    ['  Revoked', wallets.revoked],
    ['  Used in the last 7 days', wallets.usedIn7Days],
    ['  Used in the last 30 days', wallets.usedIn30Days],
    ['Credentials', credentials.total],
    ...Object.entries(credentials.byFormat).map(([format, count]): [string, number] => [`  ${format}`, count]),
    ['Waiting for the issuer', credentials.deferred],
    ['Renewals due', renewals.due],
    ['Renewals given up', renewals.givenUp],
  ]
  const width = Math.max(...rows.map(([, value]) => String(value).length))
  return rows.map(([name, value]) => `${name.padEnd(28)}${String(value).padStart(width)}`).join('\n')
}
