import type { CallbackContext } from '@openid4vc/oauth2'
import type { CredentialOfferObject, IssuerMetadataResult } from '@openid4vc/openid4vci'
import type { Openid4vpAuthorizationRequest, Openid4vpAuthorizationRequestDcApi } from '@openid4vc/openid4vp'
import type { Jwk } from '@owf/jose'
import type { ClaimQuery } from './disclosure.ts'
import type { IssuanceMistake, MistakeResult, PresentationMistake } from './mistakes.ts'
import type { PresentationSelection } from './presentation.ts'
import type { Transaction } from './transaction.ts'

export type { Transaction }

/** A holder key. The private part never leaves the key store. */
export interface KeyRef {
  keyId: string
  publicJwk: Jwk
}

/**
 * Holds the P-256 holder keys, and signs whatever it is asked to. Only a {@link Signer} should use it. Replace it to keep
 * keys in a KMS, an HSM or the secure hardware of a phone.
 */
export interface KeyStore {
  create(): Promise<KeyRef>
  /** An ES256 signature over `data`, as the concatenated `r` and `s`. */
  sign(keyId: string, data: Uint8Array): Promise<Uint8Array>
  delete(keyId: string): Promise<void>
}

/**
 * All that the wallet can do with its keys. It is told what a signature is for and gets the confirmation of the user, so
 * that it can refuse on its own, also when it runs apart from the wallet. See `createSigner`.
 */
export interface Signer {
  createKey(): Promise<KeyRef>
  deleteKey(keyId: string): Promise<void>
  /** Signs a JWT that is needed to receive or renew a credential, which can be without the user. Refuses any other. */
  signForIssuance(keyId: string, signingInput: Uint8Array): Promise<Uint8Array>
  /** Throws unless the user confirmed this request with this selection. */
  approve(
    request: PresentationRequest,
    selection: PresentationSelection,
    confirmation: unknown
  ): Promise<ApprovedPresentation>
}

/** Signs only with the claims that the user was shown, and each credential that they selected only once. */
export interface ApprovedPresentation {
  /** The mistake that it makes. A signer that doesn't know mistakes makes none, and must not be believed to have made one. */
  mistake?: PresentationMistake
  /** For a response that is not encrypted. Refuses any other request. */
  present(copy: CopyToPresent & { keyId: string }): Promise<string>
  /**
   * The whole response, encrypted to the verifier. It needs a copy of every credential that the user selected, also of
   * those without a key. Refuses a request for a response that is not encrypted.
   */
  respond(copies: CopyToPresent[]): Promise<EncryptedResponse>
}

/** A copy of a selected credential, and what to disclose of it. */
export interface CopyToPresent {
  queryId: string
  credentialId: string
  encoded: string
  keyId?: string
  claims: ClaimQuery[]
}

export interface EncryptedResponse {
  /** For the verifier: a JWE, or an `EncryptedResponse` for the protocol `org-iso-mdoc`. */
  response: string
  /**
   * What is in it, for the protocol log, but without the signatures: the JSON of the JWE, or a `DeviceResponse` in
   * base64url.
   */
  content: string
}

export interface WalletCrypto extends Pick<CallbackContext, 'hash' | 'generateRandom' | 'encryptJwe'> {
  verify(options: { alg: string; publicJwk: Jwk; data: Uint8Array; signature: Uint8Array }): Promise<boolean>
  /** A key for responses that are encrypted with ECDH-ES. It is never stored. */
  createDecryptionKey(): Promise<{ publicJwk: Jwk; decrypt(jwe: string): Promise<string> }>
  /** Encrypts with HPKE (RFC 9180) in the base mode: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM. */
  sealHpke(options: {
    recipientJwk: Jwk
    info: Uint8Array
    plaintext: Uint8Array
  }): Promise<{ enc: Uint8Array; ciphertext: Uint8Array }>
}

/**
 * Vouches for this wallet to issuers. A real wallet provider first checks that the app and its key storage are genuine.
 *
 * @see https://github.com/eu-digital-identity-wallet/eudi-doc-standards-and-technical-specifications (TS3)
 */
export interface WalletProvider {
  /** A wallet attestation for the authorization server of an issuer, bound to a key only used with that issuer. */
  attestWallet(options: {
    clientId: string
    publicJwk: Jwk
    /** For someone who tests whether an issuer refuses an attestation like that. */
    state?: 'expired' | 'revoked'
  }): Promise<string>
  /** A key attestation for the keys of one batch of credentials. The levels are those the issuer accepts. */
  attestKeys(options: {
    publicJwks: Jwk[]
    nonce?: string
    keyStorage?: string[]
    userAuthentication?: string[]
  }): Promise<string>
}

export interface TrustResult {
  trusted: boolean
  reason: string
  /** The name in the certificate, when it is trusted. */
  name?: string
}

/**
 * What a certificate is used for, which decides who can issue it: to provide a PID or another attestation, to identify a
 * relying party (an issuer or a verifier) with an access certificate, or to sign registration certificates.
 */
export type TrustRole = 'pid' | 'attestation' | 'access' | 'registration'

/** Decides whether a party is trusted. The result is shown to the user, and does not block a flow. */
export interface TrustPolicy {
  /**
   * For one request of a verifier, which can ask for credentials of the issuers on trust lists. `urls` are all that it names.
   * Loads the first few of them, and returns whether the list at a URL has an issuer. The others count as lists without it.
   * Nothing is loaded after that, as the verifier could tell from it which credentials the wallet has.
   */
  createListCheck?(urls: string[]): Promise<(options: { url: string; x5c: string[] }) => Promise<boolean>>
  /** `x5c` is the chain the party signed with. That it did is already verified. */
  evaluate(party: { role: TrustRole; x5c?: string[] }): Promise<TrustResult>
}

/** What a party told its registrar to use the wallet for, from its registration certificate. */
export interface RegistrationView {
  valid: boolean
  /** Why it is not valid. */
  reason?: string
  name?: string
  purpose?: string
  privacyPolicy?: string
  /** What the party asks for or offers without having registered it. */
  issues: string[]
}

/** `unknown` when the issuer publishes a status, but it can't be read right now. */
export type CredentialStatus = 'valid' | 'revoked' | 'suspended' | 'unknown'

/** How the issuer wants a credential to look, in one language. */
export interface CredentialDisplay {
  locale?: string
  name: string
  description?: string
  /** URLs, which the client loads with `Wallet.fetchImage` so that the issuer doesn't see when a user opens the wallet. */
  logo?: string
  backgroundImage?: string
  backgroundColor?: string
  textColor?: string
  /** The hashes that the images must have, by their URL. */
  integrity?: Record<string, string>
}

export interface LocalizedText {
  locale?: string
  name: string
}

/** A claim, and what the issuer calls it. `null` in the path stands for every entry of an array. */
export interface ClaimLabel {
  path: (string | number | null)[]
  names: LocalizedText[]
}

/** A type of transaction that a credential can confirm, as its issuer says in the type metadata (TS12). */
export interface TransactionType {
  type: string
  /** What the issuer wants to have above it, and a hint about security. Both can say anything. */
  title: LocalizedText[]
  hint: LocalizedText[]
  /** The paths start with `payload`. */
  claimLabels: ClaimLabel[]
}

export type CredentialFormatId = 'dc+sd-jwt' | 'mso_mdoc'

/**
 * One issued copy of a credential. Each copy is bound to its own key, so that presentations can't be linked by it. Only
 * an SD-JWT VC can come without a key. There is one copy of it then, which is used again and again.
 */
export interface CredentialCopy {
  /** As issued: a compact SD-JWT VC, or a base64url encoded `IssuerSigned`. */
  encoded: string
  /** Not set when the credential is not bound to a key. */
  keyId?: string
  uses: number
}

export interface StoredCredential {
  id: string
  name: string
  format: CredentialFormatId
  /** The `vct` of an SD-JWT VC, or the doctype of an mdoc. */
  type: string
  credentialIssuer: string
  /** Not set for credentials from before the wallet kept it. */
  issuerName?: string
  trust: TrustResult
  /** JSON values. Those of an mdoc are grouped by namespace. */
  claims: Record<string, unknown>
  copies: CredentialCopy[]
  createdAt: number
  /** Not set for credentials from before the wallet kept it. */
  display?: CredentialDisplay[]
  claimLabels?: ClaimLabel[]
  /** Not set without type metadata. Then it isn't known what the credential can confirm. */
  transactionTypes?: TransactionType[]
  /** Set when it was renewed. */
  renewedAt?: number
  /** Set when the issuer lets the wallet renew it without the user. */
  refresh?: RefreshGrant
}

/** What is needed to get new copies of a credential. Credentials of the same offer share the token and the key. */
export interface RefreshGrant {
  token: string
  /** The issuer identifier of the authorization server. */
  authorizationServer: string
  configurationId: string
  credentialIdentifier?: string
  /** The token is bound to this key, which is also that of the wallet attestation. */
  instanceKey: KeyRef
  /** The token is also bound to this. Not set when it is from before the wallet kept it. */
  clientId?: string
}

/** A credential that the issuer needs more time for. The wallet asks for it again until it is ready. */
export interface DeferredCredential {
  id: string
  createdAt: number
  /** The issuer asks the wallet not to come back before. */
  nextCheckAt: number
  transactionId: string
  name: string
  format: CredentialFormatId
  display: CredentialDisplay[]
  /** What the issuer says is in the credential. */
  claims: ClaimLabel[]
  issuer: Omit<PartyView, 'signed'>
  configurationId: string
  credentialIdentifier?: string
  /** Those that the credential was requested for. None when it is not bound to a key. */
  keys: KeyRef[]
  /** The key that the tokens are bound to. */
  instanceKey: KeyRef
  /** What the tokens were requested with. Not set when it is from before the wallet kept it. */
  clientId?: string
  accessToken: string
  /** Of the access token. */
  expiresAt?: number
  dpop: boolean
  authorizationServer?: string
  refreshToken?: string
  /** The credential in the wallet that it replaces. */
  renews?: string
  /** Set when it was requested with a mistake. Everything after that is done right. */
  mistake?: MistakeResult
}

/** Those of OpenID4VP 1.0 Appendix A.1, without requests that are signed more than once. */
export type OpenId4VpDcApiProtocol = 'openid4vp-v1-signed' | 'openid4vp-v1-unsigned'

/** The other one is for mdocs only (ISO/IEC TS 18013-7:2025 Annex C). */
export type DcApiProtocol = OpenId4VpDcApiProtocol | 'org-iso-mdoc'

/** For `navigator.credentials.create`: a website passes a credential offer to the wallet, instead of showing a link. */
export type DcApiIssuanceProtocol = 'openid4vci-v1'

/** One of the requests that a website passed to the Digital Credentials API. */
export interface DcApiRequest {
  protocol: string
  data: Record<string, unknown>
  /** The website, as the browser or the operating system reports it. It must never come from the request itself. */
  origin: string
}

/** What the Digital Credentials API returns to a website that asked for a presentation. */
export type DcApiResponse =
  | { protocol: OpenId4VpDcApiProtocol; data: Record<string, unknown> }
  | { protocol: 'org-iso-mdoc'; data: { response: string } }

/** The same for an offer. It only says that the wallet is done. The issuer knows from its own endpoints what it issued. */
export interface DcApiIssuanceResponse {
  protocol: DcApiIssuanceProtocol
  data: Record<string, never>
}

/** A presentation that was requested with OpenID4VP, over a link or the Digital Credentials API. */
export interface OpenId4VpRequest {
  type: 'presentation'
  /** The verified request. A request object is one-time, so it is not fetched again on approval. */
  request: Openid4vpAuthorizationRequest | Openid4vpAuthorizationRequestDcApi
  clientId: string
  /** Set when it came over the Digital Credentials API. The client then delivers the response. */
  dcApi?: { protocol: OpenId4VpDcApiProtocol; origin: string }
  view: PresentationView
  /** The authorization that waits for this presentation, when an issuer asked for it before issuing a credential. */
  authorizationId?: string
}

/** A presentation that a website requested with the protocol `org-iso-mdoc`. The protocol is what tells it apart. */
export interface IsoMdocRequest {
  type: 'presentation'
  /** The verified request as it was sent, as both sides sign a hash of these texts. */
  request: IsoMdocRequestData
  dcApi: { protocol: 'org-iso-mdoc'; origin: string }
  view: PresentationView
  authorizationId?: undefined
}

/** Both are CBOR in base64url. */
export interface IsoMdocRequestData {
  deviceRequest: string
  encryptionInfo: string
}

export type PendingRequest = { id: string; createdAt: number } & (
  | {
      type: 'offer'
      offer: CredentialOfferObject
      issuerMetadata: IssuerMetadataResult
      view: OfferView
    }
  | {
      /** An approved offer, while the user signs in at the issuer. Its id is the `state` of the authorization request. */
      type: 'authorization'
      offer: CredentialOfferObject
      issuerMetadata: IssuerMetadataResult
      /** What the user approved. */
      view: OfferView
      /** The key of the DPoP proofs and the wallet attestation, which the authorization is bound to. */
      key: KeyRef
      /** What the authorization was requested with. Not set when it is from before the wallet kept it. */
      clientId?: string
      pkceCodeVerifier?: string
      redirectUri: string
      /** What the user chose to do wrong. */
      mistake?: IssuanceMistake
    }
  | OpenId4VpRequest
  | IsoMdocRequest
)

export type PresentationRequest = Extract<PendingRequest, { type: 'presentation' }>

/** Persistence for a single user. */
export interface WalletStorage {
  listCredentials(): Promise<StoredCredential[]>
  saveCredential(credential: StoredCredential): Promise<void>
  /**
   * Changes a credential in one step, so that clients that use the wallet at once don't undo what the other did. Returns
   * the result, or `undefined` when there is no such credential. `change` can be called more than once.
   */
  updateCredential(
    id: string,
    change: (current: StoredCredential) => StoredCredential
  ): Promise<StoredCredential | undefined>
  deleteCredential(id: string): Promise<void>
  listDeferred(): Promise<DeferredCredential[]>
  /** Replaces the one with the same id, if there is one. */
  saveDeferred(deferred: DeferredCredential): Promise<void>
  /** Returns it when it is due, and postpones the next check in one step, so that it isn't checked twice at once. */
  claimDeferred(id: string, nextCheckAt: number): Promise<DeferredCredential | undefined>
  deleteDeferred(id: string): Promise<void>
  /** Reserves something until `expiresAt`. Returns `false` when it is reserved already. */
  acquireLease(name: string, expiresAt: number): Promise<boolean>
  /** Only ends the lease with this `expiresAt`, as it can have expired and be of someone else by now. */
  releaseLease(name: string, expiresAt: number): Promise<void>
  saveRequest(request: PendingRequest): Promise<void>
  /** Returns and removes the request in one step, so that a request can't be approved twice at once. */
  takeRequest(id: string): Promise<PendingRequest | undefined>
  getRequest(id: string): Promise<PendingRequest | undefined>
  /** The newest first. */
  listHistory(): Promise<HistoryEntry[]>
  /** Replaces the entry with the same id, if there is one. */
  saveHistoryEntry(entry: HistoryEntry): Promise<void>
  deleteHistoryEntry(id: string): Promise<void>
  /** In one step, so that an entry that is deleted at the same time doesn't come back. */
  markHistorySeen(ids: string[]): Promise<void>
}

export interface PartyView {
  identifier: string
  /**
   * From the registration certificate, or else from the access certificate. When neither is trusted it was chosen by the
   * party itself, so it can be anything.
   */
  name?: string
  /** Whether the request was signed by the party. */
  signed: boolean
  trust: TrustResult
  /** Not set when the party sent no registration certificate, which it doesn't have to. */
  registration?: RegistrationView
}

export interface OfferView {
  type: 'offer'
  id: string
  issuer: PartyView
  /** The origin of the website that passed on the offer, when it used the Digital Credentials API. */
  website?: string
  credentials: {
    configurationId: string
    name: string
    format: CredentialFormatId
    display: CredentialDisplay[]
    /** What the issuer says is in the credential. The values are only known once it is issued. */
    claims: ClaimLabel[]
    /** Set when it is not bound to a key of the wallet. The user has to know that anyone with a copy could use it. */
    unbound?: boolean
  }[]
  /** What the wallet provider will confirm to the issuer: that this is a wallet of it, and how it stores its keys. */
  attestations: { wallet: boolean; keys: boolean }
  /** Set when the user has to sign in on the website of the issuer, after approving the offer. */
  signIn?: { host: string }
  /** Set when the user has to enter a transaction code. */
  txCode?: { inputMode: 'numeric' | 'text'; length?: number; description?: string }
  /** What can be done wrong to test the issuer, where that is allowed. It is not part of a stored request. */
  mistakes?: IssuanceMistake[]
}

export interface PresentationView {
  type: 'presentation'
  id: string
  verifier: PartyView
  /** The origin of the website that asks, when it used the Digital Credentials API. */
  website?: string
  /** `false` when the wallet lacks a credential for the request, which can then only be declined. */
  satisfiable: boolean
  /** What can be presented for each credential query, with the credentials the user can choose from. */
  queries: {
    queryId: string
    /** Whether several of the options can be shared at once. Otherwise it is one. */
    multiple: boolean
    options: PresentationOption[]
  }[]
  /** The alternatives for each part of the request, as ids of queries. The first is what the verifier prefers. */
  choices: string[][][]
  /** What the user confirms by approving this, such as a payment. */
  transactions?: Transaction[]
  /** For each transaction, the queries that it can be confirmed with. The first of them that is presented does it. */
  transactionQueries?: string[][]
  /** Set when an issuer asks for this before it issues a credential. Approving it then also receives the credential. */
  forIssuance?: boolean
}

export interface PresentationOption {
  credentialId: string
  name: string
  format: CredentialFormatId
  /** Exactly what the verifier will learn, including claims that are always disclosed. */
  disclosedClaims: Record<string, unknown>
  claimLabels?: ClaimLabel[]
  /** Those of the credential that the request has. Not set when the issuer doesn't say what it can confirm. */
  transactionTypes?: TransactionType[]
  /** Set when it is not bound to a key of the wallet. The verifier then gets a copy that it could use itself. */
  unbound?: boolean
  /** What can be done wrong with it to test the verifier, where that is allowed. It is not part of a stored request. */
  mistakes?: PresentationMistake[]
}

/** An issuer that the user named, to pick a credential from. The client then sends an offer for that credential. */
export interface IssuerView {
  type: 'issuer'
  /** Only tells views apart. Nothing is stored for it, so it can't be approved or declined. */
  id: string
  issuer: PartyView
  credentials: Pick<OfferView['credentials'][number], 'configurationId' | 'name' | 'format' | 'display' | 'unbound'>[]
  /** Those that this wallet would refuse, and why. */
  unsupported: { configurationId: string; name: string; reason: string }[]
  /** The authorization servers where the user can sign in. The issuer doesn't say which credentials each is for. */
  authorizationServers: string[]
}

export type RequestView = OfferView | PresentationView | IssuerView

export interface CredentialView {
  id: string
  name: string
  format: CredentialFormatId
  type: string
  credentialIssuer: string
  issuerName?: string
  trust: TrustResult
  claims: Record<string, unknown>
  /** Always 1 when it is not bound to a key, as the only copy of it is never used up. */
  unusedCopies: number
  /** Set when it is not bound to a key of the wallet, so that anyone with a copy could use it. */
  unbound?: boolean
  createdAt: number
  display?: CredentialDisplay[]
  claimLabels?: ClaimLabel[]
  /** In milliseconds. Not set when it doesn't expire. */
  validUntil?: number
  renewedAt?: number
  /** Whether `Wallet.renewCredential` can get new copies of it. */
  renewable: boolean
}

export type ApproveResult =
  | OfferResult
  /** The user has to sign in at this URL. The issuer then redirects to the wallet, see `Wallet.completeAuthorization`. */
  | { type: 'authorization'; url: string; mistake?: MistakeResult }
  /** The issuer first asks for a credential the user already has. This request also has to be approved. */
  | { type: 'presentation_required'; request: PresentationView }
  /** With a `response`, nothing was sent yet: the client has to return it to the Digital Credentials API. */
  | { type: 'presentation'; redirectUri?: string; response?: DcApiResponse; mistake?: MistakeResult }

export interface OfferResult {
  type: 'offer'
  credentials: CredentialView[]
  /** Those that the issuer needs more time for. */
  deferred: DeferredView[]
  /** Set when the offer came over the Digital Credentials API. The client has to return it to there. */
  response?: DcApiIssuanceResponse
  mistake?: MistakeResult
}

export interface DeferredView
  extends Pick<DeferredCredential, 'id' | 'createdAt' | 'nextCheckAt' | 'name' | 'format' | 'display'> {
  issuerName?: string
  credentialIssuer: string
  /** Whether it replaces a credential in the wallet. */
  renewal: boolean
}

/** Something the user did with the wallet, as it was at that time. */
export interface HistoryEntry {
  /** That of the request, so that trying it again replaces the entry. */
  id: string
  createdAt: number
  type: 'issuance' | 'presentation' | 'deletion'
  /** Only an issuance can be pending, when the issuer needs more time, or then be cancelled. A presentation that failed can have been received nonetheless. */
  status: 'completed' | 'declined' | 'failed' | 'pending' | 'cancelled'
  /** Set for an issuance that the user didn't start with an offer: the wallet got new copies of the credential. */
  renewed?: boolean
  /** Why it failed. */
  reason?: string
  /** What the wallet did wrong because the user chose it, and whether the other side noticed. */
  mistake?: MistakeResult
  /** The issuer or the verifier. */
  party: Omit<PartyView, 'signed'>
  credentials: HistoryCredential[]
  /** What the user was asked to confirm with a presentation. */
  transactions?: Transaction[]
  /** Set for what happened without the user, until a client tells the storage that they saw it. */
  unseen?: boolean
}

export interface HistoryCredential {
  /** Not set when there was none yet. The credential can be deleted by now. */
  credentialId?: string
  name: string
  format: CredentialFormatId
  /** What was issued, presented or asked for, without the values. */
  claims: ClaimLabel[]
}
