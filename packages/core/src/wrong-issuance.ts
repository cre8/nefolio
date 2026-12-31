import { type CallbackContext, Oauth2ClientErrorResponseError } from '@openid4vc/oauth2'
import { Openid4vciRetrieveCredentialsError } from '@openid4vc/openid4vci'
import { base64url } from '@owf/identity-common'
import { type IssuanceMistake, isRefusal, type MistakeResult } from './mistakes.ts'
import type { WalletCrypto, WalletProvider } from './types.ts'
import { createThrowawayKeys } from './wrong-presentation.ts'

const DAY_MS = 24 * 60 * 60 * 1000

const PROOF_MISTAKES: IssuanceMistake[] = [
  'wrong_proof_nonce',
  'missing_proof_nonce',
  'expired_proof',
  'wrong_proof_key',
]

/**
 * Makes one mistake while the wallet receives credentials, to test an issuer. The user approves an offer without the
 * passkey, so the signer has no part in this: it signs as always, and what must be signed wrongly gets a throwaway key.
 *
 * What is wrong is only the proof, never what it is for. So when an issuer accepts it, the credentials and tokens are bound
 * to the right keys, and the wallet can use and renew them like any other.
 */
export class MistakeMaker {
  readonly type: IssuanceMistake
  private readonly crypto: WalletCrypto
  /** Whether the other side got something wrong. A failure before that says nothing about the mistake. */
  private made = false

  constructor(type: IssuanceMistake, crypto: WalletCrypto) {
    this.type = type
    this.crypto = crypto
  }

  /** Whether it is in the proof. Then one copy is requested, as an issuer can refuse a batch for another reason. */
  get isInProof(): boolean {
    return PROOF_MISTAKES.includes(this.type)
  }

  private make<T, W>(when: IssuanceMistake, right: T, wrong: () => W): T | W {
    if (this.type !== when) return right
    this.made = true
    return wrong()
  }

  /** The proofs still name the right key, but another one signs them. */
  callbacks(callbacks: CallbackContext): CallbackContext {
    return {
      ...callbacks,
      signJws: async (signer, input) => {
        const { typ } = input.protectedHeader ?? {}
        const isWrong =
          (this.type === 'wrong_dpop_proof' && typ === 'dpop+jwt') ||
          (this.type === 'wrong_proof_key' && typ === 'openid4vci-proof+jwt')
        if (!isWrong || signer.method !== 'jwk') return callbacks.signJws(signer, input)
        this.made = true
        const signature = await (await createThrowawayKeys()).sign('', input.signingInputBytes)
        return { signature: base64url.encode(signature), signerJwk: signer.publicJwk }
      },
    }
  }

  provider(provider: WalletProvider | undefined): WalletProvider | undefined {
    if (!provider) return undefined
    return {
      attestKeys: (options) => provider.attestKeys(options),
      attestWallet: (options) => {
        const state =
          this.make('expired_wallet_attestation', undefined, () => 'expired' as const) ??
          this.make('revoked_wallet_attestation', undefined, () => 'revoked' as const)
        return provider.attestWallet({ ...options, state })
      },
    }
  }

  async nonce(nonce: string | undefined): Promise<string | undefined> {
    if (this.type === 'missing_proof_nonce') return this.make(this.type, nonce, () => undefined)
    return this.make('wrong_proof_nonce', nonce, () => this.random(32))
  }

  /** A proof has no date of expiry. The issuer decides how old it can be, and none should accept one from a day ago. */
  get proofIssuedAt(): Date | undefined {
    return this.make('expired_proof', undefined, () => new Date(Date.now() - DAY_MS))
  }

  async codeVerifier(verifier: string | undefined): Promise<string | undefined> {
    return this.make('wrong_pkce_verifier', verifier, () => this.random(64))
  }

  private random = async (length: number) => base64url.encode(await this.crypto.generateRandom(length))

  /** What came of it, or `undefined` when it was not made. */
  result(error?: unknown): MistakeResult | undefined {
    if (!this.made) return undefined
    if (error === undefined) return { type: this.type, outcome: 'accepted' }
    return { type: this.type, outcome: this.isRefusedWith(error) ? 'refused' : 'unknown' }
  }

  private isRefusedWith(error: unknown): boolean {
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
      // The grant is wrong then, such as an offer that was used before, and not how the wallet proves itself
      if (cause instanceof Oauth2ClientErrorResponseError && cause.errorResponse.error === 'invalid_grant') {
        return this.type === 'wrong_pkce_verifier'
      }
      if (cause instanceof Openid4vciRetrieveCredentialsError) {
        // Anything else that can be wrong was for the authorization server, which gave access
        return this.isInProof && isRefusal(cause.response.response.status)
      }
      const { response } = cause as { response?: { status?: unknown } }
      if (typeof response?.status === 'number') return isRefusal(response.status)
    }
    return false
  }
}
