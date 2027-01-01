import { createHash, timingSafeEqual } from 'node:crypto'
import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import { type ApprovedPresentation, PRESENTATION_MISTAKES, WalletError } from '@wallet/core'
import { and, eq, lt } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { fromBase64, toBase64 } from './base64.ts'
import { createDatabaseCheck } from './health.ts'
import { createKeyVault } from './key-vault.ts'
import { loggable } from './loggable.ts'
import { type Database, passkey, user } from './schema.ts'
import { createLocalSigners, type LocalSignerOptions } from './signers.ts'
import { isDeleted } from './users.ts'
import { deleteUserData } from './wallet-deletion.ts'

/** The wallet goes on right after the approval, so this is only as long as that can take. */
const APPROVAL_LIFETIME_MS = 60 * 1000
/** A response can have several credentials with a portrait each, and a request the metadata of a verifier. */
const MAX_BYTES = 10 * 1024 * 1024

const DAY_MS = 24 * 60 * 60 * 1000
/** Only a wallet that was not used for this long is deleted without its user. */
export const UNUSED_DAYS = 90

const zText = z.string().min(1).max(1000)
/** Not checked further, as the user confirmed exactly this. */
const zPresentation = z.object({
  request: z.looseObject({ type: z.literal('presentation'), id: zText, view: z.looseObject({}) }),
  selection: z.object({
    selection: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    choices: z.array(z.int().min(0)).optional(),
    mistake: z.enum(PRESENTATION_MISTAKES).optional(),
  }),
})

const zCopy = z.object({
  queryId: z.string(),
  credentialId: z.string(),
  encoded: z.string(),
  /** Only a credential without a key has none, see `createSigner`. */
  keyId: zText.optional(),
  claims: z.array(z.looseObject({ path: z.array(z.union([z.string(), z.number(), z.null()])) })),
})

const zCall = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('enroll'),
    passkey: z.object({
      credentialID: zText,
      publicKey: zText,
      counter: z.int().min(0),
      deviceType: zText,
      backedUp: z.boolean(),
      transports: z.string().optional(),
    }),
  }),
  z.object({ method: z.literal('createKey') }),
  z.object({ method: z.literal('deleteKey'), keyId: zText }),
  z.object({ method: z.literal('signForIssuance'), keyId: zText, data: z.base64() }),
  zPresentation.extend({ method: z.literal('startConfirmation') }),
  zPresentation.extend({ method: z.literal('approve'), confirmation: z.unknown().optional() }),
  z.object({ method: z.literal('present'), approvalId: zText, copy: zCopy.extend({ keyId: zText }) }),
  z.object({ method: z.literal('respond'), approvalId: zText, copies: z.array(zCopy) }),
  z.object({ method: z.literal('startAddingPasskey'), name: zText, userName: zText }),
  z.object({
    method: z.literal('addPasskey'),
    name: zText,
    registration: z.looseObject({ id: zText }),
    confirmation: z.unknown().optional(),
  }),
  z.object({ method: z.literal('startRemovingPasskey'), credentialID: zText }),
  z.object({ method: z.literal('removePasskey'), credentialID: zText, confirmation: z.unknown().optional() }),
  z.object({ method: z.literal('startDeletion') }),
  z.object({ method: z.literal('approveDeletion'), confirmation: z.unknown().optional() }),
  z.object({ method: z.literal('delete'), approvalId: zText }),
  z.object({ method: z.literal('deleteUnused') }),
])
export type SignerCall = z.input<typeof zCall>

const digest = (text: string) => createHash('sha256').update(text).digest()

export interface SignerAppOptions extends Omit<LocalSignerOptions, 'vault'> {
  /** What the API has to send. It lets the API ask, but not sign a presentation that the user didn't confirm. */
  token: string
  keyEncryptionSecret: string
}

/**
 * The signer as a service of its own, for `remote-signer.ts`. Its database has the keys, the passkeys that confirm, and
 * the confirmations that were started, so that the API can't change any of them.
 */
export function createSignerApp({ token, keyEncryptionSecret, ...options }: SignerAppOptions) {
  const { db } = options
  const signers = createLocalSigners({ ...options, vault: createKeyVault(db, keyEncryptionSecret) })
  const checkDatabase = createDatabaseCheck(db)
  const presentations = createApprovals<ApprovedPresentation>()
  const deletions = createApprovals<true>()

  /** The API has other ids for them. */
  const passkeyId = async (userId: string, credentialID: string) => {
    const own = and(eq(passkey.userId, userId), eq(passkey.credentialID, credentialID))
    return (await db.select().from(passkey).where(own))[0]?.id ?? ''
  }

  /**
   * Notes that a wallet is used, once a day. The user is there for most of what the signer is asked for, or has the wallet
   * open, so this includes more than what they confirm. Throws when there is no such wallet.
   */
  async function use(userId: string) {
    const [found] = await db.select().from(user).where(eq(user.id, userId))
    if (!found) {
      const message = 'This wallet was deleted. If you can still open it, delete it once more in the settings'
      throw new WalletError('request_not_found', message)
    }
    const now = Date.now()
    if (found.updatedAt.getTime() > now - DAY_MS) return
    await db
      .update(user)
      .set({ updatedAt: new Date(now) })
      .where(eq(user.id, userId))
  }

  /** Decided by what the signer knows itself, as the API can ask for it without the user. */
  async function deleteUnused(userId: string) {
    const isUnused = lt(user.updatedAt, new Date(Date.now() - UNUSED_DAYS * DAY_MS))
    // In one step, as the user can come back at this moment
    await db.delete(user).where(and(eq(user.id, userId), isUnused))
    if (!(await isDeleted(db, userId))) {
      throw new WalletError('not_confirmed', `The wallet was used in the last ${UNUSED_DAYS} days`)
    }
    await deleteUserData(db, userId)
  }

  async function handle(userId: string, call: z.output<typeof zCall>): Promise<unknown> {
    const own = signers(userId)
    switch (call.method) {
      // These also work when there is nothing left, so that a deletion can be repeated
      case 'deleteKey':
        return own.signer.deleteKey(call.keyId)
      case 'startDeletion':
        return (await isDeleted(db, userId)) ? null : own.deletion.start()
      case 'approveDeletion':
        if (await isDeleted(db, userId)) return null
        await own.deletion.approve(call.confirmation)
        return deletions.add(userId, true)
      case 'delete':
        deletions.get(userId, call.approvalId)
        return deleteUserData(db, userId)
      case 'deleteUnused':
        return deleteUnused(userId)
      case 'enroll':
        return enroll(db, userId, call.passkey)
    }

    await use(userId)
    switch (call.method) {
      case 'createKey':
        return own.signer.createKey()
      case 'signForIssuance':
        return toBase64(await own.signer.signForIssuance(call.keyId, fromBase64(call.data)))
      case 'startConfirmation':
        return own.startConfirmation(call.request as never, call.selection)
      case 'approve': {
        const approved = await own.signer.approve(call.request as never, call.selection, call.confirmation)
        const id = presentations.add(userId, approved)
        // Tells the API that this signer knows the mistake. One from before ignores it, and signs everything right
        return approved.mistake ? { id, mistake: approved.mistake } : id
      }
      case 'present':
        return presentations.get(userId, call.approvalId).present(call.copy)
      case 'respond':
        return presentations.get(userId, call.approvalId).respond(call.copies)
      case 'startAddingPasskey':
        return own.passkeys.startAdding(call)
      case 'addPasskey':
        return own.passkeys.add(call.name, call.registration as unknown as RegistrationResponseJSON, call.confirmation)
      case 'startRemovingPasskey':
        return own.passkeys.startRemoving(await passkeyId(userId, call.credentialID))
      case 'removePasskey':
        return own.passkeys.remove(await passkeyId(userId, call.credentialID), call.confirmation)
    }
  }

  return new Hono()
    .onError((error, c) => {
      if (error instanceof WalletError) return c.json({ error: error.code, message: error.message }, 422)
      console.error(loggable(error))
      return c.json({ error: 'server_error' }, 500)
    })
    .get('/health', async (c) => {
      const healthy = await checkDatabase()
      return c.json({ status: healthy ? 'ok' : 'unavailable' }, healthy ? 200 : 503)
    })
    .post('/users/:userId', bodyLimit({ maxSize: MAX_BYTES }), async (c) => {
      const sent = c.req.header('authorization') ?? ''
      // As hashes, which have the same length
      if (!timingSafeEqual(digest(sent), digest(`Bearer ${token}`))) return c.json({ error: 'unauthorized' }, 401)
      const call = zCall.safeParse(await c.req.json().catch(() => undefined))
      if (!call.success) return c.json({ error: 'invalid_call', message: z.prettifyError(call.error) }, 400)
      return c.json({ result: (await handle(c.req.param('userId'), call.data)) ?? null })
    })
}

/** What users confirmed, until the API goes on with it. */
function createApprovals<T>() {
  const approvals = new Map<string, { userId: string; approved: T; expiresAt: number }>()
  return {
    add(userId: string, approved: T): string {
      const now = Date.now()
      for (const [id, { expiresAt }] of approvals) if (expiresAt < now) approvals.delete(id)
      const id = crypto.randomUUID()
      approvals.set(id, { userId, approved, expiresAt: now + APPROVAL_LIFETIME_MS })
      return id
    },
    get(userId: string, id: string): T {
      const approval = approvals.get(id)
      if (approval?.userId !== userId || approval.expiresAt < Date.now()) {
        throw new WalletError('not_confirmed', 'The confirmation expired. Try again')
      }
      return approval.approved
    },
  }
}

/**
 * The first passkey of a new wallet. There is nothing yet that could confirm it, so the signer has to believe the API. Any
 * other passkey is confirmed with one that is here.
 */
async function enroll(
  db: Database,
  userId: string,
  { transports = '', ...first }: Extract<z.output<typeof zCall>, { method: 'enroll' }>['passkey']
) {
  const [taken] = await db.select().from(passkey).where(eq(passkey.credentialID, first.credentialID))
  if (taken) throw new WalletError('invalid_request', 'This passkey is already used')
  const now = new Date()
  // Fails for a wallet that exists, also when two are enrolled at once. Keys can only be made for one that does
  const created = await db
    .insert(user)
    .values({ id: userId, name: 'Wallet', email: `${userId}@wallet.invalid`, createdAt: now, updatedAt: now })
    .onConflictDoNothing()
    .returning({ id: user.id })
  if (created.length === 0) throw new WalletError('invalid_request', 'This wallet already has a passkey')
  await db.insert(passkey).values({ ...first, transports, id: crypto.randomUUID(), userId, createdAt: now })
}
