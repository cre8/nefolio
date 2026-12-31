/** What to know before deleting a wallet. */
export const DELETION_EFFECTS = [
  'Your credentials with their keys, the activity, the settings and all passkeys of this wallet are deleted on the server. Nobody can bring them back.',
  'All devices are signed out, also the Android app and the browser extension.',
  'Issuers and verifiers keep what they know about you. They are not told, except for an issuer that is just renewing a credential.',
]

/** For the start page, as it looks the same after signing out. */
export const WALLET_DELETED = 'Your wallet was deleted'

/** For the start page of a server with `ALLOW_SIGN_UP=false`. */
export const SIGN_UP_CLOSED = "This server doesn't accept new wallets. You can only open one that exists."

/** The server can't delete it, and it would be offered again the next time. */
export const passkeyHint = (host: string) =>
  `The passkey itself is kept by your device or password manager. Some remove it now, but not all do. Look there for ${host}, and delete it. It no longer opens anything.`

/** Without a session nobody can tell whether the wallet is gone, so don't let the user believe that it is. */
export const SIGNED_OUT =
  'This device is signed out, so nothing was deleted now. If the wallet was not deleted before, sign in and delete it again.'

/** Whether the wallet is gone, or this device was signed out. */
export const isSignedOut = (error: unknown) => error instanceof Error && error.cause === 'unauthorized'
