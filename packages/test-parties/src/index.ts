import { type Context, Hono } from 'hono'
import { html } from 'hono/html'
import {
  base64url,
  CompactEncrypt,
  type CryptoKey,
  calculateJwkThumbprint,
  compactDecrypt,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importJWK,
  type JWK,
  type JWTPayload,
  jwtVerify,
  SignJWT,
} from 'jose'
import { decodeAttestation } from './attestation.ts'
import { CARD_CLAIMS, createCard } from './card.ts'
import { dnsName } from './certificate.ts'
import {
  createIsoMdocRequest,
  type IsoMdocRequestOptions,
  type IsoMdocSession,
  type Reader,
  verifyIsoMdocResponse,
} from './iso-mdoc.ts'
import { createMdocIssuer, MDOC_NAMESPACE, MDOC_PID, verifyDeviceResponse } from './mdoc.ts'
import { Refusal, refuseWith } from './refusal.ts'
import { createTrustInfrastructure, organization, type TrustListId } from './trust.ts'
import { checkWalletStatus, readStatus, readStatusList, type StatusReference } from './wallet-status.ts'

export { LOGIN, withCard } from './card.ts'
export { createAuthority, dnsName } from './certificate.ts'
export { openHpke } from './hpke.ts'
export { decryptIsoMdocResponse } from './iso-mdoc.ts'

/**
 * A minimal issuer and verifier to test the wallet against. It is written with `jose` and `cbor2`, on purpose:
 * with the libraries of the wallet on both sides, a mistake in one of them would not show.
 */

const PRE_AUTHORIZED_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code'
/**
 * Two need a key attestation, with the `jwt` and the `attestation` proof type. The unbound one is not bound to a key, so it
 * belongs to whoever has it.
 */
const CONFIGURATION_IDS = ['pid', 'pid-mdoc', 'pid-attested', 'pid-attestation-proof', 'pid-unbound', 'card'] as const
export type ConfigurationId = (typeof CONFIGURATION_IDS)[number]
const VCT = 'urn:eudi:pid:1'

const KEY_ATTESTATIONS_REQUIRED = { key_storage: ['iso_18045_high'], user_authentication: ['iso_18045_high'] }

const PID_CLAIMS = {
  given_name: 'Erika',
  family_name: 'Mustermann',
  birthdate: '1984-08-12',
  nationalities: ['DE'],
}

const LOGO = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

const encode = (value: unknown) => base64url.encode(JSON.stringify(value))
const randomId = () => base64url.encode(crypto.getRandomValues(new Uint8Array(24)))
const sha256 = async (value: string) =>
  base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))

export interface OfferOptions {
  txCode?: string
  configurationId?: ConfigurationId
  /** With `authorization_code` or `none` the user has to sign in at the issuer. */
  grant?: 'pre-authorized_code' | 'authorization_code' | 'none'
  /** Issue the credential only after this time. */
  deferSeconds?: number
}

export interface PresentationRequestOptions {
  dcqlQuery?: unknown
  responseMode?: 'direct_post' | 'direct_post.jwt'
  extraParams?: Record<string, unknown>
  /** Send a signed request object by reference, from a verifier identified by its certificate (`x509_san_dns`). */
  signed?: boolean
  /** Let the wallet ask for that request object with `request_uri_method=post`. */
  post?: boolean
  /** What the user has to confirm. */
  transactionData?: object[]
  /** Tell the wallet that all is fine, whatever it sends. This is the verifier that a tester wants to find. */
  careless?: boolean
}

export interface DcApiRequestOptions extends Omit<PresentationRequestOptions, 'responseMode' | 'post' | 'careless'> {
  /** The website that asks, by default that of the verifier. */
  origin?: string
  responseMode?: 'dc_api' | 'dc_api.jwt'
}

export interface IsoMdocOptions extends Partial<IsoMdocRequestOptions> {
  /** Sign the request for each document, or with one signature for all of them. */
  signed?: 'each' | 'all'
}

interface Presentation {
  claims: Record<string, unknown>
  /** Not set for a credential without a key. */
  holderKey?: string
  keyBinding?: JWTPayload
}

export type PresentationOutcome =
  | { status: 'pending' }
  | { status: 'declined'; error: string }
  | { status: 'invalid'; error: string }
  | ({
      status: 'verified'
      encrypted: boolean
      /** All that were presented, with the credential query that each is for. */
      presentations: ({ id: string } & Presentation)[]
    } & Presentation) // The first one

export const PAYMENT = {
  type: 'urn:eudi:sca:payment:1',
  credential_ids: ['pid'],
  transaction_data_hashes_alg: ['sha-256'],
  payload: {
    transaction_id: 'order-4711',
    payee: { name: 'Example Shop', id: 'DE02100100109307118603', website: 'https://shop.example' },
    currency: 'EUR',
    amount: 49.99,
  },
}

export const DEFAULT_DCQL_QUERY = {
  credentials: [
    {
      id: 'pid',
      format: 'dc+sd-jwt',
      meta: { vct_values: [VCT] },
      claims: [{ path: ['given_name'] }, { path: ['birthdate'] }],
    },
  ],
}

/** Asks for a claim that is not in the registration certificate of the verifier. */
export const OVERASKING_DCQL_QUERY = {
  credentials: DEFAULT_DCQL_QUERY.credentials.map((credential) => ({
    ...credential,
    claims: [...credential.claims, { path: ['nationalities'] }],
  })),
}

export const MDOC_DCQL_QUERY = {
  credentials: [
    {
      id: 'pid-mdoc',
      format: 'mso_mdoc',
      meta: { doctype_value: MDOC_PID },
      claims: [{ path: [MDOC_NAMESPACE, 'given_name'] }, { path: [MDOC_NAMESPACE, 'birth_date'] }],
    },
  ],
}

interface DcqlQuery {
  credentials: { id: string; format: string; multiple?: boolean; require_cryptographic_holder_binding?: boolean }[]
}

/** The same query, answered with as many credentials as the user likes. */
export const withMultiple = <Query extends DcqlQuery>(query: Query) => ({
  ...query,
  credentials: query.credentials.map((credential) => ({ ...credential, multiple: true })),
})

/** The same query, which also accepts credentials without a proof that the wallet has their key. */
export const withoutHolderBinding = <Query extends DcqlQuery>(query: Query) => ({
  ...query,
  credentials: query.credentials.map((credential) => ({
    ...credential,
    require_cryptographic_holder_binding: false,
  })),
})

interface Session {
  nonce: string
  dcqlQuery: DcqlQuery
  /** The audience of the presentation. */
  clientId: string
  responseUri: string
  /** Set for the Digital Credentials API. */
  origin?: string
  encrypted: boolean
  responseMode: string
  /** As sent. */
  transactionData?: string[]
  outcome: PresentationOutcome
  careless?: boolean
  /** The authorization request that the presentation is for. */
  authorization?: string
}

/** In seconds. */
const DEFERRAL_INTERVAL = 5

export interface TestPartiesOptions {
  baseUrl: string
  batchSize?: number
  /** The root certificates (PEM) of the wallet providers whose attestations are accepted. */
  trustedWalletProviders?: () => Promise<string[]>
  /** Loads a status list of a wallet provider. Without it, it is not checked whether a wallet was revoked. */
  loadStatusList?: (uri: string) => Promise<string>
}

export async function createTestParties(options: TestPartiesOptions) {
  const { baseUrl, batchSize = 3, trustedWalletProviders = async () => [], loadStatusList } = options
  const issuerUrl = `${baseUrl}/issuer`
  const card = createCard(issuerUrl)
  const issuerKey = await keyPair('issuer-key')
  const encryptionKey = await keyPair('encryption-key', 'ECDH-ES')

  const verifierKey = await keyPair('verifier-key')
  const trust = await createTrustInfrastructure(baseUrl)
  const { authorities } = trust
  const host = dnsName(new URL(baseUrl).hostname)
  const verifierCertificate = await authorities.access.issue(verifierKey.publicKey, organization('Test Verifier'), [
    host,
  ])
  // An issuer has two: one to identify itself as a relying party of the wallet, and one to sign credentials with
  const metadataKey = await keyPair('metadata-key')
  const metadataCertificate = await authorities.access.issue(metadataKey.publicKey, organization('Test PID Issuer'), [
    host,
  ])
  const issuerCertificate = await authorities.pid.issue(issuerKey.publicKey, organization('Test PID Issuer'), [host])
  const mdocIssuer = await createMdocIssuer(authorities.pid)
  /** Who can sign requests for mdocs: the verifier, and another one that is trusted as well. */
  const otherKey = await keyPair('other-key')
  const readers = {
    verifier: { privateKey: verifierKey.privateKey, certificate: verifierCertificate },
    other: {
      privateKey: otherKey.privateKey,
      certificate: await authorities.access.issue(otherKey.publicKey, organization('Other Verifier'), [host]),
    },
  } satisfies Record<string, Reader>
  const isoMdocSessions = new Map<string, IsoMdocSession>()
  const requestObjects = new Map<string, { params: Record<string, unknown>; post: boolean }>()
  /** What wallets said about themselves when they asked for a request object. */
  const walletMetadata: Record<string, unknown>[] = []

  const codes = new Map<string, { txCode?: string; configurationId: ConfigurationId; deferSeconds?: number }>()
  const issuerStates = new Set<string>()
  const authorizationRequests = new Map<string, Record<string, string>>()
  const authorizationCodes = new Map<string, { request: Record<string, string>; configurationId: ConfigurationId }>()
  const accessTokens = new Map<
    string,
    { jkt: string; configurationId: ConfigurationId; identifier?: string; deferSeconds?: number }
  >()
  /** The credentials that are not ready yet, by their `transaction_id`. */
  const transactions = new Map<string, { jkt: string; readyAt: number; denied?: boolean; credentials: unknown[] }>()
  const refreshTokens = new Map<string, { jkt: string; configurationId: ConfigurationId; identifier?: string }>()
  const nonces = new Set<string>()
  /** The access token that each `notification_id` was issued with. */
  const notificationIds = new Map<string, string>()
  const notifications: { event: string; event_description?: string }[] = []
  const challenges = new Set<string>()
  /** What the wallet attestations for each DPoP key refer to. That key is only used for one issuance and its renewals. */
  const walletStatuses = new Map<string, StatusReference[]>()
  /** The credentials by their index on the status list, with the attestations that each was issued with. */
  const issued: { attestations: StatusReference[] }[] = []
  const revoked = new Set<number>()
  const sessions = new Map<string, Session>()

  /** What a test can change to see how the wallet handles a wrong issuer. */
  const faults = Object.assign(trust.faults, {
    /** Also binds a credential that should have no key. */
    bindToWrongKey: false,
    /** Issue SD-JWT VCs without a key, although the metadata says that they have one. */
    omitKey: false,
    invalidSignature: false,
    invalidRequestSignature: false,
    /** Leave out the `wallet_nonce`, or send another one, also to a wallet that sent none. */
    walletNonce: undefined as 'none' | 'wrong' | undefined,
    /** Return the user as if they signed in at another issuer. */
    wrongAuthorizationIssuer: false,
    rejectNotifications: false,
    /** Ignore that the wallet asked for an encrypted response. */
    plainCredentialResponse: false,
  })
  /** How the wallet sent the requests for credentials. */
  const credentialRequests: { encrypted: boolean; responseEncrypted: boolean }[] = []

  /** How the authorization server authenticates the wallet. It always accepts a wallet attestation. */
  const settings = {
    requireWalletAttestation: false,
    /** How the wallet proves that it has the key of its attestation. The second one uses the DPoP proof for it. */
    walletAttestationMethod: 'attest_jwt_client_auth' as 'attest_jwt_client_auth' | 'attest_jwt_client_auth_dpop',
    /** Ask for a nonce as DPoP does, when the DPoP proof with the wallet attestation has none. */
    dpopNonce: false,
    /** Announce the endpoint for challenges. Otherwise the wallet only learns the challenge from an error. */
    challengeEndpoint: true,
    /** Sign the metadata and SD-JWT VCs with a certificate. Otherwise the wallet only knows the URL of the issuer. */
    identifyIssuer: true,
    /** Take authorization requests at an endpoint first. Otherwise they are in the URL that the user opens. */
    pushedAuthorizationRequests: true,
    /** Let the wallet ask for a credential by scope. Otherwise it has to use `authorization_details`. */
    scopes: true,
    /** Let the wallet renew credentials. */
    refreshTokens: false,
    /** Encrypted credential requests and responses. */
    encryption: 'none' as 'none' | 'supported' | 'required',
    /** Only issue credentials after this time. */
    deferSeconds: undefined as number | undefined,
    /** Refuse a batch for a credential that is deferred, as EUDIPLO does. */
    deferOneByOne: false,
    /** Whether the metadata says that `pid` and `pid-mdoc` are bound to a key. */
    keyBinding: true,
    /** How long credentials are valid. */
    validity: '30d',
    /** Ask for a presentation in place of signing in. */
    presentationDuringIssuance: false,
    /** Let users sign in to get a credential. Otherwise they need an offer with a pre-authorized code. */
    signIn: true,
    /** Name another authorization server first, which only knows pre-authorized codes. */
    otherAuthorizationServer: false,
    /** Also describe a credential in a format that the wallet doesn't know. */
    unknownFormat: false,
    /** Look whether wallets were revoked each time that someone asks for the status list of the issuer. */
    recheckWallets: false,
    /** Accept any proof, nonce, code verifier and wallet attestation, as an issuer does that forgot to check them. */
    careless: false,
  }
  /** The payloads of the attestations that were accepted. */
  const attestations: { wallet: JWTPayload[]; key: JWTPayload[] } = { wallet: [], key: [] }

  const createChallenge = () => {
    const challenge = randomId()
    challenges.add(challenge)
    return challenge
  }

  async function verifyWalletAttestation(
    headers: { attestation: string; pop?: string },
    dpop: { jkt: string; nonce?: unknown }
  ) {
    const payload = await decodeAttestation(
      headers.attestation,
      'oauth-client-attestation+jwt',
      await trustedWalletProviders()
    )
    const { jwk } = payload.cnf as { jwk: JWK }
    const status = readStatus(payload, 'client_status')
    if (loadStatusList) {
      await checkWalletStatus(status, { load: loadStatusList, trustedRoots: await trustedWalletProviders() })
    }
    if (!payload.sub || (payload.exp ?? 0) > Date.now() / 1000 + 24 * 60 * 60) throw new Error('Wrong attestation')
    if ((await calculateJwkThumbprint(jwk)) !== dpop.jkt) throw new Error('The DPoP key is not the attested key')
    if (settings.walletAttestationMethod === 'attest_jwt_client_auth_dpop') {
      if (headers.pop !== undefined) throw new Error('Expected only the DPoP proof')
      if (!challenges.delete(String(dpop.nonce))) {
        return settings.dpopNonce ? 'use_dpop_nonce' : 'use_attestation_challenge'
      }
    } else {
      const pop = await jwtVerify(headers.pop ?? '', await importJWK(jwk, 'ES256'), {
        typ: 'oauth-client-attestation-pop+jwt',
        audience: issuerUrl,
        maxTokenAge: '1m',
        requiredClaims: ['jti'],
      })
      if (!challenges.delete(String(pop.payload.challenge))) return 'use_attestation_challenge'
    }
    attestations.wallet.push(payload)
    walletStatuses.set(dpop.jkt, [...(walletStatuses.get(dpop.jkt) ?? []), status])
  }

  /** The thumbprint of the DPoP key, or the error to respond with. */
  async function authenticateWallet(c: Context, endpoint: string) {
    const proof = c.req.header('DPoP')
    const jkt = await verifyDpop(proof, 'POST', endpoint)
    const attestation = c.req.header('OAuth-Client-Attestation')
    if (attestation) {
      const pop = c.req.header('OAuth-Client-Attestation-PoP')
      const dpop = { jkt, nonce: decodeJwt(proof ?? '').nonce }
      const error = await verifyWalletAttestation({ attestation, pop }, dpop).catch((cause: Error) => {
        if (settings.careless) return undefined
        console.warn(`Wallet attestation rejected: ${cause.message}`)
        return 'invalid_client_attestation'
      })
      const header = error === 'use_dpop_nonce' ? 'DPoP-Nonce' : 'OAuth-Client-Attestation-Challenge'
      if (error) return c.json({ error }, 400, { [header]: createChallenge() })
    } else if (settings.requireWalletAttestation) {
      return c.json({ error: 'invalid_client' }, 401)
    }
    return jkt
  }

  /** Reads a request that can be encrypted. `respond` encrypts the response when the wallet asked for that. */
  async function readCredentialRequest<T>(c: Context) {
    const encrypted = c.req.header('Content-Type') === 'application/jwt'
    const body = await c.req.text()
    const text = encrypted
      ? new TextDecoder().decode((await compactDecrypt(body, encryptionKey.privateKey)).plaintext)
      : body
    const request = JSON.parse(text) as T & { credential_response_encryption?: { jwk: JWK; enc: string } }
    const encryption = request.credential_response_encryption
    credentialRequests.push({ encrypted, responseEncrypted: encryption !== undefined })
    const allowed =
      settings.encryption === 'none'
        ? !encrypted && !encryption
        : settings.encryption === 'required'
          ? encrypted && encryption
          : encrypted || !encryption
    const respond = async (response: Record<string, unknown>, status: 200 | 202 = 200) => {
      if (!encryption || faults.plainCredentialResponse) return c.json(response, status)
      const { jwk, enc } = encryption
      const jwe = await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(response)))
        .setProtectedHeader({ alg: String(jwk.alg), enc })
        .encrypt(await importJWK(jwk, jwk.alg))
      return c.body(jwe, status, { 'Content-Type': 'application/jwt' })
    }
    return { request, respond, error: allowed ? undefined : 'invalid_encryption_parameters' }
  }

  /** The credential that the wallet asks authorization for. */
  function requestedConfiguration(request: Record<string, string>): ConfigurationId | undefined {
    const [details] = JSON.parse(request.authorization_details ?? '[]')
    const id = settings.scopes ? request.scope : details?.credential_configuration_id
    return CONFIGURATION_IDS.find((configurationId) => configurationId === id)
  }

  function checkAuthorizationRequest(request: Record<string, string>) {
    if (request.response_type !== 'code' || !request.client_id || !request.redirect_uri) throw new Error('Incomplete')
    if (request.code_challenge_method !== 'S256' || !request.code_challenge) throw new Error('PKCE is required')
    if (request.issuer_state && !issuerStates.has(request.issuer_state)) throw new Error('Unknown issuer_state')
    if (!requestedConfiguration(request)) throw new Error('Unknown credential')
  }

  /** The keys to issue credentials to. */
  async function verifyKeyAttestation(jwt: string): Promise<{ keys: JWK[]; nonce: unknown; status: StatusReference }> {
    const payload = await decodeAttestation(jwt, 'key-attestation+jwt', await trustedWalletProviders())
    if (!(payload.key_storage as string[]).includes('iso_18045_high')) throw new Error('The key storage is too weak')
    const keys = payload.attested_keys as JWK[]
    if (keys.length > batchSize) throw new Error('Too many keys')
    const status = readStatus(payload, 'key_storage_status')
    if (loadStatusList) {
      await checkWalletStatus(status, { load: loadStatusList, trustedRoots: await trustedWalletProviders() })
    }
    attestations.key.push(payload)
    return { keys, nonce: payload.nonce, status }
  }

  async function readProof(jwt: string, typ: string, options?: { audience?: string }) {
    if (!settings.careless) return verifyWithEmbeddedJwk(jwt, typ, options)
    const header = decodeProtectedHeader(jwt)
    return { payload: decodeJwt(jwt), key: header.jwk as JWK, header }
  }

  /** RFC 9449 Section 4.3. With an access token it is for the issuer, and otherwise for the authorization server. */
  async function verifyDpop(proof: string | undefined, method: string, url: string, accessToken?: string) {
    return refuseWith('invalid_dpop_proof', accessToken === undefined ? 400 : 401, async () => {
      const { payload, key } = await readProof(proof ?? '', 'dpop+jwt')
      if (payload.htm !== method || payload.htu !== url) throw new Error('The DPoP proof is for another request')
      if (accessToken && payload.ath !== (await sha256(accessToken))) throw new Error('Wrong ath')
      return calculateJwkThumbprint(key)
    })
  }

  /** The keys that a proof is for (OpenID4VCI 1.0 Appendix F.4). Whether the nonce is right is still to be checked. */
  async function verifyKeyProof(
    proof: string,
    configurationId: ConfigurationId
  ): Promise<{ keys: JWK[]; nonce: unknown; status?: StatusReference }> {
    if (configurationId === 'pid-attestation-proof') return verifyKeyAttestation(proof)
    const { payload, key, header } = await readProof(proof, 'openid4vci-proof+jwt', { audience: issuerUrl })
    if (configurationId !== 'pid-attested') return { keys: [key], nonce: payload.nonce }
    const { keys, status } = await verifyKeyAttestation(String(header.key_attestation))
    // TS3: the proof is signed with the first key
    if (keys[0]?.x !== key.x) throw new Error('The proof is not signed with the first attested key')
    return { keys, nonce: payload.nonce, status }
  }

  /** Whether the metadata says that a credential is not bound to a key. The wallet then sends no proof of one. */
  const isUnbound = (id: ConfigurationId) => id === 'pid-unbound' || (id === 'pid' && !settings.keyBinding)

  /** Notes with which attestations a credential is issued, and returns its status. */
  function createStatus(attestations: StatusReference[]) {
    const idx = issued.push({ attestations }) - 1
    return { idx, uri: `${issuerUrl}/status-list` }
  }

  /**
   * Looks at the attestations of all credentials again, and revokes the credentials where one was revoked, as a PID provider
   * has to every day (TS3). Returns how many it revoked.
   */
  async function recheckWallets(): Promise<number> {
    if (!loadStatusList) throw new Error('The issuer can not load the status lists of wallet providers')
    const options = { load: loadStatusList, trustedRoots: await trustedWalletProviders() }
    const lists = new Map<string, ReturnType<typeof readStatusList>>()
    const isRevoked = async ({ uri, idx }: StatusReference) => {
      const list = lists.get(uri) ?? readStatusList(uri, options)
      lists.set(uri, list)
      try {
        return (await list)(idx)
      } catch (error) {
        // It is not known then, which is no reason to revoke anything
        console.warn(`The status of a wallet could not be checked: ${(error as Error).message}`)
        return false
      }
    }
    let count = 0
    for (const [idx, { attestations }] of issued.entries()) {
      for (const status of attestations) {
        if (revoked.has(idx) || status.exp < Date.now() / 1000 || !(await isRevoked(status))) continue
        revoked.add(idx)
        count++
      }
    }
    return count
  }

  async function issue(attestations: StatusReference[], holderJwk?: JWK, configurationId?: ConfigurationId) {
    const isCard = configurationId === 'card'
    const key = faults.bindToWrongKey ? issuerKey.publicJwk : faults.omitKey ? undefined : holderJwk
    const disclosures = Object.entries(isCard ? CARD_CLAIMS : PID_CLAIMS).map((claim) => encode([randomId(), ...claim]))
    const jwt = await new SignJWT({
      iss: issuerUrl,
      ...(isCard ? card.signedClaims() : { vct: VCT }),
      ...(key && { cnf: { jwk: key } }),
      _sd: await Promise.all(disclosures.map(sha256)),
      _sd_alg: 'sha-256',
      status: { status_list: createStatus(attestations) },
    })
      .setProtectedHeader({
        alg: 'ES256',
        typ: 'dc+sd-jwt',
        ...(settings.identifyIssuer ? { x5c: [issuerCertificate] } : { kid: 'issuer-key' }),
      })
      .setIssuedAt()
      .setExpirationTime(settings.validity)
      .sign(faults.invalidSignature ? wrongKey : issuerKey.privateKey)
    return [jwt, ...disclosures, ''].join('~')
  }
  const wrongKey = (await generateKeyPair('ES256')).privateKey

  async function verifyPresentation(
    presentation: string,
    session: { nonce: string; clientId: string },
    keyRequired: boolean
  ): Promise<Presentation> {
    const parts = presentation.split('~')
    const [jwt = ''] = parts
    const keyBindingJwt = parts.at(-1) ?? ''
    const { payload } = await jwtVerify(jwt, issuerKey.publicKey, { typ: 'dc+sd-jwt' })

    const claims: Record<string, unknown> = {}
    for (const disclosure of parts.slice(1, -1)) {
      if (!(payload._sd as string[]).includes(await sha256(disclosure))) throw new Error('Unknown disclosure')
      const [, name, value] = JSON.parse(new TextDecoder().decode(base64url.decode(disclosure)))
      claims[name] = value
    }

    const { jwk } = (payload.cnf ?? {}) as { jwk?: JWK }
    if (!keyBindingJwt && !keyRequired) return { claims }
    if (!jwk) throw new Error('The credential is not bound to a key')
    const keyBinding = await jwtVerify(keyBindingJwt, await importJWK(jwk, 'ES256'), {
      typ: 'kb+jwt',
      audience: session.clientId,
      maxTokenAge: '1m',
    })
    if (keyBinding.payload.nonce !== session.nonce) throw new Error('Wrong nonce')
    if (keyBinding.payload.sd_hash !== (await sha256(presentation.slice(0, presentation.lastIndexOf('~') + 1)))) {
      throw new Error('Wrong sd_hash')
    }
    return { claims, holderKey: await calculateJwkThumbprint(jwk), keyBinding: keyBinding.payload }
  }

  /** A request object, from a verifier with an access and a registration certificate. */
  async function signRequest(params: Record<string, unknown>): Promise<string> {
    return new SignJWT({
      ...params,
      verifier_info: [await trust.registrationCertificate('Registered Verifier', 'verifier')],
      aud: 'https://self-issued.me/v2',
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-authz-req+jwt', x5c: [verifierCertificate] })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(faults.invalidRequestSignature ? wrongKey : verifierKey.privateKey)
  }

  /**
   * What a wallet sends for `request_uri_method=post` (OpenID4VP 1.0 Section 5.10). Returns its nonce, unless it doesn't
   * support what the request is about to ask for.
   */
  function readWalletRequest(type: string | undefined, body: string, request: Record<string, unknown>): string {
    if (!type?.startsWith('application/x-www-form-urlencoded')) throw new Error('Expected a form')
    const form = new URLSearchParams(body)
    if ([...form.keys()].sort().join() !== 'wallet_metadata,wallet_nonce') throw new Error('Unexpected parameters')
    const nonce = form.get('wallet_nonce') ?? ''
    // At least 128 bits
    if (!/^[\w-]{22,}$/.test(nonce) || walletNonces.has(nonce)) throw new Error('The wallet_nonce is not fresh')
    walletNonces.add(nonce)

    const metadata = JSON.parse(form.get('wallet_metadata') ?? '')
    const supports = (name: string, value: string) => (metadata[name] ?? []).includes(value)
    const { client_id, response_mode, dcql_query } = request as {
      client_id: string
      response_mode: string
      dcql_query: DcqlQuery
    }
    if (
      !supports('client_id_prefixes_supported', client_id.split(':')[0] ?? '') ||
      !supports('request_object_signing_alg_values_supported', 'ES256') ||
      !supports('response_types_supported', 'vp_token') ||
      !supports('response_modes_supported', response_mode) ||
      !supports('authorization_encryption_alg_values_supported', 'ECDH-ES') ||
      !supports('authorization_encryption_enc_values_supported', 'A256GCM') ||
      !dcql_query.credentials.every(({ format }) => format in metadata.vp_formats_supported)
    ) {
      throw new Error('The wallet does not support this request')
    }
    walletMetadata.push(metadata)
    return nonce
  }
  const walletNonces = new Set<string>()

  /** Each transaction has to be confirmed once, by a credential it refers to (OpenID4VP 1.0 Appendix B.3.3, TS12 3.6). */
  async function verifyTransactions(
    { transactionData = [], responseMode }: Session,
    presentations: { id: string; keyBinding: JWTPayload }[]
  ) {
    const signed = presentations.flatMap(({ id, keyBinding }) => {
      const { transaction_data_hashes: hashes, transaction_data_hashes_alg: alg, jti, amr, response_mode } = keyBinding
      if (hashes === undefined) return []
      if (alg !== 'sha-256' || !jti || response_mode !== responseMode) throw new Error('Wrong key binding claims')
      if (new Set((amr as object[]).flatMap(Object.keys)).size < 2) throw new Error('Two factors are required')
      return (hashes as string[]).map((hash) => ({ id, hash }))
    })
    for (const encoded of transactionData) {
      const { credential_ids } = JSON.parse(new TextDecoder().decode(base64url.decode(encoded)))
      const hash = await sha256(encoded)
      const index = signed.findIndex((entry) => entry.hash === hash && credential_ids.includes(entry.id))
      if (index < 0) throw new Error('The transaction is not confirmed')
      signed.splice(index, 1)
    }
    if (signed.length > 0) throw new Error('Something else was confirmed')
  }

  async function verifyResponse(
    received: Record<string, unknown>,
    session: Session,
    state?: string
  ): Promise<PresentationOutcome> {
    let response = received
    const encrypted = typeof response.response === 'string'
    if (encrypted !== session.encrypted) throw new Error('The response has the wrong response mode')
    if (encrypted) {
      const { plaintext } = await compactDecrypt(String(response.response), encryptionKey.privateKey)
      response = JSON.parse(new TextDecoder().decode(plaintext))
    }
    if (response.state !== state) throw new Error('Wrong state')

    const vpToken = typeof response.vp_token === 'string' ? JSON.parse(response.vp_token) : response.vp_token
    const presentations: ({ id: string } & Presentation)[] = []
    for (const [id, encoded] of Object.entries(vpToken as Record<string, string[]>)) {
      const query = session.dcqlQuery.credentials.find((query) => query.id === id)
      if (!query) throw new Error('There is a presentation that was not asked for')
      if (!Array.isArray(encoded) || encoded.length === 0) throw new Error('Expected a list of presentations')
      if (encoded.length > 1 && !query.multiple) throw new Error('Expected one presentation')
      const results = await Promise.all(
        encoded.map(
          (presentation): Promise<Presentation> =>
            query.format === 'mso_mdoc'
              ? verifyDeviceResponse(presentation, {
                  ...session,
                  issuer: mdocIssuer,
                  encryptionJwk: session.encrypted ? encryptionKey.publicJwk : undefined,
                })
              : verifyPresentation(presentation, session, query.require_cryptographic_holder_binding !== false)
        )
      )
      // Each credential has its own key, so with the same key it is the same credential again. Without a key it is the
      // part that the issuer signed
      const identities = results.map(({ holderKey }, index) => holderKey ?? encoded[index]?.split('~')[0])
      if (new Set(identities).size < results.length) {
        throw new Error('A credential was presented twice')
      }
      presentations.push(...results.map((result) => ({ id, ...result })))
    }
    const [first] = presentations
    if (!first) throw new Error('No presentation')
    await verifyTransactions(
      session,
      presentations.map(({ id, keyBinding = {} }) => ({ id, keyBinding }))
    )
    const { id: _, ...result } = first
    return { status: 'verified', encrypted, presentations, ...result }
  }

  /** Where to return the user to. */
  function finishAuthorization(requestId = '', approved = false): string | undefined {
    const request = authorizationRequests.get(requestId)
    const configurationId = request && requestedConfiguration(request)
    if (!configurationId) return undefined
    authorizationRequests.delete(requestId)

    const redirect = new URL(request.redirect_uri ?? '')
    if (request.state) redirect.searchParams.set('state', request.state)
    redirect.searchParams.set('iss', faults.wrongAuthorizationIssuer ? 'https://other.example' : issuerUrl)
    if (approved) {
      const code = randomId()
      authorizationCodes.set(code, { request, configurationId })
      redirect.searchParams.set('code', code)
    } else {
      redirect.searchParams.set('error', 'access_denied')
      redirect.searchParams.set('error_description', 'The user cancelled')
    }
    return redirect.href
  }

  const app = new Hono()
    .onError((error, c) => {
      if (error instanceof Refusal) return error.respond(c)
      console.error(error)
      return c.text('Internal Server Error', 500)
    })
    // The well-known path goes between the host and the path of the issuer
    .get('/.well-known/openid-credential-issuer/issuer', async (c) => {
      const metadata = {
        credential_issuer: issuerUrl,
        ...(settings.otherAuthorizationServer ? { authorization_servers: [`${baseUrl}/other`, issuerUrl] } : {}),
        credential_endpoint: `${issuerUrl}/credential`,
        nonce_endpoint: `${issuerUrl}/nonce`,
        notification_endpoint: `${issuerUrl}/notification`,
        deferred_credential_endpoint: `${issuerUrl}/deferred`,
        ...(settings.encryption === 'none'
          ? {}
          : {
              credential_request_encryption: {
                jwks: { keys: [{ ...encryptionKey.publicJwk, use: 'enc', alg: 'ECDH-ES' }] },
                enc_values_supported: ['A256GCM'],
                encryption_required: settings.encryption === 'required',
              },
              credential_response_encryption: {
                alg_values_supported: ['ECDH-ES'],
                enc_values_supported: ['A128GCM'],
                encryption_required: settings.encryption === 'required',
              },
            }),
        display: [{ name: 'Test PID Issuer', locale: 'en' }],
        ...(batchSize > 1 ? { batch_credential_issuance: { batch_size: batchSize } } : {}),
        credential_configurations_supported: {
          pid: {
            ...(settings.scopes ? { scope: 'pid' } : {}),
            format: 'dc+sd-jwt',
            vct: VCT,
            credential_signing_alg_values_supported: ['ES256'],
            ...(settings.keyBinding
              ? {
                  cryptographic_binding_methods_supported: ['jwk'],
                  proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
                }
              : {}),
            credential_metadata: {
              display: [
                { name: 'Test PID', locale: 'en', background_color: '#1d4ed8', logo: { uri: `${issuerUrl}/logo.png` } },
                { name: 'Test-PID', locale: 'de-DE', background_color: 'url(https://evil.example)' },
              ],
              claims: [
                {
                  path: ['given_name'],
                  display: [
                    { name: 'First name', locale: 'en' },
                    { name: 'Vorname', locale: 'de' },
                  ],
                },
                { path: ['birthdate'] },
              ],
            },
          },
          'pid-unbound': {
            ...(settings.scopes ? { scope: 'pid-unbound' } : {}),
            format: 'dc+sd-jwt',
            vct: VCT,
            credential_signing_alg_values_supported: ['ES256'],
            credential_metadata: {
              display: [{ name: 'Test PID (without a key)', locale: 'en', background_color: '#7c2d12' }],
              claims: [{ path: ['given_name'] }, { path: ['birthdate'] }],
            },
          },
          'pid-attested': {
            ...(settings.scopes ? { scope: 'pid-attested' } : {}),
            format: 'dc+sd-jwt',
            vct: VCT,
            cryptographic_binding_methods_supported: ['jwk'],
            credential_signing_alg_values_supported: ['ES256'],
            proof_types_supported: {
              jwt: {
                proof_signing_alg_values_supported: ['ES256'],
                key_attestations_required: KEY_ATTESTATIONS_REQUIRED,
              },
            },
            credential_metadata: { display: [{ name: 'Test PID (attested)', locale: 'en' }] },
          },
          'pid-attestation-proof': {
            ...(settings.scopes ? { scope: 'pid-attestation-proof' } : {}),
            format: 'mso_mdoc',
            doctype: MDOC_PID,
            cryptographic_binding_methods_supported: ['cose_key'],
            credential_signing_alg_values_supported: [-7],
            proof_types_supported: {
              attestation: {
                proof_signing_alg_values_supported: ['ES256'],
                key_attestations_required: KEY_ATTESTATIONS_REQUIRED,
              },
            },
            credential_metadata: { display: [{ name: 'Test PID (mdoc, attested)', locale: 'en' }] },
          },
          'pid-mdoc': {
            ...(settings.scopes ? { scope: 'pid-mdoc' } : {}),
            format: 'mso_mdoc',
            doctype: MDOC_PID,
            credential_signing_alg_values_supported: [-7],
            ...(settings.keyBinding
              ? {
                  cryptographic_binding_methods_supported: ['cose_key'],
                  proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
                }
              : {}),
            credential_metadata: { display: [{ name: 'Test PID (mdoc)', locale: 'en' }] },
          },
          // Without a name or a look, as the type metadata has them
          card: {
            ...(settings.scopes ? { scope: 'card' } : {}),
            format: 'dc+sd-jwt',
            vct: card.vct,
            cryptographic_binding_methods_supported: ['jwk'],
            credential_signing_alg_values_supported: ['ES256'],
            proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
          },
          ...(settings.unknownFormat
            ? {
                'pid-unknown': {
                  format: 'unknown',
                  cryptographic_binding_methods_supported: ['jwk'],
                  credential_metadata: { display: [{ name: 'Test PID (unknown)', locale: 'en' }] },
                },
              }
            : {}),
        },
        issuer_info: [await trust.registrationCertificate('Registered Issuer', 'issuer')],
      }
      if (!settings.identifyIssuer || !c.req.header('Accept')?.includes('application/jwt')) return c.json(metadata)

      const jwt = await new SignJWT(metadata)
        .setProtectedHeader({ alg: 'ES256', typ: 'openidvci-issuer-metadata+jwt', x5c: [metadataCertificate] })
        .setSubject(issuerUrl)
        .setIssuedAt()
        .sign(metadataKey.privateKey)
      return c.body(jwt, 200, { 'Content-Type': 'application/jwt' })
    })
    .get('/trust/:file{(pid|access|registration)\\.jwt}', async (c) =>
      c.body(await trust.trustList(c.req.param('file').replace('.jwt', '') as TrustListId), 200, {
        'Content-Type': 'application/jwt',
      })
    )
    .get('/registrar/status-list', async (c) =>
      c.body(await trust.statusList(), 200, { 'Content-Type': 'application/statuslist+jwt' })
    )
    .get('/issuer/status-list', async (c) => {
      // The list is also there while the wallet provider is down
      if (settings.recheckWallets) {
        await recheckWallets().catch((error: Error) =>
          console.warn(`The wallets could not be checked: ${error.message}`)
        )
      }
      const list = await trust.credentialStatusList(issued.length, revoked)
      return c.body(list, 200, { 'Content-Type': 'application/statuslist+jwt' })
    })
    // For the wallet to pick from
    .get('/catalog.json', (c) =>
      c.json({
        name: 'Test issuer',
        credentials: ['pid', 'pid-mdoc', 'pid-unbound'].map((configurationId) => ({
          issuer: issuerUrl,
          configurationId,
        })),
      })
    )
    .get('/issuer/types/:name', (c) => {
      const metadata = card.read(c.req.param('name'))
      return metadata ? c.body(metadata, 200, { 'Content-Type': 'application/json' }) : c.notFound()
    })
    .get('/issuer/logo.png', (c) => c.body(LOGO, 200, { 'Content-Type': 'image/png' }))
    .get('/.well-known/oauth-authorization-server/issuer', (c) =>
      c.json({
        issuer: issuerUrl,
        token_endpoint: `${issuerUrl}/token`,
        response_types_supported: ['code'],
        grant_types_supported: [
          'refresh_token',
          PRE_AUTHORIZED_CODE_GRANT,
          ...(settings.signIn ? ['authorization_code'] : []),
        ],
        ...(settings.signIn ? { authorization_endpoint: `${issuerUrl}/authorize` } : {}),
        ...(settings.pushedAuthorizationRequests
          ? { pushed_authorization_request_endpoint: `${issuerUrl}/par`, require_pushed_authorization_requests: true }
          : {}),
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
        dpop_signing_alg_values_supported: ['ES256'],
        token_endpoint_auth_methods_supported: [
          settings.walletAttestationMethod,
          ...(settings.requireWalletAttestation ? [] : ['none']),
        ],
        client_attestation_signing_alg_values_supported: ['ES256'],
        client_attestation_pop_signing_alg_values_supported: ['ES256'],
        ...(settings.challengeEndpoint ? { challenge_endpoint: `${issuerUrl}/challenge` } : {}),
      })
    )
    .get('/.well-known/oauth-authorization-server/other', (c) =>
      c.json({
        issuer: `${baseUrl}/other`,
        token_endpoint: `${baseUrl}/other/token`,
        grant_types_supported: [PRE_AUTHORIZED_CODE_GRANT],
      })
    )
    .get('/.well-known/jwt-vc-issuer/issuer', (c) =>
      c.json({ issuer: issuerUrl, jwks: { keys: [issuerKey.publicJwk] } })
    )
    .post('/issuer/challenge', (c) => c.json({ attestation_challenge: createChallenge() }))
    .post('/issuer/par', async (c) => {
      const jkt = await authenticateWallet(c, `${issuerUrl}/par`)
      if (typeof jkt !== 'string') return jkt
      const request = { ...((await c.req.parseBody()) as Record<string, string>), dpop_jkt: jkt }
      try {
        checkAuthorizationRequest(request)
      } catch (error) {
        return c.json({ error: 'invalid_request', error_description: (error as Error).message }, 400)
      }
      const requestUri = `urn:ietf:params:oauth:request_uri:${randomId()}`
      authorizationRequests.set(requestUri, request)
      return c.json({ request_uri: requestUri, expires_in: 60 }, 201)
    })
    // The page where the user signs in. There is one user, so there is nothing to fill in
    .get('/issuer/authorize', (c) => {
      let requestUri = c.req.query('request_uri')
      if (settings.pushedAuthorizationRequests) {
        if (authorizationRequests.get(requestUri ?? '')?.client_id !== c.req.query('client_id')) {
          return c.text('Unknown request', 400)
        }
      } else {
        const request = c.req.query() as Record<string, string>
        checkAuthorizationRequest(request)
        requestUri = randomId()
        authorizationRequests.set(requestUri, request)
      }
      if (settings.presentationDuringIssuance) {
        const { id, url } = createPresentationRequest({ signed: true })
        Object.assign(sessions.get(id) ?? {}, { authorization: requestUri })
        return c.html(html`<!doctype html><title>Test PID Issuer</title><a href="${url}">Open your wallet</a>`)
      }
      return c.html(html`<!doctype html>
        <html lang="en">
          <meta name="viewport" content="width=device-width" />
          <title>Test PID Issuer</title>
          <body style="font: 1.1rem system-ui; max-width: 24rem; margin: 3rem auto; padding: 0 1rem">
            <h1>Test PID Issuer</h1>
            <p>Give the wallet a PID of Erika Mustermann?</p>
            <form method="post">
              <input type="hidden" name="request" value="${requestUri}" />
              <button name="action" value="approve">Sign in as Erika</button>
              <button name="action" value="cancel">Cancel</button>
            </form>
          </body>
        </html>`)
    })
    .post('/issuer/authorize', async (c) => {
      const form = (await c.req.parseBody()) as Record<string, string>
      const redirect = finishAuthorization(form.request, form.action === 'approve')
      return redirect ? c.redirect(redirect) : c.text('Unknown request', 400)
    })
    .get('/issuer/continue/:id', (c) => {
      const session = sessions.get(c.req.param('id'))
      const redirect = finishAuthorization(session?.authorization, session?.outcome.status === 'verified')
      return redirect ? c.redirect(redirect) : c.text('Unknown request', 400)
    })
    .post('/issuer/token', async (c) => {
      const form = (await c.req.parseBody()) as Record<string, string>
      const code = form['pre-authorized_code'] ?? form.code ?? ''
      const jkt = await authenticateWallet(c, `${issuerUrl}/token`)
      if (typeof jkt !== 'string') return jkt
      const accessToken = randomId()
      const createRefreshToken = (grant: { jkt: string; configurationId: ConfigurationId; identifier?: string }) => {
        if (!settings.refreshTokens) return {}
        const refreshToken = randomId()
        refreshTokens.set(refreshToken, grant)
        return { refresh_token: refreshToken }
      }

      if (form.grant_type === 'refresh_token') {
        const grant = refreshTokens.get(form.refresh_token ?? '')
        if (!settings.refreshTokens || grant?.jkt !== jkt) return c.json({ error: 'invalid_grant' }, 400)
        // Each can be used once
        refreshTokens.delete(form.refresh_token ?? '')
        accessTokens.set(accessToken, grant)
        return c.json({ access_token: accessToken, token_type: 'DPoP', expires_in: 300, ...createRefreshToken(grant) })
      }

      if (form.grant_type === 'authorization_code') {
        const grant = authorizationCodes.get(code)
        // A code can be used once, also when the request is wrong
        authorizationCodes.delete(code)
        if (
          !grant ||
          grant.request.dpop_jkt !== jkt ||
          grant.request.redirect_uri !== form.redirect_uri ||
          (grant.request.code_challenge !== (await sha256(form.code_verifier ?? '')) && !settings.careless)
        ) {
          return c.json({ error: 'invalid_grant' }, 400)
        }
        const { configurationId } = grant
        const identifier = settings.scopes ? undefined : randomId()
        accessTokens.set(accessToken, { jkt, configurationId, identifier })
        return c.json({
          access_token: accessToken,
          token_type: 'DPoP',
          expires_in: 300,
          ...createRefreshToken({ jkt, configurationId, identifier }),
          ...(identifier
            ? {
                authorization_details: [
                  {
                    type: 'openid_credential',
                    credential_configuration_id: configurationId,
                    credential_identifiers: [identifier],
                  },
                ],
              }
            : {}),
        })
      }

      const grant = codes.get(code)
      if (form.grant_type !== PRE_AUTHORIZED_CODE_GRANT || !grant || grant.txCode !== form.tx_code) {
        return c.json({ error: 'invalid_grant' }, 400)
      }
      codes.delete(code)
      const { configurationId, deferSeconds } = grant
      accessTokens.set(accessToken, { jkt, configurationId, deferSeconds })
      return c.json({
        access_token: accessToken,
        token_type: 'DPoP',
        expires_in: 300,
        ...createRefreshToken({ jkt, configurationId }),
      })
    })
    .post('/issuer/nonce', (c) => {
      const nonce = randomId()
      nonces.add(nonce)
      return c.json({ c_nonce: nonce }, 200, { 'Cache-Control': 'no-store' })
    })
    .post('/issuer/credential', async (c) => {
      const accessToken = c.req.header('Authorization')?.replace(/^DPoP /, '') ?? ''
      const jkt = await verifyDpop(c.req.header('DPoP'), 'POST', `${issuerUrl}/credential`, accessToken)
      const token = accessTokens.get(accessToken)
      if (token?.jkt !== jkt) return c.json({ error: 'invalid_token' }, 401)

      const { request, respond, error } = await readCredentialRequest<{
        credential_configuration_id?: string
        credential_identifier?: string
        proofs?: { jwt?: string[]; attestation?: string[] }
      }>(c)
      if (error) return c.json({ error }, 400)
      const unbound = isUnbound(token.configurationId)
      const attestationProof = token.configurationId === 'pid-attestation-proof'
      const proofs = (attestationProof ? request.proofs?.attestation : request.proofs?.jwt) ?? []
      if (
        (token.identifier
          ? request.credential_identifier !== token.identifier || request.credential_configuration_id
          : request.credential_configuration_id !== token.configurationId) ||
        (unbound ? request.proofs !== undefined : !proofs.length) ||
        proofs.length > batchSize
      ) {
        return c.json({ error: 'invalid_credential_request' }, 400)
      }

      const { deferSeconds = settings.deferSeconds } = token
      if (deferSeconds !== undefined && settings.deferOneByOne && proofs.length > 1) {
        return c.json({ error: 'invalid_proof', error_description: 'Exactly one key proof is required' }, 400)
      }

      const usedNonces = new Set<string>()
      const ofWallet = walletStatuses.get(jkt) ?? []
      const credentials = unbound ? [{ credential: await issue(ofWallet) }] : []
      for (const proof of proofs) {
        const { keys, nonce, status } = await refuseWith('invalid_proof', 400, async () => {
          const proven = await verifyKeyProof(proof, token.configurationId)
          if (proven.nonce === undefined && !settings.careless) throw new Error('The proof has no nonce')
          return proven
        })
        if (!nonces.has(String(nonce)) && !settings.careless) return c.json({ error: 'invalid_nonce' }, 400)
        usedNonces.add(String(nonce))
        const ofCredential = [...ofWallet, ...(status ? [status] : [])]
        for (const key of keys) {
          credentials.push({
            credential:
              attestationProof || token.configurationId === 'pid-mdoc'
                ? await mdocIssuer.issue(
                    faults.bindToWrongKey ? issuerKey.publicJwk : key,
                    createStatus(ofCredential),
                    faults
                  )
                : await issue(ofCredential, key, token.configurationId),
          })
        }
      }
      // Nothing says that they are in the order of the keys
      credentials.reverse()
      for (const nonce of usedNonces) nonces.delete(nonce)
      if (deferSeconds !== undefined) {
        const id = randomId()
        transactions.set(id, { jkt, readyAt: Date.now() + deferSeconds * 1000, credentials })
        return respond({ transaction_id: id, interval: DEFERRAL_INTERVAL }, 202)
      }
      const notificationId = randomId()
      notificationIds.set(notificationId, accessToken)
      return respond({ credentials, notification_id: notificationId })
    })
    .post('/issuer/deferred', async (c) => {
      const accessToken = c.req.header('Authorization')?.replace(/^DPoP /, '') ?? ''
      const jkt = await verifyDpop(c.req.header('DPoP'), 'POST', `${issuerUrl}/deferred`, accessToken)
      if (accessTokens.get(accessToken)?.jkt !== jkt) return c.json({ error: 'invalid_token' }, 401)

      const { request, respond, error } = await readCredentialRequest<{ transaction_id?: string }>(c)
      if (error) return c.json({ error }, 400)
      const id = request.transaction_id ?? ''
      const transaction = transactions.get(id)
      if (transaction?.jkt !== jkt) return c.json({ error: 'invalid_transaction_id' }, 400)
      if (transaction.denied) {
        return c.json({ error: 'credential_request_denied', error_description: 'You are not entitled to it' }, 400)
      }
      if (transaction.readyAt > Date.now()) return respond({ transaction_id: id, interval: DEFERRAL_INTERVAL }, 202)
      transactions.delete(id)
      const notificationId = randomId()
      notificationIds.set(notificationId, accessToken)
      return respond({ credentials: transaction.credentials, notification_id: notificationId })
    })
    .post('/issuer/notification', async (c) => {
      const accessToken = c.req.header('Authorization')?.replace(/^DPoP /, '') ?? ''
      const jkt = await verifyDpop(c.req.header('DPoP'), 'POST', `${issuerUrl}/notification`, accessToken)
      if (accessTokens.get(accessToken)?.jkt !== jkt) return c.json({ error: 'invalid_token' }, 401)

      const { notification_id: id, event, event_description } = await c.req.json<Record<string, string>>()
      if (!id || notificationIds.get(id) !== accessToken || faults.rejectNotifications) {
        return c.json({ error: 'invalid_notification_id' }, 400)
      }
      if (
        !['credential_accepted', 'credential_failure', 'credential_deleted'].includes(String(event)) ||
        !/^[\x20\x21\x23-\x5b\x5d-\x7e]*$/.test(event_description ?? '')
      ) {
        return c.json({ error: 'invalid_notification_request' }, 400)
      }
      notifications.push({ event: String(event), ...(event_description ? { event_description } : {}) })
      return c.body(null, 204)
    })
    .get('/verifier/request/:id', async (c) => {
      const entry = requestObjects.get(c.req.param('id'))
      if (!entry) return c.notFound()
      if (entry.post) return c.json({ error: 'invalid_request' }, 405)
      requestObjects.delete(c.req.param('id'))
      const params = { ...entry.params, ...(faults.walletNonce === 'wrong' ? { wallet_nonce: randomId() } : {}) }
      return c.body(await signRequest(params), 200, { 'Content-Type': 'application/oauth-authz-req+jwt' })
    })
    .post('/verifier/request/:id', async (c) => {
      const entry = requestObjects.get(c.req.param('id'))
      if (!entry?.post) return c.notFound()
      requestObjects.delete(c.req.param('id'))
      let nonce: string
      try {
        nonce = readWalletRequest(c.req.header('Content-Type'), await c.req.text(), entry.params)
      } catch (error) {
        return c.json({ error: 'invalid_request', error_description: (error as Error).message }, 400)
      }
      const params =
        faults.walletNonce === 'none'
          ? entry.params
          : { ...entry.params, wallet_nonce: faults.walletNonce === 'wrong' ? randomId() : nonce }
      return c.body(await signRequest(params), 200, { 'Content-Type': 'application/oauth-authz-req+jwt' })
    })
    .post('/verifier/response/:id', async (c) => {
      const session = sessions.get(c.req.param('id'))
      if (session?.outcome.status !== 'pending') return c.json({ error: 'invalid_request' }, 400)

      const response = (await c.req.parseBody()) as Record<string, unknown>
      try {
        if (typeof response.error === 'string') {
          session.outcome = { status: 'declined', error: response.error }
          return c.json({})
        }
        session.outcome = await verifyResponse(response, session, c.req.param('id'))
        const next = session.authorization ? `${issuerUrl}/continue` : `${baseUrl}/verifier/result`
        return c.json({ redirect_uri: `${next}/${c.req.param('id')}` })
      } catch (error) {
        session.outcome = { status: 'invalid', error: error instanceof Error ? error.message : String(error) }
        if (session.careless) return c.json({})
        return c.json({ error: 'invalid_request', error_description: 'This is not what I asked for' }, 400)
      }
    })
    .get('/verifier/result/:id', (c) => c.json(outcome(c.req.param('id'))))

  const outcome = (id: string): PresentationOutcome => sessions.get(id)?.outcome ?? { status: 'pending' }

  function createOfferObject(options: OfferOptions) {
    const { txCode, configurationId = 'pid', grant = 'pre-authorized_code', deferSeconds } = options
    const code = randomId()
    if (grant === 'pre-authorized_code') codes.set(code, { txCode, configurationId, deferSeconds })
    if (grant === 'authorization_code') issuerStates.add(code)
    const grants = {
      'pre-authorized_code': {
        [PRE_AUTHORIZED_CODE_GRANT]: {
          'pre-authorized_code': code,
          ...(txCode ? { tx_code: { input_mode: 'numeric', length: txCode.length } } : {}),
        },
      },
      authorization_code: { authorization_code: { issuer_state: code } },
      none: undefined,
    }
    return {
      credential_issuer: issuerUrl,
      credential_configuration_ids: [configurationId],
      grants: grants[grant],
    }
  }

  const createOffer = (options: OfferOptions = {}): string =>
    `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify(createOfferObject(options)))}`

  /** What a website passes to `navigator.credentials.create`. */
  const createDcApiOffer = (options: OfferOptions = {}) => ({
    protocol: 'openid4vci-v1',
    data: createOfferObject(options),
  })

  const clientMetadata = {
    client_name: 'Test Verifier',
    vp_formats_supported: {
      'dc+sd-jwt': { 'sd-jwt_alg_values': ['ES256'], 'kb-jwt_alg_values': ['ES256'] },
      mso_mdoc: { issuerauth_alg_values: [-7], deviceauth_alg_values: [-7] },
    },
    jwks: { keys: [{ ...encryptionKey.publicJwk, use: 'enc', alg: 'ECDH-ES' }] },
    encrypted_response_enc_values_supported: ['A256GCM'],
  }

  function createPresentationRequest(options: PresentationRequestOptions = {}): { id: string; url: string } {
    const { dcqlQuery = DEFAULT_DCQL_QUERY, responseMode = 'direct_post.jwt', extraParams = {}, signed } = options
    const { post = false, careless } = options
    const transactionData = options.transactionData?.map((entry) => encode(entry))
    const id = randomId()
    const nonce = randomId()
    const responseUri = `${baseUrl}/verifier/response/${id}`
    const clientId = signed ? `x509_san_dns:${new URL(baseUrl).hostname}` : `redirect_uri:${responseUri}`
    sessions.set(id, {
      nonce,
      dcqlQuery: dcqlQuery as DcqlQuery,
      clientId,
      responseUri,
      encrypted: responseMode === 'direct_post.jwt',
      responseMode,
      transactionData,
      outcome: { status: 'pending' },
      careless,
    })

    const params = {
      client_id: clientId,
      response_type: 'vp_token',
      response_mode: responseMode,
      response_uri: responseUri,
      nonce,
      state: id,
      dcql_query: dcqlQuery,
      client_metadata: clientMetadata,
      ...(transactionData && { transaction_data: transactionData }),
      ...extraParams,
    }
    if (signed) {
      requestObjects.set(id, { params, post })
      const query = new URLSearchParams({
        client_id: clientId,
        request_uri: `${baseUrl}/verifier/request/${id}`,
        ...(post ? { request_uri_method: 'post' } : {}),
      })
      return { id, url: `openid4vp://?${query}` }
    }
    const query = new URLSearchParams(
      Object.entries(params).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)])
    )
    return { id, url: `openid4vp://?${query}` }
  }

  /** What a website passes to the Digital Credentials API. The response goes to `completeDcApi`. */
  async function createDcApiRequest(options: DcApiRequestOptions = {}) {
    const { dcqlQuery = DEFAULT_DCQL_QUERY, responseMode = 'dc_api.jwt', extraParams = {}, signed } = options
    const transactionData = options.transactionData?.map((entry) => encode(entry))
    const { origin = new URL(baseUrl).origin } = options
    const id = randomId()
    const nonce = randomId()
    sessions.set(id, {
      nonce,
      dcqlQuery: dcqlQuery as DcqlQuery,
      clientId: `origin:${origin}`,
      responseUri: '',
      origin,
      encrypted: responseMode === 'dc_api.jwt',
      responseMode,
      transactionData,
      outcome: { status: 'pending' },
    })
    const params = {
      response_type: 'vp_token',
      response_mode: responseMode,
      nonce,
      dcql_query: dcqlQuery,
      client_metadata: clientMetadata,
      ...(transactionData && { transaction_data: transactionData }),
      ...extraParams,
    }
    if (!signed) return { id, request: { protocol: 'openid4vp-v1-unsigned', data: params } }
    const clientId = `x509_san_dns:${new URL(baseUrl).hostname}`
    const request = await signRequest({ client_id: clientId, expected_origins: [origin], ...params })
    return { id, request: { protocol: 'openid4vp-v1-signed', data: { request } } }
  }

  /** The same with the protocol `org-iso-mdoc`. */
  async function createIsoMdocDcApiRequest({ signed, ...options }: IsoMdocOptions = {}) {
    const { origin = new URL(baseUrl).origin, documents = [{}] } = options
    const reader = faults.invalidRequestSignature ? { ...readers.verifier, privateKey: wrongKey } : readers.verifier
    const { session, data } = await createIsoMdocRequest({
      version: signed === 'all' ? '1.1' : '1.0',
      ...options,
      origin,
      documents: signed === 'each' ? documents.map((document) => ({ reader, ...document })) : documents,
      readerOfAll: signed === 'all' ? reader : undefined,
    })
    const id = randomId()
    isoMdocSessions.set(id, session)
    return { id, request: { protocol: 'org-iso-mdoc', data } }
  }

  async function completeIsoMdoc(session: IsoMdocSession, data: Record<string, unknown>): Promise<PresentationOutcome> {
    const documents = await verifyIsoMdocResponse(data, session, mdocIssuer)
    const presentations = documents.map((document, index) => ({ id: `document-${index + 1}`, ...document }))
    const [first] = presentations
    if (!first) throw new Error('No presentation')
    const { id: _, ...result } = first
    return { status: 'verified', encrypted: true, presentations, ...result }
  }

  async function completeDcApi(id: string, data: Record<string, unknown>): Promise<PresentationOutcome> {
    const isoMdocSession = isoMdocSessions.get(id)
    if (isoMdocSession) {
      isoMdocSessions.delete(id)
      return completeIsoMdoc(isoMdocSession, data).catch((error: Error) => ({
        status: 'invalid',
        error: error.message,
      }))
    }
    const session = sessions.get(id)
    if (session?.outcome.status !== 'pending') throw new Error('Unknown session')
    session.outcome = await verifyResponse(data, session).catch((error: Error) => ({
      status: 'invalid',
      error: error.message,
    }))
    return session.outcome
  }

  /** What a user does on the page of the issuer. Returns the URL they are redirected to. */
  async function signIn(url: string, action: 'approve' | 'cancel' = 'approve'): Promise<string> {
    const page = await (await app.request(url)).text()
    const request = page.match(/name="request" value="([^"]+)"/)?.[1]
    if (!request) throw new Error(`No sign-in page: ${page}`)
    const response = await app.request('/issuer/authorize', {
      method: 'POST',
      body: new URLSearchParams({ request, action }),
    })
    return response.headers.get('Location') ?? ''
  }

  return {
    app,
    signIn,
    createOffer,
    createDcApiOffer,
    createPresentationRequest,
    createDcApiRequest,
    createIsoMdocDcApiRequest,
    readers,
    completeDcApi,
    outcome,
    faults,
    /** What the wallet told the issuer about the credentials it issued. */
    notifications,
    credentialRequests,
    card,
    walletMetadata,
    /** Makes the deferred credentials ready, or refuses them. */
    finishDeferred({ denied = false } = {}) {
      for (const transaction of transactions.values()) Object.assign(transaction, { readyAt: 0, denied })
    },
    expireAccessTokens: () => accessTokens.clear(),
    recheckWallets,
    settings,
    attestations,
    trustListUrls: trust.trustListUrls,
    /** The authorities behind the parties, for example to ask only for credentials of one of them. */
    authorities,
  }
}

async function keyPair(kid: string, alg = 'ES256') {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true })
  return { publicKey, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid } }
}

async function verifyWithEmbeddedJwk(jwt: string, typ: string, options: { audience?: string } = {}) {
  let key: JWK | undefined
  const { payload, protectedHeader } = await jwtVerify(
    jwt,
    async (header) => {
      key = header.jwk as JWK
      return (await importJWK(key, header.alg)) as CryptoKey
    },
    { typ, maxTokenAge: '1m', ...options }
  )
  if (!key || 'd' in key) throw new Error('The JWT has no public key')
  return { payload, key, header: protectedHeader }
}
