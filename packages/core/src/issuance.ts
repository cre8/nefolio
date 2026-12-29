import { Oauth2Client, preAuthorizedCodeGrantIdentifier } from '@openid4vc/oauth2'
import type { CredentialConfigurationSupported, IssuerMetadataResult, Openid4vciClient } from '@openid4vc/openid4vci'
import { type createCallbacks, randomId, signerFor } from './callbacks.ts'
import { WalletError, withErrorCode } from './error.ts'
import type { SdJwtVcHolder } from './sd-jwt-vc.ts'
import type {
  KeyRef,
  KeyStore,
  PendingRequest,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletStorage,
} from './types.ts'

type OfferRequest = Extract<PendingRequest, { type: 'offer' }>

/** How many copies of a credential are requested when the issuer supports batches. */
const BATCH_SIZE = 5
const SD_JWT_VC_FORMATS = ['dc+sd-jwt', 'vc+sd-jwt']

const displayName = (display: unknown): string | undefined => {
  const name = Array.isArray(display) ? display[0]?.name : undefined
  return typeof name === 'string' ? name : undefined
}

export class IssuanceFlow {
  private readonly options: {
    client: Openid4vciClient
    callbacks: ReturnType<typeof createCallbacks>
    crypto: WalletCrypto
    holder: SdJwtVcHolder
    keys: KeyStore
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

    const identifier = offer.credential_issuer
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
          name: displayName(issuerMetadata.credentialIssuer.display),
          signed: false,
          trust: await trust.evaluate({ role: 'issuer', identifier }),
        },
        credentials: offer.credential_configuration_ids.map((configurationId) => ({
          configurationId,
          name: configurationName(configurationId, supportedConfiguration(issuerMetadata, configurationId)),
        })),
        txCode: grant.tx_code && {
          inputMode: grant.tx_code.input_mode ?? 'numeric',
          length: grant.tx_code.length,
          description: grant.tx_code.description,
        },
      },
    }
  }

  async approve({ offer, issuerMetadata }: OfferRequest, txCode?: string): Promise<StoredCredential[]> {
    const { client, callbacks, keys, storage } = this.options
    const createdKeys: KeyRef[] = []
    const createKey = async () => {
      const key = await keys.create()
      createdKeys.push(key)
      return key
    }

    const credentials: StoredCredential[] = []
    try {
      await withErrorCode('issuer_error', 'The credential could not be received', async () => {
        const authorizationServer = issuerMetadata.authorizationServers.find(
          ({ issuer }) => issuer === (offer.grants?.[preAuthorizedCodeGrantIdentifier]?.authorization_server ?? issuer)
        )
        const dpopSupported =
          authorizationServer !== undefined &&
          new Oauth2Client({ callbacks }).isDpopSupported({ authorizationServerMetadata: authorizationServer })
            .supported

        const token = await client.retrievePreAuthorizedCodeAccessTokenFromOffer({
          credentialOffer: offer,
          issuerMetadata,
          txCode,
          dpop: dpopSupported ? { signer: signerFor(await createKey()) } : undefined,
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

  private async retrieve(options: {
    issuerMetadata: IssuerMetadataResult
    configurationId: string
    token: Awaited<ReturnType<Openid4vciClient['retrievePreAuthorizedCodeAccessTokenFromOffer']>>
    createKey: () => Promise<KeyRef>
  }): Promise<StoredCredential> {
    const { issuerMetadata, configurationId, token, createKey } = options
    const { client, holder, trust } = this.options
    const { credentialIssuer } = issuerMetadata

    const nonce = credentialIssuer.nonce_endpoint
      ? (await client.requestNonce({ issuerMetadata })).c_nonce
      : token.accessTokenResponse.c_nonce

    const batchSize = Math.min(credentialIssuer.batch_credential_issuance?.batch_size ?? 1, BATCH_SIZE)
    const copyKeys: KeyRef[] = []
    const proofs: string[] = []
    for (let index = 0; index < batchSize; index++) {
      const key = await createKey()
      const { jwt } = await client.createCredentialRequestJwtProof({
        issuerMetadata,
        credentialConfigurationId: configurationId,
        nonce,
        signer: signerFor(key),
      })
      copyKeys.push(key)
      proofs.push(jwt)
    }

    const { credentialResponse } = await client.retrieveCredentials({
      issuerMetadata,
      credentialConfigurationId: configurationId,
      accessToken: token.accessTokenResponse.access_token,
      dpop: token.dpop,
      proofs: { jwt: proofs as [string, ...string[]] },
    })
    const issued =
      credentialResponse.credentials ?? (credentialResponse.credential ? [credentialResponse.credential] : [])
    if (issued.length === 0) throw new WalletError('unsupported', 'Deferred issuance is not supported')

    const copies: { compact: string; keyId: string; uses: number }[] = []
    let first: Awaited<ReturnType<SdJwtVcHolder['verifyIssued']>> | undefined
    for (const [index, entry] of issued.entries()) {
      const compact = typeof entry === 'object' && 'credential' in entry ? entry.credential : entry
      const key = copyKeys[index]
      if (typeof compact !== 'string' || !key)
        throw new WalletError('issuer_error', 'Unexpected credential in response')
      const verified = await holder.verifyIssued(compact, key.publicJwk)
      first ??= verified
      copies.push({ compact, keyId: key.keyId, uses: 0 })
    }
    if (!first) throw new WalletError('issuer_error', 'The issuer returned no credential')

    return {
      id: await randomId(this.options.crypto),
      name: configurationName(configurationId, credentialIssuer.credential_configurations_supported[configurationId]),
      vct: first.payload.vct,
      credentialIssuer: credentialIssuer.credential_issuer,
      trust: await trust.evaluate({
        role: 'issuer',
        identifier: typeof first.payload.iss === 'string' ? first.payload.iss : credentialIssuer.credential_issuer,
        x5c: first.x5c,
      }),
      claims: first.payload,
      copies,
      createdAt: Date.now(),
    }
  }
}

function configurationName(id: string, configuration: CredentialConfigurationSupported | undefined): string {
  // OpenID4VCI 1.0 moved the display metadata into `credential_metadata`
  const metadata = configuration?.credential_metadata as { display?: unknown } | undefined
  return displayName(metadata?.display) ?? displayName(configuration?.display) ?? id
}

function supportedConfiguration(metadata: IssuerMetadataResult, id: string): CredentialConfigurationSupported {
  const configuration = metadata.credentialIssuer.credential_configurations_supported[id]
  if (!configuration) throw new WalletError('invalid_request', `The issuer does not describe the credential '${id}'`)
  if (!SD_JWT_VC_FORMATS.includes(String(configuration.format))) {
    throw new WalletError('unsupported', `The credential format '${configuration.format}' is not supported`)
  }
  return configuration
}
