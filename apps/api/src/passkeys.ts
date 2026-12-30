import { getAuthenticatorName } from '@better-auth/passkey'
import {
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { WalletError } from '@wallet/core'
import { and, asc, eq, exists } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { toBase64 } from './base64.ts'
import {
  type ConfirmationOptions,
  type ConfirmedAction,
  createConfirmer,
  LIFETIME_MS,
  notConfirmed,
  parseTransports,
} from './confirmation.ts'
import { type Database, passkey } from './schema.ts'

/** What is known of a new passkey once its registration was verified. */
export type VerifiedPasskey = Pick<
  typeof passkey.$inferSelect,
  'credentialID' | 'publicKey' | 'counter' | 'deviceType' | 'backedUp' | 'transports' | 'aaguid'
>

const passkeysOf = (db: Database, userId: string) =>
  db.select().from(passkey).where(eq(passkey.userId, userId)).orderBy(asc(passkey.createdAt))

export async function listPasskeys(db: Database, userId: string) {
  return (await passkeysOf(db, userId)).map(({ id, name, aaguid, createdAt }) => ({
    id,
    name: name ?? undefined,
    /** Where it is kept, for those that tell. */
    provider: getAuthenticatorName(aaguid),
    createdAt: createdAt?.getTime(),
  }))
}

/**
 * The passkeys of a wallet. To add or to remove one, the user confirms exactly that with a passkey the wallet already has.
 * Otherwise someone with a stolen session could add their own and then confirm presentations, or lock the user out.
 */
export function createPasskeys(options: ConfirmationOptions) {
  const { db, webUrl, android, userId } = options
  const confirmer = createConfirmer(options)
  const rpID = new URL(webUrl).hostname

  const own = () => passkeysOf(db, userId)
  /** One at a time. Which registration it is, is in the nonce. */
  const adding = (name: string): ConfirmedAction => ({ type: 'add-passkey', id: '', details: [userId, name] })
  const removing = (id: string): ConfirmedAction => ({ type: 'remove-passkey', id, details: [userId] })

  return {
    /** The options for two prompts: to confirm it with a passkey of the wallet, and then to create the new one. */
    async startAdding({ name, userName }: { name: string; userName: string }) {
      const registration = await generateRegistrationOptions({
        rpID,
        rpName: 'Nefolio',
        // Where the user picks a passkey, it is the wallet they look for
        userName,
        userDisplayName: userName,
        attestationType: 'none',
        excludeCredentials: (await own()).map(({ credentialID, transports }) => ({
          id: credentialID,
          transports: parseTransports(transports),
        })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        timeout: LIFETIME_MS,
      })
      // The confirmation signs the challenge of the registration, so it is only valid for the passkey that answers it
      return { confirmation: await confirmer.start(adding(name), { nonce: registration.challenge }), registration }
    },

    async add(name: string, response: RegistrationResponseJSON, confirmation: unknown): Promise<VerifiedPasskey> {
      const { nonce } = await confirmer.verify(adding(name), confirmation)
      const { registrationInfo } = await verifyRegistrationResponse({
        response,
        expectedChallenge: nonce,
        expectedOrigin: android ? [webUrl, android.origin] : webUrl,
        expectedRPID: rpID,
        requireUserVerification: true,
      }).catch((cause) => {
        throw notValid(cause)
      })
      if (!registrationInfo) throw notValid()

      const { credential, credentialDeviceType, credentialBackedUp, aaguid } = registrationInfo
      // Signing in looks up a passkey by this id alone
      const [taken] = await db.select().from(passkey).where(eq(passkey.credentialID, credential.id))
      if (taken) throw new WalletError('invalid_request', 'This passkey is already used')
      const verified = {
        credentialID: credential.id,
        publicKey: toBase64(credential.publicKey),
        counter: credential.counter,
        deviceType: credentialDeviceType,
        backedUp: credentialBackedUp,
        transports: response.response.transports?.join(',') ?? '',
        aaguid,
      }
      await db.insert(passkey).values({ ...verified, id: crypto.randomUUID(), name, userId, createdAt: new Date() })
      return verified
    },

    /** It has to be confirmed with another passkey, as that shows that the user can still get in without this one. */
    async startRemoving(id: string) {
      const passkeys = await own()
      if (!passkeys.some((key) => key.id === id)) throw notFound()
      if (passkeys.length < 2) throw isLast()
      return confirmer.start(removing(id), { exceptKey: id })
    },

    async remove(id: string, confirmation: unknown) {
      const { keyId } = await confirmer.verify(removing(id), confirmation)
      if (keyId === id) throw notConfirmed()
      // In one step, as two passkeys could be removed at once, each confirmed with the other
      const other = alias(passkey, 'other')
      const remaining = db
        .select({ id: other.id })
        .from(other)
        .where(and(eq(other.userId, userId), eq(other.id, keyId)))
      const removed = await db
        .delete(passkey)
        .where(and(eq(passkey.userId, userId), eq(passkey.id, id), exists(remaining)))
        .returning({ id: passkey.id })
      if (removed.length === 0) throw notFound()
    },
  }
}

const notValid = (cause?: unknown) =>
  new WalletError('invalid_request', 'The new passkey is not valid. Try again', { cause })
const notFound = () => new WalletError('request_not_found', 'The passkey does not exist any more')
const isLast = () => new WalletError('unsupported', 'This is the only passkey of the wallet, so it has to stay')
