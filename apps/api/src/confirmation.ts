import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server'
import { type PresentationRequest, type PresentationSelection, WalletError } from '@wallet/core'
import { and, eq, like, lt, or } from 'drizzle-orm'
import type { AndroidApp } from './android.ts'
import { fromBase64, toBase64Url } from './base64.ts'
import { type Database, passkey, verification } from './schema.ts'

export const LIFETIME_MS = 5 * 60 * 1000
const ACTIONS = ['presentation', 'add-passkey', 'remove-passkey', 'delete-wallet', 'revoke-wallet'] as const

/** What the user confirms: `details` is all that must not change until it is done. */
export interface ConfirmedAction {
  type: (typeof ACTIONS)[number]
  /** Tells apart what can wait for a confirmation at the same time. */
  id: string
  details: unknown[]
}

export interface ConfirmationOptions {
  db: Database
  webUrl: string
  android?: AndroidApp
  userId: string
}

/**
 * Lets a user confirm an action with any passkey of their wallet. The challenge that the passkey signs is a hash of the
 * action with its details. So a confirmation can't be used for anything else.
 */
export function createConfirmer({ db, webUrl, android, userId }: ConfirmationOptions) {
  const rpID = new URL(webUrl).hostname
  const identifierOf = ({ type, id }: ConfirmedAction) => `${type}:${userId}:${id}`

  return {
    /** The options for the passkey prompt. Only the last ones of an action are valid, once and for five minutes. */
    async start(
      action: ConfirmedAction,
      { nonce = crypto.randomUUID(), exceptKey }: { nonce?: string; exceptKey?: string } = {}
    ) {
      const identifier = identifierOf(action)
      const now = new Date()
      await db.delete(verification).where(eq(verification.identifier, identifier))
      const ofAnyAction = or(...ACTIONS.map((type) => like(verification.identifier, `${type}:%`)))
      await db.delete(verification).where(and(ofAnyAction, lt(verification.expiresAt, now)))
      await db.insert(verification).values({
        id: crypto.randomUUID(),
        identifier,
        value: nonce,
        expiresAt: new Date(now.getTime() + LIFETIME_MS),
        createdAt: now,
        updatedAt: now,
      })

      const passkeys = await db.select().from(passkey).where(eq(passkey.userId, userId))
      if (passkeys.length === 0) {
        // Another client deleted the wallet, and what was just added would stay
        await db.delete(verification).where(eq(verification.identifier, identifier))
        throw new WalletError('request_not_found', 'This wallet was deleted')
      }
      return generateAuthenticationOptions({
        rpID,
        challenge: await createChallenge(nonce, action),
        allowCredentials: passkeys
          .filter(({ id }) => id !== exceptKey)
          .map(({ credentialID, transports }) => ({ id: credentialID, transports: parseTransports(transports) })),
        userVerification: 'required',
        timeout: LIFETIME_MS,
      })
    },

    /** Throws unless the user confirmed exactly this. Returns the nonce it was started with, and the passkey. */
    async verify(action: ConfirmedAction, response: unknown): Promise<{ nonce: string; keyId: string }> {
      const confirmation = response as AuthenticationResponseJSON

      // Deleted before it is checked, so that it can only be used once
      const [started] = await db
        .delete(verification)
        .where(eq(verification.identifier, identifierOf(action)))
        .returning()
      const [key] = await db
        .select()
        .from(passkey)
        .where(and(eq(passkey.userId, userId), eq(passkey.credentialID, confirmation.id)))
      if (!started || started.expiresAt.getTime() < Date.now() || !key) throw notConfirmed()

      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response: confirmation,
        expectedChallenge: toBase64Url(await createChallenge(started.value, action)),
        expectedOrigin: android ? [webUrl, android.origin] : webUrl,
        expectedRPID: rpID,
        credential: {
          id: key.credentialID,
          publicKey: fromBase64(key.publicKey),
          counter: key.counter,
          transports: parseTransports(key.transports),
        },
        requireUserVerification: true,
      }).catch((error) => {
        throw notConfirmed(error)
      })
      if (!verified) throw notConfirmed()
      await db.update(passkey).set({ counter: authenticationInfo.newCounter }).where(eq(passkey.id, key.id))
      return { nonce: started.value, keyId: key.id }
    },
  }
}

/** Lets a user confirm a presentation: the request, with its verifier and claims, and what the user selected. */
export function createConfirmations(options: ConfirmationOptions) {
  const confirmer = createConfirmer(options)

  return {
    start: (request: PresentationRequest, selection: PresentationSelection) =>
      confirmer.start(presentationOf(request, selection)),

    async verify(request: PresentationRequest, selection: PresentationSelection, response: unknown): Promise<void> {
      if (!response) throw new WalletError('not_confirmed', 'Confirm with your passkey to share your data')
      await confirmer.verify(presentationOf(request, selection), response)
    },
  }
}

/**
 * The selection is hashed as the client sent it, as JSON. There one id, a list with it and a longer list all differ, so a
 * confirmation is only for exactly these credentials.
 */
function presentationOf(
  request: PresentationRequest,
  { selection, choices, mistake }: PresentationSelection
): ConfirmedAction {
  const selected = Object.entries(selection ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
  // Only when there is one, so that a confirmation without a mistake is what it always was
  const details = [request, selected, choices ?? [], ...(mistake ? [mistake] : [])]
  return { type: 'presentation', id: request.id, details }
}

export const notConfirmed = (cause?: unknown) =>
  new WalletError('not_confirmed', 'The confirmation with your passkey is not valid for this. Try again', { cause })

async function createChallenge(nonce: string, { type, id, details }: ConfirmedAction) {
  const data = new TextEncoder().encode(JSON.stringify([nonce, type, id, ...details]))
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

type Transports = NonNullable<
  NonNullable<Parameters<typeof generateAuthenticationOptions>[0]['allowCredentials']>[number]['transports']
>
/** Better Auth keeps them as a list with commas. */
export const parseTransports = (transports: string | null) =>
  transports ? (transports.split(',') as Transports) : undefined
