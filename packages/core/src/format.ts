import type { Jwk } from '@owf/jose'
import type { ClaimQuery } from './disclosure.ts'
import type { CredentialFormatId } from './types.ts'
import type { StatusReference } from './validity.ts'

export interface IssuedCredential {
  /** The `vct` or doctype. */
  type: string
  claims: Record<string, unknown>
  /** Whether the credential says that it is bound to a key, which can be one that the wallet can't read. */
  bound: boolean
  /** The key the credential is bound to. */
  holderJwk?: Jwk
  /** The certificate chain the credential is signed with. */
  x5c?: string[]
}

/** What a credential says about itself. */
export interface CredentialInfo {
  /** The certificate chain the credential is signed with. */
  x5c?: string[]
  validUntil?: Date
  status?: StatusReference
}

/** What a presentation is bound to, so that it can't be used for another request. */
export type PresentationBinding = OpenId4VpBinding | IsoMdocBinding

export interface OpenId4VpBinding {
  type: 'openid4vp'
  keyId: string
  clientId: string
  nonce: string
  responseUri?: string
  /** The website, for a request over the Digital Credentials API. */
  origin?: string
  /** The key the response is encrypted to, or `undefined` when it is not encrypted. */
  encryptionJwk?: Jwk
  /** More to sign with the key of an SD-JWT VC, to confirm a transaction. */
  claims?: Record<string, unknown>
}

/** For the protocol `org-iso-mdoc`, which is only for mdocs. */
export interface IsoMdocBinding {
  type: 'org-iso-mdoc'
  keyId: string
  /** The website. */
  origin: string
  /** As the website sent it, with the key that the response is encrypted to and a nonce. */
  encryptionInfo: string
}

/** What a wallet does with credentials of one format. */
export interface CredentialFormat {
  /** Verifies a received credential, except for whether its `holderJwk` is a key of the wallet. */
  verifyIssued(encoded: string): Promise<IssuedCredential>
  /** Reads a stored credential, which was verified when it was received. */
  inspect(encoded: string): CredentialInfo
  /**
   * Discloses the queried claims. Without a `binding` the result has no proof of the key. That is all there is for a
   * credential without a key. For any other it is only good to read the claims of.
   */
  present(encoded: string, queries: ClaimQuery[], binding?: PresentationBinding): Promise<string>
  /** The claims in a presentation. */
  claims(presentation: string): Promise<Record<string, unknown>>
}

export type CredentialFormats = Record<CredentialFormatId, CredentialFormat>
