import {
  type AuthorizationServerMetadata,
  authorizationCodeGrantIdentifier,
  type CallbackContext,
  clientAuthenticationClientAttestationJwt,
  Oauth2Client,
  Oauth2ClientErrorResponseError,
  preAuthorizedCodeGrantIdentifier,
} from '@openid4vc/oauth2'
import {
  type CredentialConfigurationSupported,
  type CredentialOfferObject,
  type IssuerMetadataResult,
  Openid4vciClient,
} from '@openid4vc/openid4vci'
import { checkProvidedAttestations, type OfferedCredentialConfiguration } from '@owf/eudi-registration-certificate'
import { findPresentationRequest } from './authorization-page.ts'
import { type createCallbacks, randomId, signerFor, type WalletFetch } from './callbacks.ts'
import { inLanguage, readClaimLabels, readDisplay } from './display.ts'
import { WalletError, withErrorCode } from './error.ts'
import type { CredentialFormats, IssuedCredential } from './format.ts'
import { checkRegistration, registeredName } from './registration.ts'
import type {
  CredentialCopy,
  CredentialFormatId,
  KeyRef,
  KeyStore,
  PendingRequest,
  RefreshGrant,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletProvider,
  WalletStorage,
} from './types.ts'

type OfferRequest = Extract<PendingRequest, { type: 'offer' }>
type AuthorizationRequest = Extract<PendingRequest, { type: 'authorization' }>
type AccessToken = Awaited<ReturnType<Openid4vciClient['retrievePreAuthorizedCodeAccessTokenFromOffer']>>
/** What came of one credential request. */
type Received = { token: AccessToken; notificationId?: string; credential?: StoredCredential }
type Offer = Pick<OfferRequest, 'offer' | 'issuerMetadata' | 'view'>

/** How many copies of a credential are requested when the issuer supports batches. */
const BATCH_SIZE = 5

/** The `vct` with its national variants, and the doctype. */
const PID_TYPES = /^(urn:eudi:pid:.+|eu\.europa\.ec\.eudi\.pid\.1)$/

/** The formats of OpenID4VCI. `vc+sd-jwt` is the former name of `dc+sd-jwt`. */
const FORMATS: Record<string, CredentialFormatId> = {
  'dc+sd-jwt': 'dc+sd-jwt',
  'vc+sd-jwt': 'dc+sd-jwt',
  mso_mdoc: 'mso_mdoc',
}

/** The user interface around it is in English. */
const LANGUAGES = ['en']

const displayName = (display: unknown): string | undefined => {
  const name = Array.isArray(display) ? inLanguage(display, LANGUAGES)?.name : undefined
  return typeof name === 'string' ? name : undefined
}

export class IssuanceFlow {
  private readonly options: {
    client: Openid4vciClient
    callbacks: ReturnType<typeof createCallbacks>
    clientId: string
    crypto: WalletCrypto
    formats: CredentialFormats
    keys: KeyStore
    provider?: WalletProvider
    redirectUri?: string
    storage: WalletStorage
    trust: TrustPolicy
  }

  constructor(options: IssuanceFlow['options']) {
    this.options = options
  }

  async receive(input: string, base: { id: string; createdAt: number }): Promise<OfferRequest> {
    const { client, trust } = this.options
    const { offer, issuerMetadata } = await withErrorCode(
      'invalid_request',
      'The credential offer is not valid',
      async () => {
        const offer = await client.resolveCredentialOffer(input)
        // Without grants the wallet can use any that the issuer supports, which `Openid4vciClient` doesn't know
        if (Object.keys(offer.grants ?? {}).length === 0) offer.grants = { [authorizationCodeGrantIdentifier]: {} }
        return { offer, issuerMetadata: await client.resolveIssuerMetadata(offer.credential_issuer) }
      }
    )

    const grant = offer.grants?.[preAuthorizedCodeGrantIdentifier]
    const authorizationServer = authorizationServerFor({ offer, issuerMetadata })
    // The pre-authorized code is preferred, as the user already signed in for it
    const signIn = grant ? undefined : { host: this.authorizationHost(offer, authorizationServer) }

    const configurations = offer.credential_configuration_ids.map((configurationId) => ({
      configurationId,
      configuration: supportedConfiguration(issuerMetadata, configurationId),
    }))
    for (const { configurationId, configuration } of configurations) {
      // Without these the issuer says that it does not bind the credential to a key, and anyone with a copy could use it
      if (!configuration.cryptographic_binding_methods_supported && !configuration.proof_types_supported) {
        const name = configurationName(configurationId, configuration)
        throw new WalletError('unsupported', `'${name}' is not bound to a key of the wallet, so it is not accepted`)
      }
    }
    if (!this.options.provider && configurations.some(({ configuration }) => keyProof(configuration).attestation)) {
      throw new WalletError('unsupported', 'The issuer requires a key attestation, and this wallet has no provider')
    }

    const identifier = offer.credential_issuer
    const { credentialIssuer, signedCredentialIssuer } = issuerMetadata
    const signer = signedCredentialIssuer?.signer
    const x5c = signer?.method === 'x5c' ? signer.x5c : undefined
    const trustResult = await trust.evaluate({ role: 'access', x5c })
    const registration = await checkRegistration({
      info: credentialIssuer.issuer_info,
      x5c,
      findUnregistered: ({ provides_attestations }) =>
        checkProvidedAttestations(
          Object.fromEntries(
            configurations.map(({ configurationId, configuration }) => [
              configurationId,
              configuration as OfferedCredentialConfiguration,
            ])
          ),
          provides_attestations
        ).issues,
      trust,
      crypto: this.options.crypto,
      fetch: this.options.callbacks.fetch as WalletFetch,
    })
    return {
      ...base,
      type: 'offer',
      offer,
      issuerMetadata,
      view: {
        type: 'offer',
        id: base.id,
        issuer: {
          identifier,
          name: registeredName(registration) ?? trustResult.name ?? displayName(credentialIssuer.display),
          signed: signer !== undefined,
          trust: trustResult,
          registration,
        },
        credentials: configurations.map(({ configurationId, configuration }) => ({
          configurationId,
          name: configurationName(configurationId, configuration),
          format: FORMATS[String(configuration.format)] as CredentialFormatId,
          display: readDisplay(configurationId, configuration),
          claims: readClaimLabels(configuration),
        })),
        attestations: {
          wallet: this.usesWalletAttestation(authorizationServer),
          keys: configurations.some(({ configuration }) => keyProof(configuration).attestation !== undefined),
        },
        signIn,
        txCode: grant?.tx_code && {
          inputMode: grant.tx_code.input_mode ?? 'numeric',
          length: grant.tx_code.length,
          description: grant.tx_code.description,
        },
      },
    }
  }

  /** Receives the credentials of an offer with a pre-authorized code. */
  async approve(request: OfferRequest, txCode?: string): Promise<StoredCredential[]> {
    return this.receiveCredentials(request, await this.options.keys.create(), async (client, dpop) => {
      try {
        return await client.retrievePreAuthorizedCodeAccessTokenFromOffer({
          credentialOffer: request.offer,
          issuerMetadata: request.issuerMetadata,
          txCode,
          dpop,
        })
      } catch (error) {
        const { error: code, error_description: reason } =
          error instanceof Oauth2ClientErrorResponseError ? error.errorResponse : {}
        if (code !== 'invalid_grant') throw error
        // The same error is for a wrong transaction code and for an offer that can't be used any more
        const message = request.view.txCode
          ? 'The issuer did not accept the code. Check it and try again'
          : 'The offer expired or was already used'
        throw new WalletError('issuer_error', reason ? `${message} (${reason})` : message, { cause: error })
      }
    })
  }

  /**
   * Requests authorization for any other offer. The user then has to sign in at `url`, or approve the presentation that
   * the issuer requests instead.
   */
  async authorize(offer: OfferRequest): Promise<{ request: AuthorizationRequest; url: string; presentation?: string }> {
    const authorization = await this.requestAuthorization(offer)
    const fetch = this.options.callbacks.fetch as WalletFetch
    const presentation = await findPresentationRequest(fetch, authorization.url).catch(() => undefined)
    if (presentation) return { ...authorization, presentation }
    // A pushed request can only be opened once, and that was just done
    if (!new URL(authorization.url).searchParams.has('request_uri')) return authorization
    await this.options.keys.delete(authorization.request.key.keyId)
    return this.requestAuthorization(offer)
  }

  private async requestAuthorization({
    offer,
    issuerMetadata,
    view,
  }: OfferRequest): Promise<{ request: AuthorizationRequest; url: string }> {
    const { clientId, crypto, keys, redirectUri } = this.options
    if (!redirectUri) throw new WalletError('unsupported', 'This wallet has no redirect URI')

    const id = await randomId(crypto)
    const key = await keys.create()
    try {
      return await withErrorCode('issuer_error', 'The issuer did not accept the request', async () => {
        const authorizationServer = authorizationServerFor({ offer, issuerMetadata })
        const client = await this.authenticatedClient(authorizationServer, key)
        const { authorizationRequestUrl: url, pkce } = await client.createAuthorizationRequestUrlFromOffer({
          credentialOffer: offer,
          issuerMetadata,
          clientId,
          redirectUri,
          state: id,
          dpop: this.dpopFor(authorizationServer, key),
          ...requestedCredentials(offer, issuerMetadata),
        })
        return {
          url,
          request: {
            type: 'authorization',
            id,
            createdAt: Date.now(),
            offer,
            issuerMetadata,
            view,
            key,
            pkceCodeVerifier: pkce?.codeVerifier,
            redirectUri,
          },
        }
      })
    } catch (error) {
      await keys.delete(key.keyId)
      throw error
    }
  }

  /** Receives the credentials after the user signed in. `responseUrl` is where the issuer redirected the user to. */
  async complete(request: AuthorizationRequest, responseUrl: string): Promise<StoredCredential[]> {
    const { offer, issuerMetadata, key, pkceCodeVerifier, redirectUri } = request
    return this.receiveCredentials(request, key, (client, dpop) => {
      const response = client.parseAndVerifyAuthorizationResponseRedirectUrl({
        url: responseUrl,
        authorizationServerMetadata: authorizationServerFor(request) as AuthorizationServerMetadata,
      })
      if ('error' in response && response.error) {
        const reason = response.error_description ?? response.error
        throw new WalletError('issuer_error', `The issuer did not give access to the credential: ${reason}`)
      }
      return client.retrieveAuthorizationCodeAccessTokenFromOffer({
        credentialOffer: offer,
        issuerMetadata,
        authorizationCode: response.code as string,
        pkceCodeVerifier,
        redirectUri,
        dpop,
      })
    })
  }

  /** The keys that no credential needs are deleted, also when it fails. */
  private async receiveCredentials(
    { offer, issuerMetadata, view }: Offer,
    instanceKey: KeyRef,
    retrieveToken: (
      client: Openid4vciClient,
      dpop: ReturnType<IssuanceFlow['dpopFor']>
    ) => Promise<AccessToken> | AccessToken
  ): Promise<StoredCredential[]> {
    const { keys, storage } = this.options
    const createdKeys = [instanceKey]
    const createKey = async () => {
      const key = await keys.create()
      createdKeys.push(key)
      return key
    }

    const received: Received[] = []
    const credentials: StoredCredential[] = []
    const saved = new Set<StoredCredential>()
    try {
      await withErrorCode('issuer_error', 'The credential could not be received', async () => {
        const authorizationServer = authorizationServerFor({ offer, issuerMetadata })
        const client = await this.authenticatedClient(authorizationServer, instanceKey)
        const token = await retrieveToken(client, this.dpopFor(authorizationServer, instanceKey))

        for (const granted of grantedCredentials(offer, token)) {
          const response: Received = { token }
          received.push(response)
          const credential = await this.retrieve({
            issuerMetadata,
            issuerName: view.issuer.name,
            ...granted,
            token,
            createKey,
            onResponse: ({ notification_id }) => {
              response.notificationId = notification_id
            },
          })
          const { refresh_token: refreshToken } = token.accessTokenResponse
          response.credential =
            refreshToken && authorizationServer
              ? {
                  ...credential,
                  refresh: {
                    token: refreshToken,
                    authorizationServer: authorizationServer.issuer,
                    ...granted,
                    instanceKey,
                  },
                }
              : credential
          credentials.push(response.credential)
        }
      })
      for (const credential of credentials) {
        await storage.saveCredential(credential)
        saved.add(credential)
      }
      await this.notify(issuerMetadata, received, saved)
      return credentials
    } catch (error) {
      const reason = error instanceof WalletError ? error.message : 'The credential could not be saved'
      await this.notify(issuerMetadata, received, saved, reason)
      throw error
    } finally {
      // After the notifications, which are signed with the instance key
      const used = new Set([...saved].flatMap(keyIdsOf))
      await Promise.all(createdKeys.filter(({ keyId }) => !used.has(keyId)).map(({ keyId }) => keys.delete(keyId)))
    }
  }

  /** Replaces the copies of a credential with new ones, and its data with what the issuer has now. */
  async renew(credential: StoredCredential): Promise<StoredCredential> {
    const { client, keys, storage } = this.options
    const { refresh, id, createdAt, issuerName } = credential
    if (!refresh) throw new WalletError('unsupported', 'The issuer does not let the wallet renew this credential')
    const { configurationId, instanceKey } = refresh

    const issuerMetadata = await withErrorCode('issuer_error', 'The issuer could not be reached', () =>
      client.resolveIssuerMetadata(credential.credentialIssuer)
    )
    const token = await this.refreshAccessToken(refresh, issuerMetadata)
    const refreshToken = token.accessTokenResponse.refresh_token ?? refresh.token
    // At once, as the previous one can be invalid now, even if the rest fails
    for (const other of await storage.listCredentials()) {
      if (other.refresh?.instanceKey.keyId !== instanceKey.keyId || other.refresh.token === refreshToken) continue
      await storage.saveCredential({ ...other, refresh: { ...other.refresh, token: refreshToken } })
    }

    const createdKeys: KeyRef[] = []
    const response: Received = { token }
    const saved = new Set<StoredCredential>()
    try {
      const granted = grantedCredentials({ credential_configuration_ids: [configurationId] }, token)
      const { credentialIdentifier = refresh.credentialIdentifier } =
        granted.find((grant) => grant.credentialIdentifier === refresh.credentialIdentifier) ?? granted[0] ?? {}
      const issued = await withErrorCode('issuer_error', 'The credential could not be renewed', () =>
        this.retrieve({
          issuerMetadata,
          issuerName,
          configurationId,
          credentialIdentifier,
          token,
          createKey: async () => {
            const key = await keys.create()
            createdKeys.push(key)
            return key
          },
          onResponse: ({ notification_id }) => {
            response.notificationId = notification_id
          },
        })
      )
      // The user can have deleted it by now
      const previous = (await storage.listCredentials()).find((credential) => credential.id === id)
      if (!previous) throw new WalletError('request_not_found', 'The credential was deleted')
      const renewed: StoredCredential = {
        ...issued,
        id,
        createdAt,
        renewedAt: Date.now(),
        refresh: { ...refresh, credentialIdentifier, token: refreshToken },
      }
      response.credential = renewed
      await storage.saveCredential(renewed)
      saved.add(renewed)
      await this.notify(issuerMetadata, [response], saved)
      await Promise.all(previous.copies.map(({ keyId }) => keys.delete(keyId)))
      return renewed
    } catch (error) {
      const reason = error instanceof WalletError ? error.message : 'The credential could not be saved'
      if (saved.size === 0) await this.notify(issuerMetadata, [response], saved, reason)
      throw error
    } finally {
      const used = new Set([...saved].flatMap(keyIdsOf))
      await Promise.all(createdKeys.filter(({ keyId }) => !used.has(keyId)).map(({ keyId }) => keys.delete(keyId)))
    }
  }

  private refreshAccessToken(
    { token, authorizationServer: issuer, instanceKey }: RefreshGrant,
    { authorizationServers }: IssuerMetadataResult
  ): Promise<AccessToken> {
    return withErrorCode('issuer_error', 'The credential could not be renewed', async () => {
      const authorizationServer = authorizationServers.find((server) => server.issuer === issuer)
      if (!authorizationServer) throw new Error(`The issuer no longer uses the authorization server '${issuer}'`)
      const callbacks = await this.authenticatedCallbacks(authorizationServer, instanceKey)
      try {
        const response = await new Oauth2Client({ callbacks }).retrieveRefreshTokenAccessToken({
          authorizationServerMetadata: authorizationServer,
          refreshToken: token,
          dpop: this.dpopFor(authorizationServer, instanceKey),
        })
        return { ...response, authorizationServer: issuer }
      } catch (error) {
        const { error: code, error_description: reason } =
          error instanceof Oauth2ClientErrorResponseError ? error.errorResponse : {}
        if (code !== 'invalid_grant') throw error
        const message = 'The issuer does not renew this credential any more. Get it again from the issuer'
        throw new WalletError('issuer_error', reason ? `${message} (${reason})` : message, { cause: error })
      }
    })
  }

  /** Tells the issuer what became of the credentials it issued. That is only a courtesy, so it never fails. */
  private async notify(
    issuerMetadata: IssuerMetadataResult,
    received: Received[],
    saved: Set<StoredCredential>,
    reason?: string
  ): Promise<void> {
    if (!issuerMetadata.credentialIssuer.notification_endpoint) return
    await Promise.allSettled(
      received.map(async ({ notificationId, token, credential }) => {
        if (!notificationId) return
        const accepted = credential !== undefined && saved.has(credential)
        await this.options.client.sendNotification({
          issuerMetadata,
          accessToken: token.accessTokenResponse.access_token,
          dpop: token.dpop,
          notification: {
            notificationId,
            event: accepted ? 'credential_accepted' : 'credential_failure',
            // The only characters that are allowed
            eventDescription: accepted ? undefined : reason?.replace(/[^\x20\x21\x23-\x5b\x5d-\x7e]/g, '?'),
          },
        })
      })
    )
  }

  /** The host of the page where the user signs in. */
  private authorizationHost(offer: CredentialOfferObject, server: AuthorizationServerMetadata | undefined): string {
    if (!offer.grants?.[authorizationCodeGrantIdentifier]) {
      throw new WalletError('unsupported', 'The offer has no pre-authorized code or authorization code grant')
    }
    if (!server?.authorization_endpoint) {
      throw new WalletError('unsupported', 'The issuer has no page to sign in at')
    }
    if (!this.options.redirectUri) throw new WalletError('unsupported', 'This wallet has no redirect URI')
    return new URL(server.authorization_endpoint).host
  }

  /**
   * TS3 requires that the key of the wallet attestation is also the DPoP key. It is only used for one issuance, so that
   * issuers can't recognize the wallet by it.
   */
  private dpopFor(authorizationServer: AuthorizationServerMetadata | undefined, instanceKey: KeyRef) {
    const supported =
      authorizationServer !== undefined &&
      new Oauth2Client(this.options).isDpopSupported({ authorizationServerMetadata: authorizationServer }).supported
    return supported ? { signer: signerFor(instanceKey) } : undefined
  }

  private usesWalletAttestation(authorizationServer: AuthorizationServerMetadata | undefined): boolean {
    if (!this.options.provider || !authorizationServer) return false
    return new Oauth2Client(this.options).isClientAttestationSupported({
      authorizationServerMetadata: authorizationServer,
    }).supported
  }

  private async authenticatedClient(
    ...options: Parameters<IssuanceFlow['authenticatedCallbacks']>
  ): Promise<Openid4vciClient> {
    return new Openid4vciClient({ callbacks: await this.authenticatedCallbacks(...options) })
  }

  /** They send a wallet attestation, when the authorization server supports it. */
  private async authenticatedCallbacks(
    authorizationServer: AuthorizationServerMetadata | undefined,
    instanceKey: KeyRef
  ): Promise<ReturnType<typeof createCallbacks>> {
    const { callbacks, clientId, provider } = this.options
    if (!provider || !authorizationServer || !this.usesWalletAttestation(authorizationServer)) return callbacks

    const challenge = authorizationServer.challenge_endpoint
      ? await new Oauth2Client({ callbacks }).requestClientAttestationChallenge({
          authorizationServerMetadata: authorizationServer,
        })
      : undefined
    const signJws: CallbackContext['signJws'] = (_, input) => callbacks.signJws(signerFor(instanceKey), input)
    return {
      ...callbacks,
      clientAuthentication: clientAuthenticationClientAttestationJwt({
        clientAttestationJwt: await provider.attestWallet({ clientId, publicJwk: instanceKey.publicJwk }),
        challenge: challenge?.challenge,
        callbacks: { generateRandom: callbacks.generateRandom, signJws },
      }),
    }
  }

  /** Proves to the issuer that the wallet has `keys`. */
  private async createProofs(options: {
    issuerMetadata: IssuerMetadataResult
    configurationId: string
    nonce?: string
    keys: KeyRef[]
  }): Promise<{ jwt: [string, ...string[]] } | { attestation: [string] }> {
    const { keys, nonce, ...configuration } = options
    const { client, provider } = this.options
    const { type, attestation } = keyProof(
      supportedConfiguration(configuration.issuerMetadata, configuration.configurationId)
    )

    const keyAttestationJwt =
      attestation &&
      (await provider?.attestKeys({
        publicJwks: keys.map(({ publicJwk }) => publicJwk),
        nonce: type === 'attestation' ? nonce : undefined,
        keyStorage: attestation.key_storage,
        userAuthentication: attestation.user_authentication,
      }))
    if (type === 'attestation') return { attestation: [keyAttestationJwt as string] }

    // The key attestation covers the whole batch, so then only its first key has to sign
    const jwts: string[] = []
    for (const key of keyAttestationJwt ? keys.slice(0, 1) : keys) {
      const { jwt } = await client.createCredentialRequestJwtProof({
        issuerMetadata: configuration.issuerMetadata,
        credentialConfigurationId: configuration.configurationId,
        nonce,
        signer: signerFor(key),
        keyAttestationJwt,
      })
      jwts.push(jwt)
    }
    return { jwt: jwts as [string, ...string[]] }
  }

  private async retrieve(options: {
    issuerMetadata: IssuerMetadataResult
    issuerName?: string
    configurationId: string
    credentialIdentifier?: string
    token: AccessToken
    createKey: () => Promise<KeyRef>
    onResponse: (response: { notification_id?: string }) => void
  }): Promise<StoredCredential> {
    const { issuerMetadata, configurationId, credentialIdentifier, token, createKey } = options
    const { callbacks, client, formats, trust } = this.options
    const { credentialIssuer } = issuerMetadata
    const configuration = supportedConfiguration(issuerMetadata, configurationId)
    const format = FORMATS[String(configuration.format)] as CredentialFormatId

    const nonce = credentialIssuer.nonce_endpoint
      ? (await client.requestNonce({ issuerMetadata })).c_nonce
      : token.accessTokenResponse.c_nonce

    const batchSize = Math.min(credentialIssuer.batch_credential_issuance?.batch_size ?? 1, BATCH_SIZE)
    const unusedKeys: KeyRef[] = []
    for (let index = 0; index < batchSize; index++) unusedKeys.push(await createKey())

    const credentialClient = credentialIdentifier
      ? new Openid4vciClient({ callbacks: { ...callbacks, fetch: withIdentifier(callbacks, credentialIdentifier) } })
      : client
    const { credentialResponse } = await credentialClient.retrieveCredentials({
      issuerMetadata,
      credentialConfigurationId: configurationId,
      accessToken: token.accessTokenResponse.access_token,
      dpop: token.dpop,
      proofs: await this.createProofs({ issuerMetadata, configurationId, nonce, keys: unusedKeys }),
    })
    options.onResponse(credentialResponse)
    const issued =
      credentialResponse.credentials ?? (credentialResponse.credential ? [credentialResponse.credential] : [])
    if (issued.length === 0) throw new WalletError('unsupported', 'Deferred issuance is not supported')

    const copies: CredentialCopy[] = []
    let first: IssuedCredential | undefined
    for (const entry of issued) {
      const encoded = typeof entry === 'object' && 'credential' in entry ? entry.credential : entry
      if (typeof encoded !== 'string') throw new WalletError('issuer_error', 'Unexpected credential in response')
      const verified = await formats[format].verifyIssued(encoded)

      // The order of the credentials is up to the issuer
      const { x, y } = verified.holderJwk ?? {}
      const index = unusedKeys.findIndex(({ publicJwk }) => publicJwk.x === x && publicJwk.y === y)
      const [key] = index < 0 ? [] : unusedKeys.splice(index, 1)
      if (!key) throw new WalletError('issuer_error', 'The credential is not bound to a key it was requested for')
      first ??= verified
      copies.push({ encoded, keyId: key.keyId, uses: 0 })
    }
    if (!first) throw new WalletError('issuer_error', 'The issuer returned no credential')
    const expectedType = format === 'mso_mdoc' ? configuration.doctype : configuration.vct
    if (expectedType !== undefined && expectedType !== first.type) {
      throw new WalletError('issuer_error', `The issuer returned a '${first.type}' instead of a '${expectedType}'`)
    }

    return {
      id: await randomId(this.options.crypto),
      name: configurationName(configurationId, configuration),
      format,
      type: first.type,
      credentialIssuer: credentialIssuer.credential_issuer,
      issuerName: options.issuerName,
      trust: await trust.evaluate({
        role: PID_TYPES.test(first.type) ? 'pid' : 'attestation',
        x5c: first.x5c,
      }),
      claims: first.claims,
      copies,
      createdAt: Date.now(),
      display: readDisplay(configurationId, configuration),
      claimLabels: readClaimLabels(configuration),
    }
  }
}

/** The keys that a credential needs. */
export const keyIdsOf = ({ copies, refresh }: StoredCredential): string[] => [
  ...copies.map(({ keyId }) => keyId),
  ...(refresh ? [refresh.instanceKey.keyId] : []),
]

function authorizationServerFor({
  offer,
  issuerMetadata: { authorizationServers },
}: Pick<Offer, 'offer' | 'issuerMetadata'>) {
  const grant = offer.grants?.[preAuthorizedCodeGrantIdentifier] ?? offer.grants?.[authorizationCodeGrantIdentifier]
  const issuer = grant?.authorization_server
  return issuer ? authorizationServers.find((server) => server.issuer === issuer) : authorizationServers[0]
}

/** What to ask authorization for: by scope, or when a credential has none by its configuration. */
function requestedCredentials(offer: CredentialOfferObject, issuerMetadata: IssuerMetadataResult) {
  const ids = offer.credential_configuration_ids
  const scopes = ids.map((id) => supportedConfiguration(issuerMetadata, id).scope)
  if (scopes.every((scope) => typeof scope === 'string')) return { scope: [...new Set(scopes)].join(' ') }

  const { credential_issuer, authorization_servers } = issuerMetadata.credentialIssuer
  return {
    additionalRequestPayload: {
      authorization_details: ids.map((id) => ({
        type: 'openid_credential',
        credential_configuration_id: id,
        // Tells an authorization server that is used by several issuers which one it is for
        ...(authorization_servers ? { locations: [credential_issuer] } : {}),
      })),
    },
  }
}

/** What the token gives access to. An issuer that returns identifiers only accepts requests with those. */
function grantedCredentials(
  offer: Pick<CredentialOfferObject, 'credential_configuration_ids'>,
  { accessTokenResponse }: AccessToken
): { configurationId: string; credentialIdentifier?: string }[] {
  const details = (accessTokenResponse.authorization_details ?? []) as {
    type?: unknown
    credential_configuration_id?: string
    credential_identifiers?: string[]
  }[]
  const granted = details.flatMap(({ type, credential_configuration_id: id, credential_identifiers }) =>
    type === 'openid_credential' && id && offer.credential_configuration_ids.includes(id)
      ? (credential_identifiers ?? []).map((credentialIdentifier) => ({ configurationId: id, credentialIdentifier }))
      : []
  )
  return granted.length > 0
    ? granted
    : offer.credential_configuration_ids.map((configurationId) => ({ configurationId }))
}

/** Puts a `credential_identifier` in the credential request, as `Openid4vciClient` can't create a request with one. */
function withIdentifier(callbacks: { fetch?: unknown }, credentialIdentifier: string): WalletFetch {
  const fetch = callbacks.fetch as WalletFetch
  return (url, init, ...rest) => {
    const { credential_configuration_id: _, ...request } = JSON.parse(String(init?.body))
    const body = JSON.stringify({ ...request, credential_identifier: credentialIdentifier })
    return fetch(url, { ...init, body }, ...rest)
  }
}

/** How the issuer wants the keys to be proven. `attestation` is set when it needs a key attestation for that. */
function keyProof({ proof_types_supported: types }: CredentialConfigurationSupported) {
  if (!types || types.jwt) return { type: 'jwt', attestation: types?.jwt?.key_attestations_required } as const
  if (types.attestation) {
    return { type: 'attestation', attestation: types.attestation.key_attestations_required ?? {} } as const
  }
  throw new WalletError('unsupported', `The proof types '${Object.keys(types).join(', ')}' are not supported`)
}

const configurationName = (id: string, configuration: CredentialConfigurationSupported) =>
  inLanguage(readDisplay(id, configuration), LANGUAGES)?.name ?? id

function supportedConfiguration(metadata: IssuerMetadataResult, id: string): CredentialConfigurationSupported {
  const configuration = metadata.credentialIssuer.credential_configurations_supported[id]
  if (!configuration) throw new WalletError('invalid_request', `The issuer does not describe the credential '${id}'`)
  if (!Object.hasOwn(FORMATS, String(configuration.format))) {
    throw new WalletError('unsupported', `The credential format '${configuration.format}' is not supported`)
  }
  return configuration
}
