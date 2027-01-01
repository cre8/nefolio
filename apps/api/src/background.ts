import { isFinalForRenewal, needsRenewal, WalletError, type WalletOptions } from '@wallet/core'
import { and, asc, eq, exists, gt, isNull, lte, sql } from 'drizzle-orm'
import { loggable } from './loggable.ts'
import type { PushSender } from './push-subscriptions.ts'
import { backgroundTask, credential, type Database, user } from './schema.ts'
import type { UserWallet, UserWallets } from './user-wallets.ts'
import { isDeleted } from './users.ts'

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** Nothing is done for a wallet that no client used for this long. It goes on when the user is back. */
export const ACTIVE_DAYS = 30

const TICK_MS = 5000
/** How many wallets the server works for at once, and how many of them for the same issuer. */
const MAX_TASKS = 5
const MAX_TASKS_PER_ISSUER = 2
const MAX_PUSHES = 5
/** After the signer could not be reached. */
const SIGNER_PAUSE_MS = MINUTE_MS
/** An open client asks at the time that the issuer says, and comes first. */
const CLIENT_FIRST_MS = 15 * 1000

/**
 * A task sends nothing new after this. What it sent has its usual time to be answered, as the answer can have a refresh token
 * that is only given once. Together it is less than the server has to stop, see `main.ts`. Only trust lists that are due and
 * slow at that moment can take longer, as their requests are not limited by this.
 */
const TASK_MS = 30 * 1000
const REQUEST_MS = 15 * 1000
/** Longer than a task, so that no other server starts the same renewal. */
const CLAIM_MS = 2 * MINUTE_MS

/** The renewals that become due at the same time are spread over this, as many credentials can expire at once. */
const SPREAD_MS = HOUR_MS
/** How often the credentials of each wallet are looked at. */
const ROUND_MS = HOUR_MS
const WALLETS_PER_TICK = 20
/** With the pauses in between, this is about four days. */
const MAX_RENEWAL_ATTEMPTS = 8

const HOUSEKEEPING_MS = HOUR_MS

/** The more often it failed, the longer the pause. Not the same for all, so that they don't come back at once. */
const pause = (attempts: number, first: number, factor: number, max: number) =>
  Math.min(first * factor ** (attempts - 1), max) * (0.8 + Math.random() * 0.4)
const renewalPause = (attempts: number) => pause(attempts, 5 * MINUTE_MS, 4, DAY_MS)
const deferredPause = (attempts: number) => pause(attempts, MINUTE_MS, 2, DAY_MS)
const issuerPause = (failures: number) => pause(failures, MINUTE_MS, 2, HOUR_MS)
/** An issuer often says 5 seconds, and then needs days. So the pauses grow with the time that it took so far. */
const patience = (since: number) => Math.min((Date.now() - since) / 10, HOUR_MS)

interface Task {
  type: 'deferred' | 'renewal'
  userId: string
  id: string
  issuer: string
  attempts: number
  createdAt: number
}

export interface BackgroundOptions {
  db: Database
  wallets: UserWallets
  fetch: WalletOptions['fetch']
  /** Sends the messages to browsers, when that is set up. */
  push?: PushSender
  /** What is done once an hour. It has to end soon once the server is stopping. */
  housekeeping?: (isStopping: () => boolean) => Promise<void>
  /** Whether the signer can be used, when it is not this server itself. */
  checkSigner?: () => Promise<boolean>
  reportError?: (error: unknown) => void
}

/**
 * Does what else only happens while a client has the wallet open: asks for deferred credentials, and renews those that need
 * it. In small pieces, each for another wallet and issuer, so that nobody holds up the others. Several servers and clients can
 * do the same at once, as each credential is reserved first.
 */
export function createBackground(options: BackgroundOptions) {
  const { db, wallets, push, housekeeping, checkSigner, reportError } = options
  /** What is running, with the issuer by its user. */
  const tasks = new Map<string, string>()
  const pushes = new Set<string>()
  const running = new Set<Promise<void>>()
  /** The issuers that don't answer, until when. */
  const paused = new Map<string, { failures: number; until: number }>()
  let stopping = false
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Where the round through all wallets is, and when the next one starts. */
  let round = { last: '', next: 0 }
  let nextHousekeeping = 0
  let signerPausedUntil = 0

  const report = (what: string, error: unknown) => {
    console.error(`${what}:`, loggable(error))
    reportError?.(error)
  }
  const activeSince = () => new Date(Date.now() - ACTIVE_DAYS * DAY_MS)

  /** Goes on without waiting for it. `stop` does. */
  function run(what: string, action: () => Promise<void>): Promise<void> {
    const promise = action()
      .catch((error) => report(what, error))
      .finally(() => running.delete(promise))
    running.add(promise)
    return promise
  }

  /**
   * One task for each user, and few for each issuer, in a random order. So it doesn't matter how many credentials someone has
   * that are due.
   */
  function findTasks(): Promise<Task[]> {
    const now = Date.now()
    const isActive = sql`u.last_used_at > ${activeSince().getTime()} and u.abandoned_at is null
      and u.wallet_revoked_at is null`
    return db.all<Task>(sql`
      with due as (
        select 'deferred' as type, d.user_id, d.id, json_extract(d.data, '$.issuer.identifier') as issuer,
          coalesce(t.attempts, 0) as attempts, d.created_at
        from deferred_credential d
        join user u on u.id = d.user_id
        left join background_task t on t.user_id = d.user_id and t.type = 'deferred' and t.id = d.id
        where ${isActive} and d.next_check_at <= ${now - CLIENT_FIRST_MS} and coalesce(t.next_attempt_at, 0) <= ${now}
        union all
        select 'renewal', t.user_id, t.id, json_extract(c.data, '$.credentialIssuer'), t.attempts, c.created_at
        from background_task t
        join user u on u.id = t.user_id
        join credential c on c.user_id = t.user_id and c.id = t.id
        where ${isActive} and t.type = 'renewal' and t.next_attempt_at <= ${now}
      ),
      by_user as (select *, row_number() over (partition by user_id order by random()) as user_turn from due),
      by_issuer as (
        select *, row_number() over (partition by issuer order by random()) as issuer_turn from by_user where user_turn = 1
      )
      select type, user_id as "userId", id, issuer, attempts, created_at as "createdAt"
      from by_issuer where issuer_turn <= ${MAX_TASKS_PER_ISSUER} order by random() limit 100`)
  }

  async function startTasks(): Promise<Promise<void>[]> {
    if (tasks.size >= MAX_TASKS || signerPausedUntil > Date.now()) return []
    const found = await findTasks()
    // Without it all of them fail, which would count as attempts, as if their issuers had refused
    if (found.length > 0 && checkSigner && !(await checkSigner())) {
      signerPausedUntil = Date.now() + SIGNER_PAUSE_MS
      return []
    }
    const started: Promise<void>[] = []
    for (const task of found) {
      if (stopping || tasks.size >= MAX_TASKS) break
      const issuer = originOf(task.issuer)
      const sameIssuer = [...tasks.values()].filter((other) => other === issuer).length
      const isPaused = (paused.get(issuer)?.until ?? 0) > Date.now()
      if (tasks.has(task.userId) || sameIssuer >= MAX_TASKS_PER_ISSUER || isPaused) continue
      tasks.set(task.userId, issuer)
      started.push(
        run(`The ${task.type} of a credential could not be done`, () => runTask(task, issuer)).then(() => {
          tasks.delete(task.userId)
          schedule(0)
        })
      )
    }
    return started
  }

  async function runTask(task: Task, issuer: string): Promise<void> {
    const requests = limitRequests(options.fetch, issuer)
    try {
      const opened = await wallets.open(task.userId, { fetch: requests.fetch })
      await (task.type === 'deferred' ? checkDeferred(task, opened) : renew(task, opened))
    } catch (error) {
      // Another client deleted the wallet in the meantime
      if (await isDeleted(db, task.userId).catch(() => false)) return
      // Or revoked it. From now on `findTasks` leaves it out
      if (isRevoked(error)) return
      await postpone(task, deferredPause(task.attempts + 1)).catch(() => {})
      throw error
    } finally {
      const failures = (paused.get(issuer)?.failures ?? 0) + 1
      paused.delete(issuer)
      if (requests.unreachable()) paused.set(issuer, { failures, until: Date.now() + issuerPause(failures) })
      for (const [other, { until }] of paused) if (until < Date.now() - DAY_MS) paused.delete(other)
    }
  }

  const rowOf = ({ type, userId, id }: Task) =>
    and(eq(backgroundTask.userId, userId), eq(backgroundTask.type, type), eq(backgroundTask.id, id))

  /** `failed` is whether it counts as an attempt that failed. Without a time the server gives up. */
  async function postpone(task: Task, wait: number | undefined, failed = true): Promise<void> {
    const { type, userId, id } = task
    const next = {
      attempts: failed ? task.attempts + 1 : 0,
      nextAttemptAt: wait === undefined ? null : Math.round(Date.now() + wait),
    }
    await db
      .insert(backgroundTask)
      .values({ type, userId, id, ...next })
      .onConflictDoUpdate({ target: [backgroundTask.userId, backgroundTask.type, backgroundTask.id], set: next })
  }

  async function checkDeferred(task: Task, { wallet }: UserWallet): Promise<void> {
    const result = await wallet.checkDeferredCredential(task.id)
    // A client was first
    if (!result) return
    if (result.status !== 'pending') return void (await db.delete(backgroundTask).where(rowOf(task)))
    if (result.error) await postpone(task, deferredPause(task.attempts + 1))
    else await postpone(task, patience(task.createdAt), false)
  }

  async function renew(task: Task, { wallet, storage }: UserWallet): Promise<void> {
    const claimed = await db
      .update(backgroundTask)
      .set({ nextAttemptAt: Date.now() + CLAIM_MS })
      .where(and(rowOf(task), lte(backgroundTask.nextAttemptAt, Date.now())))
      .returning({ attempts: backgroundTask.attempts })
    if (claimed.length === 0) return
    try {
      await wallet.renewIfNeeded(task.id)
    } catch (error) {
      if (!(error instanceof WalletError) || isRevoked(error)) throw error
      if (error.code !== 'request_not_found') {
        const isLast = isFinalForRenewal(error) || task.attempts + 1 >= MAX_RENEWAL_ATTEMPTS
        if (isLast) await wallet.reportFailedRenewal(task.id, error.message)
        return postpone(task, isLast ? undefined : renewalPause(task.attempts + 1))
      }
    }
    // When the issuer then refuses it, or the user cancels it, that was the answer. Asking again would go on forever
    if ((await storage.listDeferred()).some(({ renews }) => renews === task.id)) return postpone(task, undefined, false)
    // It has new copies, or a client did it
    await db.delete(backgroundTask).where(rowOf(task))
  }

  /** Looks at the credentials of the next wallets, and notes what has to be renewed. */
  async function findRenewals(): Promise<void> {
    if (round.next > Date.now()) return
    const renewable = db
      .select({ id: credential.id })
      .from(credential)
      .where(and(eq(credential.userId, user.id), sql`json_extract(${credential.data}, '$.refresh') is not null`))
    const users = await db
      .select({ id: user.id })
      .from(user)
      .where(
        and(
          gt(user.id, round.last),
          gt(user.lastUsedAt, activeSince()),
          isNull(user.abandonedAt),
          isNull(user.walletRevokedAt),
          exists(renewable)
        )
      )
      .orderBy(asc(user.id))
      .limit(WALLETS_PER_TICK)
    for (const { id } of users) {
      if (stopping) return
      round.last = id
      await noteRenewals(id).catch(async (error) => {
        // One wallet that can't be read must not hold up the others
        if (!(await isDeleted(db, id))) report('The credentials of a wallet could not be looked at', error)
      })
    }
    if (users.length < WALLETS_PER_TICK) round = { last: '', next: Date.now() + ROUND_MS }
  }

  async function noteRenewals(userId: string): Promise<void> {
    const { wallet, storage } = await wallets.open(userId)
    const deferred = new Set((await storage.listDeferred()).map(({ renews }) => renews))
    const rows = await db
      .select()
      .from(backgroundTask)
      .where(and(eq(backgroundTask.userId, userId), eq(backgroundTask.type, 'renewal')))
    for (const credential of await wallet.listCredentials()) {
      const { id, createdAt, renewedAt: issuedAt = createdAt } = credential
      const row = rows.find((row) => row.id === id)
      const isDue = needsRenewal(credential)
      if (row && (!isDue || row.issuedAt !== issuedAt)) {
        await db.delete(backgroundTask).where(rowOf({ type: 'renewal', userId, id } as Task))
      } else if (row) continue
      if (!isDue) continue
      // A client asked for a new version that isn't ready, see `renew`
      const nextAttemptAt = deferred.has(id) ? null : Math.round(Date.now() + Math.random() * SPREAD_MS)
      await db
        .insert(backgroundTask)
        .values({ type: 'renewal', userId, id, issuedAt, nextAttemptAt })
        .onConflictDoNothing()
    }
  }

  async function startPushes(): Promise<Promise<void>[]> {
    if (!push || stopping) return []
    const messages = await push.take(MAX_PUSHES - pushes.size, [...pushes])
    return messages.map(({ userId, send }) => {
      pushes.add(userId)
      return run('A message could not be sent', send).then(() => {
        pushes.delete(userId)
        schedule(0)
      })
    })
  }

  /** Starts what is due, and returns what then runs. */
  async function startDue(): Promise<Promise<void>[]> {
    const started: Promise<void>[] = []
    const steps: [string, () => Promise<Promise<void>[] | void>][] = [
      ['The renewals could not be found', findRenewals],
      ['The tasks could not be found', startTasks],
      ['The messages could not be found', startPushes],
    ]
    for (const [what, step] of steps) {
      if (stopping) break
      await run(what, async () => void started.push(...((await step()) ?? [])))
    }
    if (housekeeping && !stopping && nextHousekeeping <= Date.now()) {
      nextHousekeeping = Date.now() + HOUSEKEEPING_MS
      started.push(run('The clean-up failed', () => housekeeping(() => stopping)))
    }
    return started
  }

  let started = false
  let starting = false
  /** Whether something ended while the next ones were started, so that there is room for more. */
  let again = false
  function schedule(wait: number) {
    if (!started || stopping) return
    if (starting) {
      again = true
      return
    }
    clearTimeout(timer)
    timer = setTimeout(loop, wait)
  }
  async function loop() {
    starting = true
    again = false
    // Doesn't wait for what runs, as a slow issuer must not hold up the rest
    await startDue()
    starting = false
    schedule(again ? 0 : TICK_MS)
  }

  return {
    /** Does once what is due, and waits for it. For tests. */
    tick: async () => void (await Promise.all(await startDue())),
    start() {
      started = true
      schedule(TICK_MS)
    },
    /** Starts nothing new, and returns once what runs is done. A code or a token that was just used is not lost then. */
    async stop(): Promise<void> {
      stopping = true
      clearTimeout(timer)
      while (running.size > 0) await Promise.all(running)
    },
  }
}

const isRevoked = (error: unknown) => error instanceof WalletError && error.code === 'wallet_revoked'

const originOf = (issuer: string) => (URL.canParse(issuer) ? new URL(issuer).origin : issuer)

/** The requests of one task, with an end. */
function limitRequests(fetch: WalletOptions['fetch'], issuer: string) {
  const deadline = Date.now() + TASK_MS
  let failed = false
  const limited = (async (url, init, ...rest) => {
    try {
      if (Date.now() > deadline) throw new Error('The issuer took too long to answer the requests before this one')
      const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_MS), ...init }, ...rest)
      if (originOf(String(url)) === issuer) failed ||= [429, 502, 503, 504].includes(response.status)
      return response
    } catch (error) {
      // The metadata of a credential can be anywhere else, which says nothing about the issuer
      if (originOf(String(url)) === issuer) failed = true
      throw error
    }
  }) as WalletOptions['fetch']
  return {
    fetch: limited,
    /** Whether the issuer has a problem that isn't about this credential, so that others can wait too. */
    unreachable: () => failed,
  }
}
