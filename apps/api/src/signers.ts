import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import { checkMistakesAllowed, type PresentationRequest, type PresentationSelection, type Signer } from '@wallet/core'
import { createSigner } from '@wallet/core/signer'
import { webCrypto } from '@wallet/core/webcrypto'
import type { AndroidApp } from './android.ts'
import { createConfirmations, type createConfirmer } from './confirmation.ts'
import { createKeyStore, type KeyVault } from './key-vault.ts'
import { createPasskeys, type VerifiedPasskey } from './passkeys.ts'
import type { Database } from './schema.ts'
import { createDeletion } from './wallet-deletion.ts'

type Confirmations = ReturnType<typeof createConfirmations>
type Passkeys = ReturnType<typeof createPasskeys>

/** What signs for one user, and all that decides whether it does: the confirmations and the passkeys they are made with. */
export interface UserSigner {
  signer: Signer
  startConfirmation(request: PresentationRequest, selection: PresentationSelection): ReturnType<Confirmations['start']>
  passkeys: {
    startAdding(options: { name: string; userName: string }): ReturnType<Passkeys['startAdding']>
    add(name: string, registration: RegistrationResponseJSON, confirmation: unknown): Promise<VerifiedPasskey>
    startRemoving(id: string): ReturnType<Passkeys['startRemoving']>
    remove(id: string, confirmation: unknown): Promise<void>
  }
  /** Of the whole wallet, see `wallet-deletion.ts`. */
  deletion: {
    start(): ReturnType<ReturnType<typeof createConfirmer>['start']>
    /** Throws unless the user confirmed it. Returns what then deletes all that is not in the database of the wallet. */
    approve(confirmation: unknown): Promise<() => Promise<void>>
    /** The same without the user. A signer that runs apart refuses it for a wallet that was used lately. */
    deleteUnused(): Promise<void>
  }
}

export type Signers = (userId: string) => UserSigner

export interface LocalSignerOptions {
  db: Database
  vault: KeyVault
  webUrl: string
  android?: AndroidApp
  /** Do something wrong in a presentation when the user chose and confirmed that, to test a verifier. */
  allowMistakes?: boolean
}

/** Signs in this process, with the keys and passkeys in `db`. */
export function createLocalSigners({ db, vault, webUrl, android, allowMistakes }: LocalSignerOptions) {
  return (userId: string): UserSigner => {
    const own = { db, webUrl, android, userId }
    const confirmations = createConfirmations(own)
    return {
      signer: createSigner({
        keys: createKeyStore(vault, userId),
        crypto: webCrypto,
        verifyConfirmation: confirmations.verify,
        allowMistakes,
      }),
      async startConfirmation(request, selection) {
        // Before the user is asked for something that is then refused
        checkMistakesAllowed(selection.mistake, allowMistakes)
        return confirmations.start(request, selection)
      },
      passkeys: createPasskeys(own),
      deletion: createDeletion(own),
    }
  }
}
