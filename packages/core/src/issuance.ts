import {
  type AuthorizationServerMetadata,
  type CallbackContext,
  clientAuthenticationClientAttestationJwt,
  Oauth2Client,
  preAuthorizedCodeGrantIdentifier,
} from '@openid4vc/oauth2'
import {
  type CredentialConfigurationSupported,
  type CredentialOfferObject,
  type IssuerMetadataResult,
  Openid4vciClient,
} from '@openid4vc/openid4vci'
import { checkProvidedAttestations, type OfferedCredentialConfiguration } from '@owf/eudi-registration-certificate'
import { type createCallbacks, randomId, signerFor, type WalletFetch } from './callbacks.ts'
import { WalletError, withErrorCode } from './error.ts'
import type { CredentialFormats, IssuedCredential } from './format.ts'
import { checkRegistration } from './registration.ts'
import type {
  CredentialCopy,
  CredentialFormatId,
  KeyRef,
  KeyStore,
  PendingRequest,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletProvider,
  WalletStorage,
} from './types.ts'

type OfferRequest = Extract<PendingRequest, { type: 'offer' }>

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

const displayName = (display: unknown): string | undefined => {
  const name = Array.isArray(display) ? display[0]?.name : undefined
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
        return { offer, issuerMetadata: await client.resolveIssuerMetadata(offer.credential_issuer) }
      }
    )

    const grant = offer.grants?.[preAuthorizedCodeGrantIdentifier]
    if (!grant) throw new WalletError('unsupported', 'Only offers with a pre-authorized code are supported')

    const configurations = offer.credential_configuration_ids.map((configurationId) => ({
      configurationId,
      configuration: supportedConfiguration(issuerMetadata, configurationId),
    }))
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
          name: trustResult.name ?? displayName(credentialIssuer.display),
          signed: signer !== undefined,
          trust: trustResult,
          registration,
        },
        credentials: configurations.map(({ configurationId, configuration }) => ({
          configurationId,
          name: configurationName(configurationId, configuration),
          format: FORMATS[String(configuration.format)] as CredentialFormatId,
        })),
        attestations: {
          wallet: this.usesWalletAttestation(authorizationServerFor(offer, issuerMetadata)),
          keys: configurations.some(({ configuration }) => keyProof(configuration).attestation !== undefined),
        },
        txCode: grant.tx_code && {
          inputMode: grant.tx_code.input_mode ?? 'numeric',
          length: grant.tx_code.length,
          description: grant.tx_code.description,
        },
      },
    }
  }

  async approve({ offer, issuerMetadata }: OfferRequest, txCode?: string): Promise<StoredCredential[]> {
    const { callbacks, keys, storage } = this.options
    const createdKeys: KeyRef[] = []
    const createKey = async () => {
      const key = await keys.create()
      createdKeys.push(key)
      return key
    }

    const credentials: StoredCredential[] = []
    try {
      await withErrorCode('issuer_error', 'The credential could not be received', async () => {
        const authorizationServer = authorizationServerFor(offer, issuerMetadata)
        const dpopSupported =
          authorizationServer !== undefined &&
          new Oauth2Client({ callbacks }).isDpopSupported({ authorizationServerMetadata: authorizationServer })
            .supported

        // TS3 requires that the key of the wallet attestation is also the DPoP key. Its keys are never used again, so that
        // issuers can't recognize the wallet by them
        const instanceKey = await createKey()
        const client = await this.authenticatedClient(authorizationServer, instanceKey)
        const token = await client.retrievePreAuthorizedCodeAccessTokenFromOffer({
          credentialOffer: offer,
          issuerMetadata,
          txCode,
          dpop: dpopSupported ? { signer: signerFor(instanceKey) } : undefined,
        })

        for (const configurationId of offer.credential_configuration_ids) {
          credentials.push(await this.retrieve({ issuerMetadata, configurationId, token, createKey }))
        }
      })
    } finally {
      const used = new Set(credentials.flatMap(({ copies }) => copies.map(({ keyId }) => keyId)))
      await Promise.all(createdKeys.filter(({ keyId }) => !used.has(keyId)).map(({ keyId }) => keys.delete(keyId)))
    }

    for (const credential of credentials) await storage.saveCredential(credential)
    return credentials
  }

  private usesWalletAttestation(authorizationServer: AuthorizationServerMetadata | undefined): boolean {
    if (!this.options.provider || !authorizationServer) return false
    return new Oauth2Client(this.options).isClientAttestationSupported({
      authorizationServerMetadata: authorizationServer,
    }).supported
  }

  /** A client that sends a wallet attestation, when the authorization server supports it. */
  private async authenticatedClient(
    authorizationServer: AuthorizationServerMetadata | undefined,
    instanceKey: KeyRef
  ): Promise<Openid4vciClient> {
    const { callbacks, client, clientId, provider } = this.options
    if (!provider || !authorizationServer || !this.usesWalletAttestation(authorizationServer)) return client

    const challenge = authorizationServer.challenge_endpoint
      ? await new Oauth2Client({ callbacks }).requestClientAttestationChallenge({
          authorizationServerMetadata: authorizationServer,
        })
      : undefined
    const signJws: CallbackContext['signJws'] = (_, input) => callbacks.signJws(signerFor(instanceKey), input)
    return new Openid4vciClient({
      callbacks: {
        ...callbacks,
        clientAuthentication: clientAuthenticationClientAttestationJwt({
          clientAttestationJwt: await provider.attestWallet({ clientId, publicJwk: instanceKey.publicJwk }),
          challenge: challenge?.challenge,
          callbacks: { generateRandom: callbacks.generateRandom, signJws },
        }),
      },
    })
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
    configurationId: string
    token: Awaited<ReturnType<Openid4vciClient['retrievePreAuthorizedCodeAccessTokenFromOffer']>>
    createKey: () => Promise<KeyRef>
  }): Promise<StoredCredential> {
    const { issuerMetadata, configurationId, token, createKey } = options
    const { client, formats, trust } = this.options
    const { credentialIssuer } = issuerMetadata
    const configuration = supportedConfiguration(issuerMetadata, configurationId)
    const format = FORMATS[String(configuration.format)] as CredentialFormatId

    const nonce = credentialIssuer.nonce_endpoint
      ? (await client.requestNonce({ issuerMetadata })).c_nonce
      : token.accessTokenResponse.c_nonce

    const batchSize = Math.min(credentialIssuer.batch_credential_issuance?.batch_size ?? 1, BATCH_SIZE)
    const unusedKeys: KeyRef[] = []
    for (let index = 0; index < batchSize; index++) unusedKeys.push(await createKey())

    const { credentialResponse } = await client.retrieveCredentials({
      issuerMetadata,
      credentialConfigurationId: configurationId,
      accessToken: token.accessTokenResponse.access_token,
      dpop: token.dpop,
      proofs: await this.createProofs({ issuerMetadata, configurationId, nonce, keys: unusedKeys }),
    })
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
      trust: await trust.evaluate({
        role: PID_TYPES.test(first.type) ? 'pid' : 'attestation',
        x5c: first.x5c,
      }),
      claims: first.claims,
      copies,
      createdAt: Date.now(),
    }
  }
}

function authorizationServerFor(offer: CredentialOfferObject, { authorizationServers }: IssuerMetadataResult) {
  const issuer = offer.grants?.[preAuthorizedCodeGrantIdentifier]?.authorization_server
  return issuer ? authorizationServers.find((server) => server.issuer === issuer) : authorizationServers[0]
}

/** How the issuer wants the keys to be proven. `attestation` is set when it needs a key attestation for that. */
function keyProof({ proof_types_supported: types }: CredentialConfigurationSupported) {
  if (!types || types.jwt) return { type: 'jwt', attestation: types?.jwt?.key_attestations_required } as const
  if (types.attestation) {
    return { type: 'attestation', attestation: types.attestation.key_attestations_required ?? {} } as const
  }
  throw new WalletError('unsupported', `The proof types '${Object.keys(types).join(', ')}' are not supported`)
}

function configurationName(id: string, configuration: CredentialConfigurationSupported | undefined): string {
  // OpenID4VCI 1.0 moved the display metadata into `credential_metadata`
  const metadata = configuration?.credential_metadata as { display?: unknown } | undefined
  return displayName(metadata?.display) ?? displayName(configuration?.display) ?? id
}

function supportedConfiguration(metadata: IssuerMetadataResult, id: string): CredentialConfigurationSupported {
  const configuration = metadata.credentialIssuer.credential_configurations_supported[id]
  if (!configuration) throw new WalletError('invalid_request', `The issuer does not describe the credential '${id}'`)
  if (!Object.hasOwn(FORMATS, String(configuration.format))) {
    throw new WalletError('unsupported', `The credential format '${configuration.format}' is not supported`)
  }
  return configuration
}
