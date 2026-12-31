/** For the settings, before the user decides. */
export const REVOCATION_HINT =
  'Lets issuers see that this wallet should no longer be used, so that they can revoke its credentials. You can also test with it how an issuer reacts.'

/** What to know before revoking a wallet. */
export const REVOCATION_EFFECTS = [
  "Issuers can see that this wallet is revoked, and may revoke your credentials. Nobody tells them, so it can take a while until they look. One that got no attestation of this wallet, or only one from before wallets could be revoked, can't see it.",
  "This wallet can't receive or renew anything any more.",
  'Your credentials stay visible, and you can still share them.',
  "You can't undo this. To go on, delete this wallet and create a new one.",
]

/** Also before revoking, on a server with `ALLOW_SIGN_UP=false`. */
export const NO_NEW_WALLET =
  "This server doesn't accept new wallets. After you revoke this one, you can't create another one here."

export const WALLET_REVOKED = 'This wallet is revoked'

/** For the overview, below `WALLET_REVOKED`. */
export const REVOKED_NOTICE =
  "It can't receive or renew credentials any more, and issuers may revoke those that it has. To go on, delete it in the settings and create a new one."

/** For the settings, below `WALLET_REVOKED`. */
export const REVOKED_HINT = "It can't receive or renew credentials any more. To go on, delete it and create a new one."

/** Once it is revoked, to see what the issuers do. */
export const AFTER_REVOCATION =
  'Issuers that check the attestations of this wallet can see it within some minutes. To find out whether one revoked a credential, open the credential and check its status in the technical details.'

/** In place of when the wallet asks again for a credential that isn't ready. */
export const DEFERRED_REVOKED = 'This wallet is revoked, so it does not ask for it any more.'

/** In place of how to add a first credential. */
export const EMPTY_REVOKED = "This wallet is revoked, so it can't receive any."

/** For the dialog that deletes a wallet, while it is not revoked. */
export const REVOKE_FIRST =
  'Deleting does not revoke the wallet, so issuers go on seeing it as valid. If they should be able to see that it is gone, revoke it first.'

/** `revokedAt` is from the settings. */
export const revokedSince = (revokedAt: number) =>
  `Revoked on ${new Date(revokedAt).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })}`

/** Whether the server refused something because the wallet is revoked, maybe on another device. Then load the settings again. */
export const isWalletRevoked = (error: unknown) => error instanceof Error && error.cause === 'wallet_revoked'
