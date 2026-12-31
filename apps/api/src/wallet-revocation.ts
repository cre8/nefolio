import { revokeWallet } from './attestation-status.ts'
import { type ConfirmationOptions, type ConfirmedAction, createConfirmer } from './confirmation.ts'

/**
 * Lets a user revoke their wallet, after a confirmation with a passkey for exactly that. It is checked here, also when the
 * signer runs apart: this server is the wallet provider, so it could revoke its attestations anyway. The passkeys are in its
 * database too, as they are used to sign in.
 */
export function createRevocation(options: ConfirmationOptions) {
  const confirmer = createConfirmer(options)
  const action: ConfirmedAction = { type: 'revoke-wallet', id: '', details: [options.userId] }
  return {
    start: () => confirmer.start(action),
    /** Returns when the wallet was revoked, also when that was before. */
    async revoke(confirmation: unknown): Promise<number> {
      await confirmer.verify(action, confirmation)
      return revokeWallet(options.db, options.userId)
    },
  }
}
