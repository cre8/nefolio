import { passkey } from '@better-auth/passkey'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, isAPIError } from 'better-auth/api'
import type { AndroidApp } from './android.ts'
import { toBase64 } from './base64.ts'
import { CLIENT_ADDRESS_HEADER, networkOf } from './client-address.ts'
import { loggable } from './loggable.ts'
import type { RateLimiter } from './rate-limits.ts'
import type { EnrolledPasskey } from './remote-signer.ts'
import type { Database } from './schema.ts'
import * as schema from './schema.ts'

/** Sign-up and sign-in with a passkey, and nothing else. */
export function createAuth(options: {
  db: Database
  secret: string
  webUrl: string
  android?: AndroidApp
  /** Tells a signer that runs apart about the first passkey of a new wallet. The wallet is only created if it accepts it. */
  enroll?: (userId: string, passkey: EnrolledPasskey) => Promise<void>
  /** Whether only the wallets that exist can be used. They can still add passkeys, see `passkeys.ts`. */
  forbidSignUp?: boolean
  /** How many wallets can be created from a network. */
  limitNewWallets?: RateLimiter
  /** Gets the errors that nobody expected. */
  reportError?: (error: unknown) => void
}) {
  const { db, secret, webUrl, android, enroll, forbidSignUp, limitNewWallets, reportError } = options
  const checkSignUpAllowed = () => {
    if (forbidSignUp) throw new APIError('FORBIDDEN', { message: 'New wallets can not be created on this server' })
  }

  return betterAuth({
    secret,
    // The browser reaches the API through the origin of the web app, so passkeys and cookies are bound to that
    baseURL: webUrl,
    basePath: '/api/auth',
    trustedOrigins: [webUrl],
    database: drizzleAdapter(db, { provider: 'sqlite', schema }),
    telemetry: { enabled: false },
    // Its own limits are for each address. By default it takes that from a header that the client can set
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] } },
    // It logs some errors by itself, such as when a session can't be read
    logger: {
      log: (level, message, ...details) => console[level](`Better Auth: ${message}`, ...details.map(loggable)),
    },
    onAPIError: {
      // Better Auth answers these itself, so they don't get to `onError` in `app.ts`
      onError: (error) => {
        if (isAPIError(error) && error.statusCode < 500) return
        console.error(loggable(error))
        reportError?.(error)
      },
    },
    // They only ask for a session, and someone with a stolen one could lock the user out for good, or give a passkey the
    // name of another. `passkeys.ts` asks for a confirmation
    disabledPaths: ['/passkey/delete-passkey', '/passkey/update-passkey'],
    plugins: [
      passkey({
        rpID: new URL(webUrl).hostname,
        rpName: 'Nefolio',
        origin: android ? [webUrl, android.origin] : webUrl,
        // A wallet with a passkey that can't verify the user could never share anything, see `confirmation.ts`
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        registration: {
          requireSession: false,
          resolveUser: async ({ ctx, context }) => {
            checkSignUpAllowed()
            // Each wallet needs new options, so this limits them before a passkey is made that would then be of no use
            const network = networkOf(ctx.headers?.get(CLIENT_ADDRESS_HEADER) ?? '')
            const retryAfter = limitNewWallets?.(network)
            if (retryAfter !== undefined) {
              throw new APIError('TOO_MANY_REQUESTS', undefined, { 'X-Retry-After': String(retryAfter) })
            }
            const name = context?.trim().slice(0, 64) || 'Wallet user'
            return { id: crypto.randomUUID(), name, displayName: name }
          },
          // Only now, so that a cancelled registration leaves no user behind
          afterVerification: async ({ ctx, user, verification: { registrationInfo }, clientData }) => {
            // Again, as the options can be from before it was turned off
            checkSignUpAllowed()
            // Only `passkeys.ts` adds one to a wallet that exists, as that has to be confirmed
            if (await ctx.context.internalAdapter.findUserById(user.id)) {
              throw new APIError('FORBIDDEN', { message: 'Sign out to create another wallet' })
            }
            const created = await ctx.context.internalAdapter.createUser(
              {
                name: user.name,
                // Better Auth needs a unique email. This wallet has none, and `.invalid` can never receive one
                email: `${user.id}@wallet.invalid`,
                emailVerified: false,
              },
              { method: 'passkey' }
            )
            if (enroll && registrationInfo) {
              const { credential, credentialDeviceType: deviceType, credentialBackedUp: backedUp } = registrationInfo
              await enroll(created.id, {
                credentialID: credential.id,
                publicKey: toBase64(credential.publicKey),
                counter: credential.counter,
                deviceType,
                backedUp,
                transports: clientData.response.transports?.join(','),
              }).catch(async (error) => {
                await ctx.context.internalAdapter.deleteUser(created.id)
                throw error
              })
            }
            return { userId: created.id }
          },
        },
      }),
    ],
  })
}

export type Auth = ReturnType<typeof createAuth>
