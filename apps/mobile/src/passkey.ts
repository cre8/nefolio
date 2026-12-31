import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser'
import { Passkey } from 'react-native-passkey'

const MESSAGES: Record<string, string> = {
  UserCancelled: 'You cancelled it.',
  NoCredentials: 'There is no passkey for this wallet on this phone.',
  NoCreateOption: 'This phone has no place to keep a passkey. Sign in to a password manager, such as that of Google.',
  NotSupported: 'This phone does not support passkeys.',
}

async function run<T>(prompt: () => Promise<unknown>): Promise<T> {
  try {
    return (await prompt()) as T
  } catch (cause) {
    const { error = '', message } = (cause ?? {}) as { error?: string; message?: string }
    throw new Error(MESSAGES[error] ?? `The passkey could not be used: ${message ?? error}`, { cause })
  }
}

/** Android only does this when the server lists this app, see `apps/api/src/android.ts`. */
export const getPasskey = (options: PublicKeyCredentialRequestOptionsJSON) =>
  run<AuthenticationResponseJSON>(() => Passkey.get(options as Parameters<typeof Passkey.get>[0]))

/** Tells the password managers that a passkey no longer opens anything. Not all of them remove it, so this never fails. */
export async function forgetPasskey(rpId: string, credentialId: string): Promise<void> {
  try {
    await Passkey.signalUnknownCredential({ rpId, credentialId })
  } catch (error) {
    console.warn('The passkey could not be removed from the password manager', error)
  }
}

export const createPasskey = (options: PublicKeyCredentialCreationOptionsJSON) =>
  run<RegistrationResponseJSON>(() => Passkey.create(options as Parameters<typeof Passkey.create>[0]))
