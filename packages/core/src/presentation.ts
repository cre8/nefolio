import {
  extractEncryptionJwkFromJwks,
  isOpenid4vpAuthorizationRequestDcApi,
  isOpenid4vpAuthorizationRequestIae,
  type Openid4vpClient,
  type ResolvedOpenid4vpAuthorizationRequest,
} from '@openid4vc/openid4vp'
import { checkOverAsking } from '@owf/eudi-registration-certificate'
import { base64url } from '@owf/identity-common'
import { DcqlQuery } from 'dcql'
import type { WalletFetch } from './callbacks.ts'
import type { ClaimQuery } from './disclosure.ts'
import { WalletError, withErrorCode } from './error.ts'
import type { CredentialFormats } from './format.ts'
import { checkRegistration } from './registration.ts'
import type {
  PendingRequest,
  PresentationOption,
  PresentationView,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletStorage,
} from './types.ts'

type PresentationRequest = Extract<PendingRequest, { type: 'presentation' }>

const ENCRYPTION_ALGORITHMS = ['ECDH-ES']

/** Claims about the credential itself. They are always disclosed, and mean nothing to the user. */
const TECHNICAL_CLAIMS = new Set(['iss', 'iat', 'nbf', 'exp', 'cnf', 'vct', 'vct#integrity', 'status', '_sd_alg'])

export const userClaims = ({ format, claims }: Pick<StoredCredential, 'format' | 'claims'>) =>
  // An mdoc has the data about the credential itself outside of the claims
  format === 'mso_mdoc'
    ? claims
    : Object.fromEntries(Object.entries(claims).filter(([name]) => !TECHNICAL_CLAIMS.has(name)))

interface Match {
  queryId: string
  options: { credential: StoredCredential; claims: ClaimQuery[] }[]
}

/** The credentials that match each credential query to answer, or `undefined` when the request can't be satisfied. */
export function matchCredentials(dcqlQuery: unknown, credentials: StoredCredential[]): Match[] | undefined {
  const query = DcqlQuery.parse(dcqlQuery as DcqlQuery.Input)
  const result = DcqlQuery.query(
    query,
    credentials.map(({ format, type, claims }) =>
      format === 'mso_mdoc'
        ? {
            credential_format: format,
            doctype: type,
            namespaces: claims as Record<string, Record<string, unknown>>,
            cryptographic_holder_binding: true,
          }
        : { credential_format: format, vct: type, claims: claims as never, cryptographic_holder_binding: true }
    )
  )
  if (!result.can_be_satisfied) return undefined

  // Without credential sets every query has to be answered. Optional sets are left out, to not disclose more than needed
  const queryIds = result.credential_sets
    ? result.credential_sets.filter((set) => set.required).flatMap((set) => set.matching_options?.[0] ?? [])
    : query.credentials.map(({ id }) => id)

  return [...new Set(queryIds)].map((queryId) => {
    const credentialQuery = query.credentials.find(({ id }) => id === queryId)
    const match = result.credential_matches[queryId]
    if (!credentialQuery || !match?.success) throw new WalletError('no_matching_credential', 'No credential matches')

    const claims = (credentialQuery.claims ?? []) as ClaimQuery[]
    return {
      queryId,
      options: match.valid_credentials.map((valid) => ({
        credential: credentials[valid.input_credential_index] as StoredCredential,
        // The first claim set that matches is the one the verifier prefers (OpenID4VP 1.0 Section 6.4.1)
        claims: (valid.claims.valid_claim_sets[0].valid_claim_indexes ?? []).map(
          (index) => claims[index] as ClaimQuery
        ),
      })),
    }
  })
}

export class PresentationFlow {
  private readonly options: {
    client: Openid4vpClient
    formats: CredentialFormats
    storage: WalletStorage
    trust: TrustPolicy
    crypto: WalletCrypto
    fetch: WalletFetch
  }

  constructor(options: PresentationFlow['options']) {
    this.options = options
  }

  async receive(input: string, base: { id: string; createdAt: number }): Promise<PresentationRequest> {
    const { client } = this.options
    const resolved = await withErrorCode('invalid_request', 'The presentation request is not valid', async () =>
      client.resolveOpenid4vpAuthorizationRequest({
        authorizationRequestPayload: client.parseOpenid4vpAuthorizationRequest({ authorizationRequest: input }).params,
        responseMode: { type: 'direct_post' },
      })
    )

    const request = resolved.authorizationRequestPayload
    if (isOpenid4vpAuthorizationRequestDcApi(request) || isOpenid4vpAuthorizationRequestIae(request)) {
      throw new WalletError('unsupported', `The response mode '${request.response_mode}' is not supported`)
    }
    if (!resolved.dcql) throw new WalletError('unsupported', 'Only presentation requests with DCQL are supported')
    // It has to be shown to the user and be signed, so it can't be ignored (OpenID4VP 1.0 Section 8.4)
    if (resolved.transactionData) throw new WalletError('unsupported', 'Transaction data is not supported')

    return {
      ...base,
      type: 'presentation',
      // Metadata can come from `client_metadata_uri`, and the response is encrypted with it
      request: { ...request, client_metadata: resolved.client.clientMetadata },
      clientId: resolved.client.effective,
      view: await this.createView(base.id, resolved),
    }
  }

  private async createView(id: string, resolved: ResolvedOpenid4vpAuthorizationRequest): Promise<PresentationView> {
    const { client, dcql, jar } = resolved
    const matches = await withErrorCode('invalid_request', 'The DCQL query is not valid', async () =>
      matchCredentials(dcql?.query, await this.options.storage.listCredentials())
    )
    const { trust, crypto, fetch } = this.options
    const x5c = 'x5c' in client ? client.x5c : undefined
    const trustResult = await trust.evaluate({ role: 'access', x5c })
    const name = client.clientMetadata?.client_name

    return {
      type: 'presentation',
      id,
      verifier: {
        identifier: client.effective,
        name: trustResult.name ?? (typeof name === 'string' ? name : undefined),
        signed: jar?.signer !== undefined,
        trust: trustResult,
        registration: await checkRegistration({
          info: resolved.authorizationRequestPayload.verifier_info,
          x5c,
          findUnregistered: ({ credentials }) => checkOverAsking(dcql?.query, credentials).issues,
          trust,
          crypto,
          fetch,
        }),
      },
      satisfiable: matches !== undefined,
      queries: await Promise.all(
        (matches ?? []).map(async ({ queryId, options }) => ({
          queryId,
          options: await Promise.all(options.map((option) => this.createOption(option))),
        }))
      ),
    }
  }

  /** Reads the claims back from the presentation, so the user sees what is sent and not what was asked for. */
  private async createOption({ credential, claims }: Match['options'][number]): Promise<PresentationOption> {
    const { format } = credential
    const handler = this.options.formats[format]
    const presentation = await handler.present(credential.copies[0]?.encoded ?? '', claims)
    return {
      credentialId: credential.id,
      name: credential.name,
      format,
      disclosedClaims: userClaims({ format, claims: await handler.claims(presentation) }),
    }
  }

  /** `selection` is the credential to present for each query, by default the first option of the view. */
  async approve(
    pending: PresentationRequest,
    selection: Record<string, string> = {}
  ): Promise<{ redirectUri?: string }> {
    const { storage, formats } = this.options
    const matches = matchCredentials(pending.request.dcql_query, await storage.listCredentials())
    if (!matches) throw new WalletError('no_matching_credential', 'No credential matches the request')

    const vpToken: Record<string, [string]> = {}
    for (const { queryId, options } of matches) {
      // The view is what the user agreed to, so the first option of the view and not of the new match
      const shown = pending.view.queries.find((query) => query.queryId === queryId)
      const credentialId = selection[queryId] ?? shown?.options[0]?.credentialId
      const option = options.find(({ credential }) => credential.id === credentialId)
      if (!option || !shown?.options.some((option) => option.credentialId === credentialId)) {
        throw new WalletError('no_matching_credential', `The selected credential can't be used for '${queryId}'`)
      }

      const { credential, claims } = option
      const copy = credential.copies.reduce((least, copy) => (copy.uses < least.uses ? copy : least))
      vpToken[queryId] = [
        await formats[credential.format].present(copy.encoded, claims, {
          keyId: copy.keyId,
          clientId: pending.clientId,
          nonce: pending.request.nonce,
          responseUri: pending.request.response_uri,
          encryptionJwk: encryptionJwk(pending.request),
        }),
      ]
      // Before it is sent: the verifier can have received the copy even when the response fails
      copy.uses++
      await storage.saveCredential(credential)
    }

    return this.submit(pending, { vp_token: vpToken })
  }

  async decline(pending: PresentationRequest): Promise<void> {
    await this.submit(pending, { error: 'access_denied', error_description: 'The user declined the request' })
  }

  private async submit(
    { request }: PresentationRequest,
    payload: { vp_token: Record<string, [string]> } | { error: string; error_description: string }
  ): Promise<{ redirectUri?: string }> {
    const { client, crypto } = this.options
    return withErrorCode('verifier_error', 'The response could not be sent to the verifier', async () => {
      const encrypt = request.response_mode === 'direct_post.jwt' && 'vp_token' in payload
      const { authorizationResponsePayload, jarm } = await client.createOpenid4vpAuthorizationResponse({
        authorizationRequestPayload: request,
        authorizationResponsePayload: payload as { vp_token: Record<string, [string]> },
        jarm: encrypt
          ? {
              encryption: {
                nonce: base64url.encode(await crypto.generateRandom(16)),
                // An mdoc presentation has signed the thumbprint of this key
                jwk: encryptionJwk(request),
              },
              serverMetadata: {
                authorization_signing_alg_values_supported: [],
                authorization_encryption_alg_values_supported: ENCRYPTION_ALGORITHMS,
                authorization_encryption_enc_values_supported: ['A256GCM', 'A128GCM', 'A128CBC-HS256'],
              },
            }
          : undefined,
      })
      const { response } = await client.submitOpenid4vpAuthorizationResponse({
        authorizationRequestPayload: request,
        authorizationResponsePayload,
        jarm,
      })
      if (!response.ok) {
        throw new WalletError('verifier_error', `The verifier rejected the response with status ${response.status}`)
      }

      const body = (await response.json().catch(() => undefined)) as { redirect_uri?: unknown } | undefined
      return { redirectUri: webUrl(body?.redirect_uri) }
    })
  }
}

/** The key of the verifier the response is encrypted to, or `undefined` when the response is not encrypted. */
function encryptionJwk(request: PresentationRequest['request']) {
  const jwks = request.client_metadata?.jwks
  if (request.response_mode !== 'direct_post.jwt' || !jwks) return undefined
  return extractEncryptionJwkFromJwks(jwks, { supportedAlgValues: ENCRYPTION_ALGORITHMS })
}

/** The client navigates to this URL, so schemes such as `javascript:` are dropped. */
function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined
  return ['https:', 'http:'].includes(new URL(value).protocol) ? value : undefined
}
