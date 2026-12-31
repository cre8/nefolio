import {
  type AuthorizationServerMetadata,
  authorizationCodeGrantIdentifier,
  type CallbackContext,
  clientAuthenticationClientAttestationJwt,
  clientAuthenticationClientAttestationJwtDpop,
  clientAuthenticationNone,
  Oauth2Client,
  Oauth2ClientErrorResponseError,
  preAuthorizedCodeGrantIdentifier,
} from '@openid4vc/oauth2'
import {
  type CredentialConfigurationSupported,
  type CredentialOfferObject,
  type IssuerMetadataResult,
  Openid4vciClient,
  Openid4vciRetrieveCredentialsError,
} from '@openid4vc/openid4vci'
import { checkProvidedAttestations, type OfferedCredentialConfiguration } from '@owf/eudi-registration-certificate'
import { decodeJwt } from 'jose'
import { findPresentationRequest } from './authorization-page.ts'
import { type createCallbacks, randomId, signerFor, type WalletFetch } from './callbacks.ts'
import { completeClaimLabels, hasDisplay, inLanguage, readClaimLabels, readDisplay } from './display.ts'
import { responseEncryption, withIdentifier } from './encryption.ts'
import { BusyError, WalletError, withErrorCode } from './error.ts'
import type { CredentialFormats, IssuedCredential } from './format.ts'
import type { IssuanceMistake } from './mistakes.ts'
import { isUnbound, isWebOrigin } from './presentation.ts'
import { checkRegistration, registeredName } from './registration.ts'
import { loadTypeMetadata } from './type-metadata.ts'
import type {
  CredentialCopy,
  CredentialFormatId,
  DcApiIssuanceProtocol,
  DcApiRequest,
  DeferredCredential,
  IssuerView,
  KeyRef,
  PartyView,
  PendingRequest,
  RefreshGrant,
  Signer,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletProvider,
  WalletStorage,
} from './types.ts'
import type { MistakeMaker } from './wrong-issuance.ts'

type OfferRequest = Extract<PendingRequest, { type: 'offer' }>
type AuthorizationRequest = Extract<PendingRequest, { type: 'authorization' }>
type AccessToken = Awaited<ReturnType<Openid4vciClient['retrievePreAuthorizedCodeAccessTokenFromOffer']>>
/** What came of one credential request. */
type Received = { access: Access; notificationId?: string; credential?: StoredCredential }
type Offer = Pick<OfferRequest, 'offer' | 'issuerMetadata' | 'view'>
/** An access token, and how to prove that the wallet may use it. */
type Access = { accessToken: string; dpop?: AccessToken['dpop'] }
/** What the wallet is to an authorization server, from the first request for a credential to the last renewal. */
type Instance = { instanceKey: KeyRef; clientId: string }
/** A credential of an issuer, and how the wallet got to it. */
type Target = { issuerMetadata: IssuerMetadataResult; issuerName?: string; configurationId: string }
/** What the wallet has to keep to ask for the credential again. */
type Transaction = Pick<DeferredCredential, 'transactionId' | 'nextCheckAt' | 'keys'>

export interface ReceivedCredentials {
  credentials: StoredCredential[]
  deferred: DeferredCredential[]
}
export type DeferredResult =
  /** With an `error` when the issuer could not be asked. */
  | { status: 'pending'; error?: unknown }
  | { status: 'issued'; credential: StoredCredential }
  | { status: 'failed'; reason: string; error?: unknown }
  /** By the user, while it was checked. */
  | { status: 'cancelled' }

/** How many copies of a credential are requested when the issuer supports batches. */
const BATCH_SIZE = 5
/**
 * How to prove that the wallet has the key of its attestation, the preferred one first: with a proof of its own, or with
 * the DPoP proof (draft-ietf-oauth-attestation-based-client-auth-09, section 5.2).
 */
const WALLET_ATTESTATION_METHODS = ['attest_jwt_client_auth', 'attest_jwt_client_auth_dpop'] as const

/** Much longer than a renewal takes. It only matters when the server stops in the middle of one. */
const LEASE_MS = 2 * 60 * 1000

const leaseOf = {
  refresh: ({ keyId }: KeyRef) => `refresh:${keyId}`,
  check: (deferredId: string) => `check:${deferredId}`,
}

const DELETED_BY_USER = 'The user no longer wants the credential'

/** When to try again after the issuer could not be reached. */
const RETRY_MS = 60 * 1000
/** What OpenID4VCI recommended before the issuer had to say it. */
const DEFAULT_INTERVAL_SECONDS = 5

/** The `vct` with its national variants, and the doctype. */
const PID_TYPES = /^(urn:eudi:pid:.+|eu\.europa\.ec\.eudi\.pid\.1)$/

/** The formats of OpenID4VCI. `vc+sd-jwt` is the former name of `dc+sd-jwt`. */
const FORMATS: Record<string, CredentialFormatId> = {
  'dc+sd-jwt': 'dc+sd-jwt',
  'vc+sd-jwt': 'dc+sd-jwt',
  mso_mdoc: 'mso_mdoc',
}

/** What a website passes to `navigator.credentials.create`. */
export const ISSUANCE_PROTOCOL: DcApiIssuanceProtocol = 'openid4vci-v1'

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
    /** For what was started before the wallet kept the client ID with it. */
    formerClientId: string
    crypto: WalletCrypto
    formats: CredentialFormats
    signer: Signer
    provider?: WalletProvider
    redirectUri?: string
    storage: WalletStorage
    trust: TrustPolicy
    /** Set by `making`. */
    mistake?: MistakeMaker
  }

  constructor(options: IssuanceFlow['options']) {
    this.options = options
  }

  /** The same, but with a mistake in what it proves to the issuer. Only `client` stays right, which sends notifications. */
  making(mistake: MistakeMaker): IssuanceFlow {
    const { callbacks, provider } = this.options
    return new IssuanceFlow({
      ...this.options,
      callbacks: mistake.callbacks(callbacks),
      provider: mistake.provider(provider),
      mistake,
    })
  }

  /** What can be done wrong with an offer, and that the issuer then has to refuse. */
  mistakesFor({ offer, issuerMetadata, view }: OfferRequest): IssuanceMistake[] {
    const authorizationServer = authorizationServerFor({ offer, issuerMetadata })
    const proofs = offer.credential_configuration_ids
      .map((id) => supportedConfiguration(issuerMetadata, id))
      .filter((configuration) => !isWithoutKey(configuration))
      .map((configuration) => keyProof(configuration).type)
    return [
      ...(proofs.length > 0 && issuerMetadata.credentialIssuer.nonce_endpoint
        ? (['wrong_proof_nonce', 'missing_proof_nonce'] as const)
        : []),
      // A key attestation is of the wallet provider, so the keys themselves prove nothing with it
      ...(proofs.includes('jwt') ? (['expired_proof', 'wrong_proof_key'] as const) : []),
      ...(this.isDpopSupported(authorizationServer) ? (['wrong_dpop_proof'] as const) : []),
      ...(this.walletAttestationMethod(authorizationServer)
        ? (['expired_wallet_attestation', 'revoked_wallet_attestation'] as const)
        : []),
      ...(view.signIn && authorizationServer?.code_challenge_methods_supported
        ? (['wrong_pkce_verifier'] as const)
        : []),
    ]
  }

  async receive(input: string, base: { id: string; createdAt: number }): Promise<OfferRequest> {
    const { client } = this.options
    const { offer, issuerMetadata } = await withErrorCode(
      'invalid_request',
      'The credential offer is not valid',
      async () => {
        const offer = await client.resolveCredentialOffer(input)
        const issuerMetadata = await client.resolveIssuerMetadata(offer.credential_issuer)
        // Without grants the wallet can use any that the issuer supports, which `Openid4vciClient` doesn't know
        if (Object.keys(offer.grants ?? {}).length === 0) {
          offer.grants = { [authorizationCodeGrantIdentifier]: chooseAuthorizationServer(issuerMetadata) }
        }
        return { offer, issuerMetadata }
      }
    )

    const grant = offer.grants?.[preAuthorizedCodeGrantIdentifier]
    const authorizationServer = authorizationServerFor({ offer, issuerMetadata })
    // The pre-authorized code is preferred, as the user already signed in for it
    const signIn = grant ? undefined : { host: this.authorizationHost(offer, authorizationServer) }

    const configurations = offer.credential_configuration_ids.map((configurationId) => ({
      configurationId,
      configuration: this.acceptedConfiguration(issuerMetadata, configurationId),
    }))
    return {
      ...base,
      type: 'offer',
      offer,
      issuerMetadata,
      view: {
        type: 'offer',
        id: base.id,
        issuer: await this.identifyIssuer(issuerMetadata, configurations),
        credentials: configurations.map(({ configurationId, configuration }) => ({
          configurationId,
          name: configurationName(configurationId, configuration),
          format: FORMATS[String(configuration.format)] as CredentialFormatId,
          display: readDisplay(configurationId, configuration),
          claims: readClaimLabels(configuration),
          unbound: isWithoutKey(configuration) || undefined,
        })),
        attestations: {
          wallet: this.walletAttestationMethod(authorizationServer) !== undefined,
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

  /** The same for an offer that a website passed to the Digital Credentials API. */
  async receiveDcApi({ data, origin }: DcApiRequest, base: { id: string; createdAt: number }): Promise<OfferRequest> {
    if (!isWebOrigin(origin)) throw new WalletError('invalid_request', 'The origin of the website is not valid')
    // It can also have the metadata of the issuer. That is left out, as only the issuer itself can say what it is
    const { credential_issuer, credential_configuration_ids, grants } = data
    const offer = JSON.stringify({ credential_issuer, credential_configuration_ids, grants })
    // Encoded twice, as the client also decodes it twice
    const encoded = encodeURIComponent(encodeURIComponent(offer))
    const request = await this.receive(`openid-credential-offer://?credential_offer=${encoded}`, base)
    return { ...request, view: { ...request.view, website: origin } }
  }

  /** The credentials that the user can get by signing in at an issuer. `url` is its credential issuer identifier. */
  async describeIssuer(url: string, id: string): Promise<IssuerView> {
    const { client, redirectUri } = this.options
    // Browsers add a slash to the address of a host, and the identifier has to match exactly
    const variant = url.endsWith('/') ? url.slice(0, -1) : `${url}/`
    const issuerMetadata = await withErrorCode('invalid_request', 'No issuer was found at this address', () =>
      client.resolveIssuerMetadata(url).catch((error) =>
        client.resolveIssuerMetadata(variant).catch(() => {
          throw error
        })
      )
    )
    const authorizationServers = issuerMetadata.authorizationServers.filter(supportsSignIn).map(({ issuer }) => issuer)
    if (authorizationServers.length === 0) {
      throw new WalletError(
        'unsupported',
        'You can not sign in at this issuer to get a credential. It has to give you an offer, as a link or a QR code'
      )
    }
    if (!redirectUri) throw new WalletError('unsupported', 'This wallet has no redirect URI')

    const supported: { configurationId: string; configuration: CredentialConfigurationSupported }[] = []
    const unsupported: IssuerView['unsupported'] = []
    const configurations = issuerMetadata.credentialIssuer.credential_configurations_supported
    for (const [configurationId, configuration] of Object.entries(configurations)) {
      try {
        this.acceptedConfiguration(issuerMetadata, configurationId)
        supported.push({ configurationId, configuration })
      } catch (error) {
        if (!(error instanceof WalletError)) throw error
        const name = configurationName(configurationId, configuration)
        unsupported.push({ configurationId, name, reason: error.message })
      }
    }
    return {
      type: 'issuer',
      id,
      issuer: await this.identifyIssuer(issuerMetadata, supported),
      credentials: supported.map(({ configurationId, configuration }) => {
        const { claims: _, ...credential } = this.describe({ issuerMetadata, configurationId })
        return { ...credential, unbound: isWithoutKey(configuration) || undefined }
      }),
      unsupported,
      authorizationServers,
    }
  }

  /** The configuration of a credential, unless the wallet can't or doesn't want to receive it. */
  private acceptedConfiguration(
    issuerMetadata: IssuerMetadataResult,
    configurationId: string
  ): CredentialConfigurationSupported {
    const configuration = supportedConfiguration(issuerMetadata, configurationId)
    // An SD-JWT VC can do without a key, and the user is warned about that. ISO 18013-5 requires one in every mdoc
    if (isWithoutKey(configuration) && FORMATS[String(configuration.format)] === 'mso_mdoc') {
      const name = configurationName(configurationId, configuration)
      throw new WalletError('unsupported', `'${name}' would have no key of the wallet, but an mdoc always needs one`)
    }
    if (keyProof(configuration).attestation && !this.options.provider) {
      throw new WalletError('unsupported', 'The issuer requires a key attestation, and this wallet has no provider')
    }
    return configuration
  }

  /** Who the issuer is, and whether it may issue these credentials. */
  private async identifyIssuer(
    { credentialIssuer, signedCredentialIssuer }: IssuerMetadataResult,
    configurations: { configurationId: string; configuration: CredentialConfigurationSupported }[]
  ): Promise<PartyView> {
    const { trust } = this.options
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
      identifier: credentialIssuer.credential_issuer,
      name: registeredName(registration) ?? trustResult.name ?? displayName(credentialIssuer.display),
      signed: signer !== undefined,
      trust: trustResult,
      registration,
    }
  }

  /** Receives the credentials of an offer with a pre-authorized code. */
  async approve(request: OfferRequest, txCode?: string): Promise<ReceivedCredentials> {
    const instance = { instanceKey: await this.options.signer.createKey(), clientId: this.options.clientId }
    return this.receiveCredentials(request, instance, async (client, dpop) => {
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
    await this.options.signer.deleteKey(authorization.request.key.keyId)
    return this.requestAuthorization(offer)
  }

  private async requestAuthorization({
    offer,
    issuerMetadata,
    view,
  }: OfferRequest): Promise<{ request: AuthorizationRequest; url: string }> {
    const { clientId, crypto, signer, redirectUri } = this.options
    if (!redirectUri) throw new WalletError('unsupported', 'This wallet has no redirect URI')

    const id = await randomId(crypto)
    const key = await signer.createKey()
    try {
      return await withErrorCode('issuer_error', 'The issuer did not accept the request', async () => {
        const authorizationServer = authorizationServerFor({ offer, issuerMetadata })
        const client = await this.authenticatedClient(authorizationServer, { instanceKey: key, clientId })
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
            clientId,
            pkceCodeVerifier: pkce?.codeVerifier,
            redirectUri,
            mistake: this.options.mistake?.type,
          },
        }
      })
    } catch (error) {
      await signer.deleteKey(key.keyId)
      throw error
    }
  }

  /** Receives the credentials after the user signed in. `responseUrl` is where the issuer redirected the user to. */
  async complete(request: AuthorizationRequest, responseUrl: string): Promise<ReceivedCredentials> {
    const { offer, issuerMetadata, key, redirectUri } = request
    return this.receiveCredentials(request, this.instanceOf({ ...request, instanceKey: key }), async (client, dpop) => {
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
        pkceCodeVerifier: await (this.options.mistake?.codeVerifier(request.pkceCodeVerifier) ??
          request.pkceCodeVerifier),
        redirectUri,
        dpop,
      })
    })
  }

  /** The keys that no credential needs are deleted, also when it fails. */
  private async receiveCredentials(
    { offer, issuerMetadata, view }: Offer,
    { instanceKey, clientId }: Instance,
    retrieveToken: (
      client: Openid4vciClient,
      dpop: ReturnType<IssuanceFlow['dpopFor']>
    ) => Promise<AccessToken> | AccessToken
  ): Promise<ReceivedCredentials> {
    const { crypto, signer, storage } = this.options
    const createdKeys = [instanceKey]
    const createKey = async () => {
      const key = await signer.createKey()
      createdKeys.push(key)
      return key
    }

    const received: Received[] = []
    const credentials: StoredCredential[] = []
    const deferred: DeferredCredential[] = []
    const saved = new Set<StoredCredential>()
    try {
      await withErrorCode('issuer_error', 'The credential could not be received', async () => {
        const authorizationServer = authorizationServerFor({ offer, issuerMetadata })
        const client = await this.authenticatedClient(authorizationServer, { instanceKey, clientId })
        const token = await retrieveToken(client, this.dpopFor(authorizationServer, instanceKey))
        const { refresh_token: refreshToken } = token.accessTokenResponse

        for (const granted of grantedCredentials(offer, token)) {
          const response: Received = { access: accessOf(token) }
          received.push(response)
          const result = await this.retrieve({
            issuerMetadata,
            issuerName: view.issuer.name,
            ...granted,
            token,
            createKey,
            onResponse: ({ notification_id }) => {
              response.notificationId = notification_id
            },
          })
          if ('transactionId' in result) {
            deferred.push({
              ...result,
              ...this.describe({ issuerMetadata, ...granted }),
              ...tokensOf(token),
              id: await randomId(crypto),
              createdAt: Date.now(),
              issuer: view.issuer,
              credentialIdentifier: granted.credentialIdentifier,
              instanceKey,
              clientId,
              authorizationServer: authorizationServer?.issuer,
              refreshToken,
              mistake: this.options.mistake?.result(),
            })
            continue
          }
          response.credential = {
            ...result,
            refresh: refreshGrant({
              refreshToken,
              authorizationServer: authorizationServer?.issuer,
              ...granted,
              instanceKey,
              clientId,
            }),
          }
          credentials.push(response.credential)
        }
      })
      for (const credential of credentials) {
        await storage.saveCredential(credential)
        saved.add(credential)
      }
      for (const credential of deferred) await storage.saveDeferred(credential)
      await this.notify(issuerMetadata, received, saved)
      return { credentials, deferred }
    } catch (error) {
      const reason = error instanceof WalletError ? error.message : 'The credential could not be saved'
      await this.notify(issuerMetadata, received, saved, reason)
      throw error
    } finally {
      // After the notifications, which are signed with the instance key
      await this.releaseKeys(createdKeys)
    }
  }

  /** Deletes those of the keys that nothing in the wallet needs. Credentials of the same offer can share one. */
  async releaseKeys(candidates: { keyId?: string }[]): Promise<void> {
    const { signer, storage } = this.options
    const needed = new Set([
      ...(await storage.listCredentials()).flatMap(keysOf),
      ...(await storage.listDeferred()).flatMap(({ keys, instanceKey }) => [...keys, instanceKey].flatMap(idOf)),
    ])
    const unneeded = candidates.flatMap(idOf).filter((keyId) => !needed.has(keyId))
    await Promise.all(unneeded.map((keyId) => signer.deleteKey(keyId)))
  }

  /**
   * Deletes the keys of a credential that was deleted. While it is still being renewed the issuer has to be told about
   * that with its instance key, which `withGrant` then deletes.
   */
  async releaseCredentialKeys({ copies, refresh }: StoredCredential): Promise<void> {
    await this.releaseKeys(copies)
    if (refresh) await this.releaseUnlessLeased(leaseOf.refresh(refresh.instanceKey), [refresh.instanceKey])
  }

  /** The same for a deferred credential, and `checkDeferred`. */
  releaseDeferredKeys({ id, keys, instanceKey }: DeferredCredential): Promise<void> {
    return this.releaseUnlessLeased(leaseOf.check(id), [...keys, instanceKey])
  }

  private async releaseUnlessLeased(name: string, keys: KeyRef[]): Promise<void> {
    const { storage } = this.options
    const expiresAt = Date.now() + LEASE_MS
    if (!(await storage.acquireLease(name, expiresAt))) return
    try {
      await this.releaseKeys(keys)
    } finally {
      await storage.releaseLease(name, expiresAt)
    }
  }

  /**
   * Replaces the copies of a credential with new ones, and its data with what the issuer has now. When the issuer needs
   * more time for that, the credential stays as it is until then.
   */
  async renew(
    credential: StoredCredential,
    /** Without the user. It then does nothing, and returns nothing, when that is no longer needed or already done. */
    isNeeded?: (current: StoredCredential) => boolean
  ): Promise<StoredCredential | DeferredCredential | undefined> {
    const { storage } = this.options
    const { id, refresh } = credential
    if (!refresh) throw notRenewable()
    try {
      return await this.withGrant(refresh.instanceKey, async () => {
        // Another client can have replaced the token or deleted the credential since it was read
        const current = (await storage.listCredentials()).find((credential) => credential.id === id)
        if (!current) throw new WalletError('request_not_found', 'The credential was deleted')
        if (isNeeded) {
          if (!isNeeded(current) || (await storage.listDeferred()).some(({ renews }) => renews === id)) return undefined
        }
        return this.renewWithGrant(current)
      })
    } catch (error) {
      if (isNeeded && error instanceof BusyError) return undefined
      throw error
    }
  }

  /**
   * Runs one action at a time with the refresh token that is bound to `instanceKey`. An issuer can take a token that is
   * used twice for a stolen one, and then end the access of the wallet.
   */
  private async withGrant<T>(instanceKey: KeyRef, action: () => Promise<T>): Promise<T> {
    const { storage } = this.options
    const name = leaseOf.refresh(instanceKey)
    const expiresAt = Date.now() + LEASE_MS
    if (!(await storage.acquireLease(name, expiresAt))) {
      throw new BusyError('issuer_error', 'The credential is already being renewed. Try it again in a moment')
    }
    try {
      return await action()
    } finally {
      await storage.releaseLease(name, expiresAt)
      // The credential can have been deleted in the meantime
      await this.releaseKeys([instanceKey])
    }
  }

  private async renewWithGrant(credential: StoredCredential): Promise<StoredCredential | DeferredCredential> {
    const { client, crypto, signer, storage } = this.options
    const { refresh, id, issuerName, trust } = credential
    if (!refresh) throw notRenewable()
    if ((await storage.listDeferred()).some(({ renews }) => renews === id)) {
      throw new WalletError('issuer_error', 'The issuer is still preparing the new credential')
    }
    const { configurationId, authorizationServer } = refresh
    const { instanceKey, clientId } = this.instanceOf(refresh)

    const issuerMetadata = await withErrorCode('issuer_error', 'The issuer could not be reached', () =>
      client.resolveIssuerMetadata(credential.credentialIssuer)
    )
    // The user was never warned about it, and automatic renewals don't ask
    if (isWithoutKey(supportedConfiguration(issuerMetadata, configurationId)) && !isUnbound(credential)) {
      throw new WalletError(
        'unsupported',
        'The issuer no longer ties this credential to your wallet, so it was not renewed. Get it again from the issuer'
      )
    }
    const token = await this.refreshAccessToken(refresh, issuerMetadata)
    const refreshToken = token.accessTokenResponse.refresh_token ?? refresh.token

    const createdKeys: KeyRef[] = []
    const response: Received = { access: accessOf(token) }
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
            const key = await signer.createKey()
            createdKeys.push(key)
            return key
          },
          onResponse: ({ notification_id }) => {
            response.notificationId = notification_id
          },
        })
      ).catch(async (error: WalletError) => {
        await this.notify(issuerMetadata, [response], new Set(), error.message)
        throw error
      })
      if ('transactionId' in issued) {
        const deferred: DeferredCredential = {
          ...issued,
          ...this.describe({ issuerMetadata, configurationId }),
          ...tokensOf(token),
          id: await randomId(crypto),
          createdAt: Date.now(),
          issuer: { identifier: credential.credentialIssuer, name: issuerName, trust },
          credentialIdentifier,
          instanceKey,
          clientId,
          authorizationServer,
          refreshToken,
          renews: id,
        }
        await storage.saveDeferred(deferred)
        return deferred
      }
      const renewed = await this.replace(id, issuerMetadata, response, {
        ...issued,
        refresh: { ...refresh, clientId, credentialIdentifier, token: refreshToken },
      })
      if (!renewed) throw new WalletError('request_not_found', 'The credential was deleted')
      return renewed
    } finally {
      await this.releaseKeys(createdKeys)
    }
  }

  /**
   * Saves a credential in place of another one, or of none, and tells the issuer. Returns `undefined` when the user
   * deleted the other one in the meantime.
   */
  private async replace(
    id: string | undefined,
    issuerMetadata: IssuerMetadataResult,
    response: Received,
    issued: StoredCredential
  ): Promise<StoredCredential | undefined> {
    const { storage } = this.options
    const saved = new Set<StoredCredential>()
    let previous: StoredCredential | undefined
    let deleted = false
    try {
      let credential: StoredCredential | undefined = issued
      if (id) {
        credential = await storage.updateCredential(id, (current) => {
          previous = current
          return { ...withTypeMetadata(issued, current), id, createdAt: current.createdAt, renewedAt: Date.now() }
        })
        if (!credential) {
          deleted = true
          return undefined
        }
      } else await storage.saveCredential(issued)
      response.credential = credential
      saved.add(credential)
      return credential
    } finally {
      if (deleted) await this.notify(issuerMetadata, [response], saved, DELETED_BY_USER, 'credential_deleted')
      else await this.notify(issuerMetadata, [response], saved, 'The credential could not be saved')
      if (previous && saved.size > 0) await this.releaseKeys(previous.copies)
    }
  }

  /** Asks the issuer again for a credential that it needed more time for. */
  async checkDeferred(deferred: DeferredCredential): Promise<DeferredResult> {
    const { storage } = this.options
    const name = leaseOf.check(deferred.id)
    const expiresAt = Date.now() + LEASE_MS
    if (!(await storage.acquireLease(name, expiresAt))) return { status: 'pending' }
    try {
      return await this.checkWithLease(deferred)
    } finally {
      await storage.releaseLease(name, expiresAt)
      // The user can have cancelled it in the meantime
      await this.releaseKeys([...deferred.keys, deferred.instanceKey])
    }
  }

  private async checkWithLease(deferred: DeferredCredential): Promise<DeferredResult> {
    const { client, storage } = this.options
    const { id, configurationId, keys, renews, authorizationServer } = deferred
    const postpone = async (nextCheckAt: number, error?: unknown): Promise<DeferredResult> => {
      const current = (await storage.listDeferred()).find((other) => other.id === id)
      if (current) await storage.saveDeferred({ ...current, nextCheckAt })
      return { status: 'pending', error }
    }

    let issuerMetadata: IssuerMetadataResult
    let retrieved: Awaited<ReturnType<IssuanceFlow['retrieveDeferred']>>
    try {
      issuerMetadata = await client.resolveIssuerMetadata(deferred.issuer.identifier)
      retrieved = await this.retrieveDeferred(deferred, issuerMetadata)
    } catch (error) {
      // In this moment. It says nothing about the issuer, and asking again can't help
      if (error instanceof WalletError && error.code === 'wallet_revoked') throw error
      if (!isFinal(error)) {
        const { host } = new URL(deferred.issuer.identifier)
        console.warn(`A deferred credential of ${host} could not be checked: ${kindOf(error)}`)
        return postpone(Date.now() + RETRY_MS, error)
      }
      return { status: 'failed', reason: refusal(error), error }
    }
    const { response, access, refreshToken } = retrieved
    if (!response.credentials) return postpone(nextCheck(response.interval))

    const received: Received = { access, notificationId: response.notification_id }
    let issued: StoredCredential
    try {
      const target = { issuerMetadata, issuerName: deferred.issuer.name, configurationId }
      issued = await withErrorCode('issuer_error', 'The credential is not valid', () =>
        this.verify(target, response.credentials ?? [], keys)
      )
    } catch (error) {
      const reason = (error as WalletError).message
      await this.notify(issuerMetadata, [received], new Set(), reason)
      return { status: 'failed', reason, error }
    }
    const { credentialIdentifier } = deferred
    const refresh = refreshGrant({
      refreshToken,
      authorizationServer,
      configurationId,
      credentialIdentifier,
      ...this.instanceOf(deferred),
    })
    if (!(await storage.listDeferred()).some((other) => other.id === id)) {
      await this.notify(issuerMetadata, [received], new Set(), DELETED_BY_USER, 'credential_deleted')
      return { status: 'cancelled' }
    }
    const credential = await this.replace(renews, issuerMetadata, received, { ...issued, refresh })
    return credential ? { status: 'issued', credential } : { status: 'cancelled' }
  }

  private async retrieveDeferred(deferred: DeferredCredential, issuerMetadata: IssuerMetadataResult) {
    const { callbacks, crypto } = this.options
    const { transactionId, authorizationServer, instanceKey } = deferred
    let { refreshToken, accessToken, expiresAt = Number.POSITIVE_INFINITY } = deferred
    let dpop: Access['dpop'] = deferred.dpop ? { signer: signerFor(instanceKey) } : undefined

    // The access token usually lives much shorter than the issuer needs
    const { storage } = this.options
    const find = async () => (await storage.listDeferred()).find(({ id }) => id === deferred.id)
    const refresh = (previous: string, authorizationServer: string) =>
      this.withGrant(instanceKey, async () => {
        // The renewal of another credential of the same offer can have replaced it
        const token = (await find())?.refreshToken ?? previous
        const grant = { token, authorizationServer, ...this.instanceOf(deferred) }
        const response = await this.refreshAccessToken(grant, issuerMetadata)
        ;({ accessToken, dpop } = accessOf(response))
        refreshToken = response.accessTokenResponse.refresh_token ?? token
        const current = await find()
        if (current) await storage.saveDeferred({ ...current, ...tokensOf(response) })
      })
    const request = async () => {
      const encryption = await responseEncryption(issuerMetadata, crypto)
      const client = new Openid4vciClient({ callbacks: { ...callbacks, ...pickDecrypt(encryption) } })
      const { deferredCredentialResponse } = await client.retrieveDeferredCredentials({
        issuerMetadata,
        transactionId,
        accessToken,
        dpop,
        credentialResponseEncryption: encryption?.parameters,
      })
      return deferredCredentialResponse
    }

    const refreshable = refreshToken && authorizationServer ? ([refreshToken, authorizationServer] as const) : undefined
    const expired = expiresAt < Date.now() + 10_000
    if (refreshable && expired) await refresh(...refreshable)
    const response = await request().catch(async (error) => {
      if (!refreshable || expired || statusOf(error) !== 401) throw error
      await refresh(...refreshable)
      return request()
    })
    // The renewal of another credential can have replaced it in the meantime
    return { response, access: { accessToken, dpop }, refreshToken: (await find())?.refreshToken ?? refreshToken }
  }

  /** The issuer can replace the refresh token with a new one, which is then saved wherever the previous one was. */
  private async refreshAccessToken(
    grant: Pick<RefreshGrant, 'token' | 'authorizationServer' | 'instanceKey' | 'clientId'>,
    issuerMetadata: IssuerMetadataResult
  ): Promise<AccessToken> {
    const { storage } = this.options
    const response = await this.requestAccessToken(grant, issuerMetadata)
    const { refresh_token: token = grant.token } = response.accessTokenResponse
    if (token === grant.token) return response
    // At once, as the previous one can be invalid now, even if the rest fails
    for (const credential of await storage.listCredentials()) {
      if (credential.refresh?.instanceKey.keyId !== grant.instanceKey.keyId) continue
      await storage.updateCredential(credential.id, (current) =>
        current.refresh ? { ...current, refresh: { ...current.refresh, token } } : current
      )
    }
    for (const deferred of await storage.listDeferred()) {
      if (deferred.instanceKey.keyId !== grant.instanceKey.keyId) continue
      await storage.saveDeferred({ ...deferred, refreshToken: token })
    }
    return response
  }

  private requestAccessToken(
    grant: Pick<RefreshGrant, 'token' | 'authorizationServer' | 'instanceKey' | 'clientId'>,
    { authorizationServers }: IssuerMetadataResult
  ): Promise<AccessToken> {
    const { token, authorizationServer: issuer, instanceKey } = grant
    return withErrorCode('issuer_error', 'The issuer did not give access again', async () => {
      const authorizationServer = authorizationServers.find((server) => server.issuer === issuer)
      if (!authorizationServer) throw new Error(`The issuer no longer uses the authorization server '${issuer}'`)
      const callbacks = await this.authenticatedCallbacks(authorizationServer, this.instanceOf(grant))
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
        const message = 'The issuer does not give access to this credential any more. Get it again from the issuer'
        throw new WalletError('issuer_error', reason ? `${message} (${reason})` : message, { cause: error })
      }
    })
  }

  /** Tells the issuer what became of the credentials it issued. That is only a courtesy, so it never fails. */
  private async notify(
    issuerMetadata: IssuerMetadataResult,
    received: Received[],
    saved: Set<StoredCredential>,
    reason?: string,
    /** `credential_deleted` is only for an issuance that the user ended, not for deleting the credential later. */
    failure: 'credential_failure' | 'credential_deleted' = 'credential_failure'
  ): Promise<void> {
    if (!issuerMetadata.credentialIssuer.notification_endpoint) return
    await Promise.allSettled(
      received.map(async ({ notificationId, access, credential }) => {
        if (!notificationId) return
        const accepted = credential !== undefined && saved.has(credential)
        await this.options.client.sendNotification({
          issuerMetadata,
          ...access,
          notification: {
            notificationId,
            event: accepted ? 'credential_accepted' : failure,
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
    return this.isDpopSupported(authorizationServer) ? { signer: signerFor(instanceKey) } : undefined
  }

  private isDpopSupported(authorizationServer: AuthorizationServerMetadata | undefined): boolean {
    return (
      authorizationServer !== undefined &&
      (this.walletAttestationMethod(authorizationServer) === 'attest_jwt_client_auth_dpop' ||
        new Oauth2Client(this.options).isDpopSupported({ authorizationServerMetadata: authorizationServer }).supported)
    )
  }

  /** How to send a wallet attestation, or `undefined` when the wallet sends none. */
  private walletAttestationMethod(authorizationServer: AuthorizationServerMetadata | undefined) {
    if (!this.options.provider) return undefined
    const supported = authorizationServer?.token_endpoint_auth_methods_supported
    return WALLET_ATTESTATION_METHODS.find((method) => supported?.includes(method))
  }

  /** The user can have changed the client ID since, but what the issuer gave the wallet is bound to the one from then. */
  private instanceOf({ instanceKey, clientId }: { instanceKey: KeyRef; clientId?: string }): Instance {
    return { instanceKey, clientId: clientId ?? this.options.formerClientId }
  }

  private async authenticatedClient(
    ...options: Parameters<IssuanceFlow['authenticatedCallbacks']>
  ): Promise<Openid4vciClient> {
    return new Openid4vciClient({ callbacks: await this.authenticatedCallbacks(...options) })
  }

  /** They send the client ID, or a wallet attestation with it when the authorization server supports that. */
  private async authenticatedCallbacks(
    authorizationServer: AuthorizationServerMetadata | undefined,
    { instanceKey, clientId }: Instance
  ): Promise<ReturnType<typeof createCallbacks>> {
    const { provider } = this.options
    const callbacks = { ...this.options.callbacks, clientAuthentication: clientAuthenticationNone({ clientId }) }
    const method = this.walletAttestationMethod(authorizationServer)
    if (!provider || !authorizationServer || !method) return callbacks

    const challenge = authorizationServer.challenge_endpoint
      ? await new Oauth2Client({ callbacks }).requestClientAttestationChallenge({
          authorizationServerMetadata: authorizationServer,
        })
      : undefined
    const signJws: CallbackContext['signJws'] = (_, input) => callbacks.signJws(signerFor(instanceKey), input)
    const attestation = {
      clientAttestationJwt: await provider.attestWallet({ clientId, publicJwk: instanceKey.publicJwk }),
      challenge: challenge?.challenge,
    }
    return {
      ...callbacks,
      clientAuthentication:
        method === 'attest_jwt_client_auth'
          ? clientAuthenticationClientAttestationJwt({
              ...attestation,
              callbacks: { generateRandom: callbacks.generateRandom, signJws },
            })
          : keepDpopNonce(
              clientAuthenticationClientAttestationJwtDpop({
                ...attestation,
                signer: signerFor(instanceKey),
                callbacks: { generateRandom: callbacks.generateRandom, hash: callbacks.hash, signJws },
              })
            ),
    }
  }

  /** Proves to the issuer that the wallet has `keys`. */
  private async createProofs(options: {
    issuerMetadata: IssuerMetadataResult
    configurationId: string
    nonce?: string
    keys: KeyRef[]
  }): Promise<{ jwt: [string, ...string[]] } | { attestation: [string] }> {
    const { keys, ...configuration } = options
    const { callbacks, provider, mistake } = this.options
    const client = new Openid4vciClient({ callbacks })
    const nonce = mistake ? await mistake.nonce(options.nonce) : options.nonce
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
        issuedAt: mistake?.proofIssuedAt,
        signer: signerFor(key),
        keyAttestationJwt,
      })
      jwts.push(jwt)
    }
    return { jwt: jwts as [string, ...string[]] }
  }

  /** What to show of a credential before it is issued. */
  private describe({ issuerMetadata, configurationId }: Target) {
    const configuration = supportedConfiguration(issuerMetadata, configurationId)
    return {
      configurationId,
      name: configurationName(configurationId, configuration),
      format: FORMATS[String(configuration.format)] as CredentialFormatId,
      display: readDisplay(configurationId, configuration),
      claims: readClaimLabels(configuration),
    }
  }

  private async retrieve(
    options: Target & {
      credentialIdentifier?: string
      token: AccessToken
      createKey: () => Promise<KeyRef>
      onResponse: (response: { notification_id?: string }) => void
    }
  ): Promise<StoredCredential | Transaction> {
    const { credentialIssuer } = options.issuerMetadata
    // A batch has one credential for each key (OpenID4VCI 1.0 Section 8.3), so without a key there is one
    if (isWithoutKey(supportedConfiguration(options.issuerMetadata, options.configurationId))) {
      return this.requestCredential(options, 0)
    }
    const batchSize = this.options.mistake?.isInProof
      ? 1
      : Math.min(credentialIssuer.batch_credential_issuance?.batch_size ?? 1, BATCH_SIZE)
    try {
      return await this.requestCredential(options, batchSize)
    } catch (error) {
      // An issuer can support batches, but not for a credential that it defers. EUDIPLO is one
      if (batchSize === 1 || errorCodeOf(error) !== 'invalid_proof') throw error
      return this.requestCredential(options, 1)
    }
  }

  /** Requests one copy for each of `keyCount` new keys, or with 0 a credential that is not bound to a key. */
  private async requestCredential(
    options: Parameters<IssuanceFlow['retrieve']>[0],
    keyCount: number
  ): Promise<StoredCredential | Transaction> {
    const { issuerMetadata, configurationId, credentialIdentifier, token, createKey } = options
    const { callbacks, client, crypto } = this.options

    const keys: KeyRef[] = []
    for (let index = 0; index < keyCount; index++) keys.push(await createKey())
    let proofs: Awaited<ReturnType<IssuanceFlow['createProofs']>> | undefined
    if (keys.length > 0) {
      const nonce = issuerMetadata.credentialIssuer.nonce_endpoint
        ? (await client.requestNonce({ issuerMetadata })).c_nonce
        : token.accessTokenResponse.c_nonce
      proofs = await this.createProofs({ issuerMetadata, configurationId, nonce, keys })
    }

    const encryption = await responseEncryption(issuerMetadata, crypto)
    const credentialClient = new Openid4vciClient({
      callbacks: {
        ...callbacks,
        ...(credentialIdentifier ? withIdentifier(callbacks, credentialIdentifier) : {}),
        ...pickDecrypt(encryption),
      },
    })
    const { credentialResponse } = await credentialClient.retrieveCredentials({
      issuerMetadata,
      credentialConfigurationId: configurationId,
      ...accessOf(token),
      proofs,
      credentialResponseEncryption: encryption?.parameters,
    })
    options.onResponse(credentialResponse)
    const { credentials, credential, transaction_id: transactionId, interval } = credentialResponse
    if (transactionId) return { transactionId, nextCheckAt: nextCheck(interval), keys }
    return this.verify(options, credentials ?? (credential ? [credential] : []), keys)
  }

  /** Checks what the issuer returned for a request with `keys`. Without any, the credential must not have one either. */
  private async verify(
    { issuerMetadata, issuerName, configurationId }: Target,
    issued: unknown[],
    keys: KeyRef[]
  ): Promise<StoredCredential> {
    const { callbacks, crypto, formats, trust } = this.options
    const configuration = supportedConfiguration(issuerMetadata, configurationId)
    const { name, format, display, claims: claimLabels } = this.describe({ issuerMetadata, configurationId })

    const unusedKeys = [...keys]
    const copies: CredentialCopy[] = []
    let first: IssuedCredential | undefined
    for (const entry of issued) {
      const encoded = typeof entry === 'object' && entry && 'credential' in entry ? entry.credential : entry
      if (typeof encoded !== 'string') throw new WalletError('issuer_error', 'Unexpected credential in response')
      const verified = await formats[format].verifyIssued(encoded)
      if (keys.length === 0) {
        if (verified.bound) {
          throw new WalletError('issuer_error', 'The credential is bound to a key that this wallet does not have')
        }
        if (first) throw new WalletError('issuer_error', 'The issuer returned more credentials than requested')
        first = verified
        copies.push({ encoded, uses: 0 })
        continue
      }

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

    const typeMetadata =
      format === 'dc+sd-jwt'
        ? await loadTypeMetadata(first.claims, { fetch: callbacks.fetch as WalletFetch, crypto })
        : undefined
    // What the issuer says in its own metadata comes first
    const look = hasDisplay(configuration) || !typeMetadata?.display.length ? display : typeMetadata.display

    return {
      id: await randomId(crypto),
      name: look === display ? name : (displayName(look) ?? name),
      format,
      type: first.type,
      credentialIssuer: issuerMetadata.credentialIssuer.credential_issuer,
      issuerName,
      trust: await trust.evaluate({
        role: PID_TYPES.test(first.type) ? 'pid' : 'attestation',
        x5c: first.x5c,
      }),
      claims: first.claims,
      copies,
      createdAt: Date.now(),
      display: look,
      claimLabels: completeClaimLabels(claimLabels, typeMetadata?.claimLabels ?? []),
      transactionTypes: typeMetadata?.transactionTypes,
    }
  }
}

/** Keeps what the type metadata said before, when it could not be loaded for the renewed credential. */
function withTypeMetadata(renewed: StoredCredential, previous: StoredCredential): StoredCredential {
  const { name, display, claimLabels, transactionTypes } = previous
  if (renewed.transactionTypes || !transactionTypes || renewed.type !== previous.type) return renewed
  return {
    ...renewed,
    // Unless the issuer has a look in its own metadata by now. Without one there is only a name
    ...(renewed.display?.some((entry) => Object.keys(entry).length > 1) ? {} : { name, display }),
    claimLabels: completeClaimLabels(renewed.claimLabels ?? [], claimLabels ?? []),
    transactionTypes,
  }
}

const notRenewable = () => new WalletError('unsupported', 'The issuer does not let the wallet renew this credential')

/** Its id, or none for a copy without a key. */
const idOf = ({ keyId }: { keyId?: string }) => keyId ?? []

/** The ids of the keys that a credential needs. */
const keysOf = ({ copies, refresh }: StoredCredential) => [
  ...copies.flatMap(idOf),
  ...(refresh ? [refresh.instanceKey.keyId] : []),
]

const accessOf = ({ accessTokenResponse, dpop }: AccessToken): Access => ({
  accessToken: accessTokenResponse.access_token,
  dpop,
})

const tokensOf = ({ accessTokenResponse: { access_token, expires_in }, dpop }: AccessToken) => ({
  accessToken: access_token,
  expiresAt: expires_in === undefined ? undefined : Date.now() + expires_in * 1000,
  dpop: dpop !== undefined,
})

function refreshGrant(
  options: Omit<RefreshGrant, 'token' | 'authorizationServer'> & {
    refreshToken?: string
    authorizationServer?: string
  }
): RefreshGrant | undefined {
  const { refreshToken: token, authorizationServer, ...grant } = options
  if (!token || !authorizationServer) return undefined
  const { configurationId, credentialIdentifier, instanceKey, clientId } = grant
  return { token, authorizationServer, configurationId, credentialIdentifier, instanceKey, clientId }
}

const pickDecrypt = (encryption: Awaited<ReturnType<typeof responseEncryption>>) =>
  encryption ? { decryptJwe: encryption.decryptJwe } : {}

const nextCheck = (interval = DEFAULT_INTERVAL_SECONDS) => Date.now() + interval * 1000

const statusOf = (error: unknown) =>
  error instanceof Openid4vciRetrieveCredentialsError ? error.response.response.status : undefined

/** For the log of the server. The text of an error can have the answer of the issuer in it, and with it the credential. */
function kindOf(error: unknown): string {
  const cause = error instanceof WalletError ? (error.cause ?? error) : error
  const status = statusOf(cause)
  const name = cause instanceof Error ? cause.name : 'unknown error'
  return status === undefined ? name : `${name}, status ${status}`
}

/** What the issuer says about a credential request that it refused. */
function errorResponseOf(error: unknown): { error?: string; error_description?: string } {
  if (!(error instanceof Openid4vciRetrieveCredentialsError)) return {}
  // The library has it under another name for a deferred credential, which is not in its types
  const response = error.response as typeof error.response & {
    deferredCredentialErrorResponseResult?: typeof error.response.credentialErrorResponseResult
  }
  const result = response.credentialErrorResponseResult ?? response.deferredCredentialErrorResponseResult
  return result?.success ? result.data : {}
}
const errorCodeOf = (error: unknown) => errorResponseOf(error).error

/** Whether asking again for a deferred credential can't help. */
function isFinal(error: unknown): boolean {
  const cause = error instanceof WalletError ? error.cause : error
  if (cause instanceof Oauth2ClientErrorResponseError) return cause.errorResponse.error === 'invalid_grant'
  const status = statusOf(cause) ?? 0
  return status >= 400 && status < 500 && ![408, 425, 429].includes(status)
}

/** Whether trying again to renew a credential can't help. Other errors can be about the issuer at that moment. */
export function isFinalForRenewal(error: unknown): boolean {
  if (!(error instanceof WalletError)) return false
  const { code, cause } = error
  if (cause instanceof Oauth2ClientErrorResponseError) return cause.errorResponse.error === 'invalid_grant'
  return code === 'unsupported' || errorCodeOf(cause) === 'credential_request_denied'
}

function refusal(error: unknown): string {
  if (error instanceof WalletError) return error.message
  if (statusOf(error) === 401) return 'The access to the credential expired before it was ready'
  const { error: code, error_description: description } = errorResponseOf(error)
  return `The issuer does not issue the credential: ${description ?? code ?? 'it gave no reason'}`
}

function authorizationServerFor({
  offer,
  issuerMetadata: { authorizationServers },
}: Pick<Offer, 'offer' | 'issuerMetadata'>) {
  const grant = offer.grants?.[preAuthorizedCodeGrantIdentifier] ?? offer.grants?.[authorizationCodeGrantIdentifier]
  const issuer = grant?.authorization_server
  return issuer ? authorizationServers.find((server) => server.issuer === issuer) : authorizationServers[0]
}

/** Whether the user can get a credential there without an offer. */
const supportsSignIn = ({ authorization_endpoint, grant_types_supported: grants }: AuthorizationServerMetadata) =>
  authorization_endpoint !== undefined && (grants?.includes(authorizationCodeGrantIdentifier) ?? true)

/** An offer without grants doesn't say which one to use when the issuer has several. */
function chooseAuthorizationServer({ authorizationServers }: IssuerMetadataResult): { authorization_server?: string } {
  if (authorizationServers.length < 2) return {}
  return { authorization_server: (authorizationServers.find(supportsSignIn) ?? authorizationServers[0])?.issuer }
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

/** Without these the issuer says that it does not bind the credential to a key (OpenID4VCI 1.0 Section 12.2.4). */
const isWithoutKey = (configuration: CredentialConfigurationSupported) =>
  !configuration.cryptographic_binding_methods_supported && !configuration.proof_types_supported

/**
 * The library replaces the DPoP proof with one that has the challenge as its nonce. When the server just asked for a DPoP
 * nonce, that would be lost, so the proof that has it is kept.
 */
const keepDpopNonce =
  (authenticate: CallbackContext['clientAuthentication']): CallbackContext['clientAuthentication'] =>
  async (options) => {
    const proof = options.headers.get('DPoP')
    await authenticate(options)
    if (proof && decodeJwt(proof).nonce !== undefined) options.headers.set('DPoP', proof)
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
