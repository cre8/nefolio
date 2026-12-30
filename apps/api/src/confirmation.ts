import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server'
import { type PendingRequest, type PresentationSelection, WalletError } from '@wallet/core'
import { and, eq, like, lt } from 'drizzle-orm'
import type { AndroidApp } from './android.ts'
import { type Database, passkey, pendingRequest, verification } from './schema.ts'

const LIFETIME_MS = 5 * 60 * 1000
const PREFIX = 'presentation:'

/**
 * Lets a user confirm a presentation with their passkey. The challenge that the passkey signs is a hash of the request,
 * with its verifier and claims, and of what the user selected. So a confirmation can't be used for anything else.
 */
export function createConfirmations(options: { db: Database; webUrl: string; android?: AndroidApp; userId: string }) {
  const { db, webUrl, android, userId } = options
  const rpID = new URL(webUrl).hostname
  const identifierOf = (requestId: string) => `${PREFIX}${userId}:${requestId}`

  return {
    /** The options for the passkey prompt. Only the last ones of a request are valid, once and for five minutes. */
    async start(requestId: string, selection: PresentationSelection) {
      const [row] = await db
        .select()
        .from(pendingRequest)
        .where(and(eq(pendingRequest.userId, userId), eq(pendingRequest.id, requestId)))
      if (row?.data.type !== 'presentation') {
        throw new WalletError('request_not_found', 'The request expired or was already handled')
      }

      const identifier = identifierOf(requestId)
      const now = new Date()
      const nonce = crypto.randomUUID()
      await db.delete(verification).where(eq(verification.identifier, identifier))
      await db
        .delete(verification)
        .where(and(like(verification.identifier, `${PREFIX}%`), lt(verification.expiresAt, now)))
      await db.insert(verification).values({
        id: crypto.randomUUID(),
        identifier,
        value: nonce,
        expiresAt: new Date(now.getTime() + LIFETIME_MS),
        createdAt: now,
        updatedAt: now,
      })

      const passkeys = await db.select().from(passkey).where(eq(passkey.userId, userId))
      return generateAuthenticationOptions({
        rpID,
        challenge: await createChallenge(nonce, row.data, selection),
        allowCredentials: passkeys.map(({ credentialID, transports }) => ({
          id: credentialID,
          transports: parseTransports(transports),
        })),
        userVerification: 'required',
        timeout: LIFETIME_MS,
      })
    },

    /** Throws unless the user confirmed exactly this. */
    async verify(request: PendingRequest, selection: PresentationSelection, response: unknown): Promise<void> {
      if (!response) throw new WalletError('not_confirmed', 'Confirm with your passkey to share your data')
      const confirmation = response as AuthenticationResponseJSON

      // Deleted before it is checked, so that it can only be used once
      const [started] = await db
        .delete(verification)
        .where(eq(verification.identifier, identifierOf(request.id)))
        .returning()
      const [key] = await db
        .select()
        .from(passkey)
        .where(and(eq(passkey.userId, userId), eq(passkey.credentialID, confirmation.id)))
      if (!started || started.expiresAt.getTime() < Date.now() || !key) throw notConfirmed()

      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response: confirmation,
        expectedChallenge: toBase64Url(await createChallenge(started.value, request, selection)),
        expectedOrigin: android ? [webUrl, android.origin] : webUrl,
        expectedRPID: rpID,
        credential: {
          id: key.credentialID,
          publicKey: Uint8Array.from(atob(key.publicKey), (char) => char.charCodeAt(0)),
          counter: key.counter,
          transports: parseTransports(key.transports),
        },
        requireUserVerification: true,
      }).catch((error) => {
        throw notConfirmed(error)
      })
      if (!verified) throw notConfirmed()
      await db.update(passkey).set({ counter: authenticationInfo.newCounter }).where(eq(passkey.id, key.id))
    },
  }
}

const notConfirmed = (cause?: unknown) =>
  new WalletError('not_confirmed', 'The confirmation with your passkey is not valid for this. Try again', { cause })

async function createChallenge(nonce: string, request: PendingRequest, { selection, choices }: PresentationSelection) {
  const selected = Object.entries(selection ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
  const data = new TextEncoder().encode(JSON.stringify([nonce, request, selected, choices ?? []]))
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

const toBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

type Transports = NonNullable<
  NonNullable<Parameters<typeof generateAuthenticationOptions>[0]['allowCredentials']>[number]['transports']
>
/** Better Auth keeps them as a list with commas. */
const parseTransports = (transports: string | null) => (transports ? (transports.split(',') as Transports) : undefined)
