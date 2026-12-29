import type { Jwk } from '@owf/jose'
import type { ClaimQuery } from './disclosure.ts'
import type { CredentialFormatId } from './types.ts'

export interface IssuedCredential {
  /** The `vct` or doctype. */
  type: string
  claims: Record<string, unknown>
  /** The identifier of the issuer in the credential, if it has one. */
  issuer?: string
  /** The key the credential is bound to. */
  holderJwk?: Jwk
  /** The certificate chain the credential is signed with. */
  x5c?: string[]
}

/** What a presentation is bound to, so that it can't be used for another request. */
export interface PresentationBinding {
  keyId: string
  clientId: string
  nonce: string
  responseUri?: string
  /** The key the response is encrypted to, or `undefined` when it is not encrypted. */
  encryptionJwk?: Jwk
}

/** What a wallet does with credentials of one format. */
export interface CredentialFormat {
  /** Verifies a received credential, except for whether its `holderJwk` is a key of the wallet. */
  verifyIssued(encoded: string): Promise<IssuedCredential>
  /** Discloses the queried claims. Without a `binding` the result is only good to read the claims of. */
  present(encoded: string, queries: ClaimQuery[], binding?: PresentationBinding): Promise<string>
  /** The claims in a presentation. */
  claims(presentation: string): Promise<Record<string, unknown>>
}

export type CredentialFormats = Record<CredentialFormatId, CredentialFormat>
