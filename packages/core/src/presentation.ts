import {
  extractEncryptionJwkFromJwks,
  isOpenid4vpAuthorizationRequestDcApi,
  isOpenid4vpAuthorizationRequestIae,
  type Openid4vpClient,
  type ResolvedOpenid4vpAuthorizationRequest,
} from '@openid4vc/openid4vp'
import { checkOverAsking } from '@owf/eudi-registration-certificate'
import { base64url, hex } from '@owf/identity-common'
import { parseCertificate } from '@owf/x509'
import { DcqlQuery } from 'dcql'
import type { WalletFetch } from './callbacks.ts'
import type { ClaimQuery } from './disclosure.ts'
import { WalletError, withErrorCode } from './error.ts'
import type { CredentialFormats, CredentialInfo } from './format.ts'
import { checkRegistration, registeredName } from './registration.ts'
import { choicesFor, readTransactions, transactionClaims } from './transaction.ts'
import type {
  CredentialCopy,
  DcApiProtocol,
  DcApiRequest,
  DcApiResponse,
  PendingRequest,
  PresentationOption,
  PresentationView,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletStorage,
} from './types.ts'

export interface PresentationSelection {
  /** The credential for each query, or a list of them where the view says `multiple`. */
  selection?: Record<string, string | string[]>
  choices?: number[]
}

const DC_API_PROTOCOLS: DcApiProtocol[] = ['openid4vp-v1-signed', 'openid4vp-v1-unsigned']

/** What came of an answer: where the verifier wants the user to go, or what the client has to deliver to it. */
interface Submission {
  redirectUri?: string
  response?: DcApiResponse
}

type PresentationRequest = Extract<PendingRequest, { type: 'presentation' }>

const ENCRYPTION_ALGORITHMS = ['ECDH-ES']

/** Claims about the credential itself. They are always disclosed, and mean nothing to the user. */
const TECHNICAL_CLAIMS = new Set(['iss', 'iat', 'nbf', 'exp', 'cnf', 'vct', 'vct#integrity', 'status', '_sd_alg'])

export const userClaims = ({ format, claims }: Pick<StoredCredential, 'format' | 'claims'>) =>
  // An mdoc has the data about the credential itself outside of the claims
  format === 'mso_mdoc'
    ? claims
    : Object.fromEntries(Object.entries(claims).filter(([name]) => !TECHNICAL_CLAIMS.has(name)))

/** Whether anyone with a copy of the credential could use it, as it is not bound to a key of the wallet. */
export const isUnbound = ({ copies }: Pick<StoredCredential, 'copies'>) =>
  copies.some(({ keyId }) => keyId === undefined)

interface Match {
  queryId: string
  /** Whether the verifier accepts more than one credential for it (OpenID4VP 1.0 Section 6.1). */
  multiple: boolean
  options: { credential: StoredCredential; claims: ClaimQuery[] }[]
}

interface Matches {
  /** Every credential query that is in one of the choices. */
  queries: Match[]
  choices: PresentationView['choices']
}

type Authority = NonNullable<DcqlQuery.Output['credentials'][number]['trusted_authorities']>[number]

/** The credentials that match each credential query, or `undefined` when the request can't be satisfied. */
export async function matchCredentials(
  dcqlQuery: unknown,
  credentials: StoredCredential[],
  isFrom: (credential: StoredCredential, authority: Authority) => Promise<boolean> = async () => false
): Promise<Matches | undefined> {
  const query = DcqlQuery.parse(dcqlQuery as DcqlQuery.Input)

  // `dcql` compares the authorities as text, which doesn't work for a trust list. So the authorities are checked here,
  // and each credential gets the ids of the queries that accept its issuer as the text to compare
  const acceptedBy = await Promise.all(
    credentials.map(async (credential) => {
      const accepted: string[] = []
      for (const { id, trusted_authorities: authorities = [] } of query.credentials) {
        for (const authority of authorities) {
          if (!accepted.includes(id) && (await isFrom(credential, authority))) accepted.push(id)
        }
      }
      return accepted
    })
  )
  const result = DcqlQuery.query(
    {
      ...query,
      credentials: query.credentials.map((credentialQuery) =>
        credentialQuery.trusted_authorities
          ? { ...credentialQuery, trusted_authorities: [{ type: 'aki', values: [credentialQuery.id] }] }
          : credentialQuery
      ) as typeof query.credentials,
    },
    credentials.map(({ format, type, claims, copies }, index) => {
      const [first, ...rest] = acceptedBy[index] ?? []
      const authority = first === undefined ? undefined : { type: 'aki' as const, values: [first, ...rest] as never }
      return format === 'mso_mdoc'
        ? {
            credential_format: format,
            doctype: type,
            namespaces: claims as Record<string, Record<string, unknown>>,
            cryptographic_holder_binding: true,
            authority,
          }
        : {
            credential_format: format,
            vct: type,
            claims: claims as never,
            // A query requires it unless it says otherwise (OpenID4VP 1.0 Section 6.1)
            cryptographic_holder_binding: !isUnbound({ copies }),
            authority,
          }
    })
  )
  if (!result.can_be_satisfied) return undefined

  // Without credential sets every query has to be answered. Optional sets are left out, to not disclose more than needed
  const choices: Matches['choices'] = result.credential_sets
    ? result.credential_sets.filter((set) => set.required).map((set) => set.matching_options ?? [])
    : [[query.credentials.map(({ id }) => id)]]

  const queries = [...new Set(choices.flat(2))].map((queryId) => {
    const credentialQuery = query.credentials.find(({ id }) => id === queryId)
    const match = result.credential_matches[queryId]
    if (!credentialQuery || !match?.success) throw new WalletError('no_matching_credential', 'No credential matches')

    const claims = (credentialQuery.claims ?? []) as ClaimQuery[]
    return {
      queryId,
      multiple: credentialQuery.multiple,
      options: match.valid_credentials.map((valid) => ({
        credential: credentials[valid.input_credential_index] as StoredCredential,
        // The first claim set that matches is the one the verifier prefers (OpenID4VP 1.0 Section 6.4.1)
        claims: (valid.claims.valid_claim_sets[0].valid_claim_indexes ?? []).map(
          (index) => claims[index] as ClaimQuery
        ),
      })),
    }
  })
  return { queries, choices }
}

const cannotUse = (queryId: string) =>
  new WalletError('no_matching_credential', `The selected credential can't be used for '${queryId}'`)

/**
 * What the user agreed to: by default the first alternative for each choice, with the first credential of each query. A
 * query is in it once for each credential that is selected for it.
 */
export function selectedOptions(
  view: PresentationView,
  { selection = {}, choices = [] }: PresentationSelection = {}
): { queryId: string; option: PresentationOption }[] {
  const queryIds = view.choices.flatMap((alternatives, index) => {
    const chosen = alternatives[choices[index] ?? 0]
    if (!chosen) throw new WalletError('invalid_request', 'The request does not have this choice')
    return chosen
  })
  const unknown = Object.keys(selection).find((id) => !view.queries.some(({ queryId }) => queryId === id))
  if (unknown !== undefined) throw new WalletError('invalid_request', `The request does not ask for '${unknown}'`)

  return [...new Set(queryIds)].flatMap((queryId) => {
    const { options = [], multiple = false } = view.queries.find((query) => query.queryId === queryId) ?? {}
    // The verifier chooses the id, so it can be the name of something that every object has
    const selected = Object.hasOwn(selection, queryId) ? selection[queryId] : options[0]?.credentialId
    const credentialIds = [selected ?? []].flat()
    if (credentialIds.length === 0) throw cannotUse(queryId)
    if (credentialIds.length > 1 && !multiple) {
      throw new WalletError('invalid_request', `Only one credential can be shared for '${queryId}'`)
    }
    if (new Set(credentialIds).size < credentialIds.length) {
      throw new WalletError('invalid_request', `A credential was selected twice for '${queryId}'`)
    }
    return credentialIds.map((credentialId) => {
      const option = options.find((option) => option.credentialId === credentialId)
      if (!option) throw cannotUse(queryId)
      return { queryId, option }
    })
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
    /** Refuse verifiers without a trusted certificate, instead of showing that they have none. */
    requireTrustedVerifiers?: boolean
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

    if (isOpenid4vpAuthorizationRequestDcApi(resolved.authorizationRequestPayload)) {
      throw new WalletError('unsupported', 'This request is only for the Digital Credentials API')
    }
    return this.toPending(resolved, base)
  }

  /** The same for a request that a website passed to the Digital Credentials API (OpenID4VP 1.0 Appendix A). */
  async receiveDcApi(
    { protocol: name, data, origin }: DcApiRequest,
    base: { id: string; createdAt: number }
  ): Promise<PresentationRequest> {
    const protocol = DC_API_PROTOCOLS.find((protocol) => protocol === name)
    if (!protocol) throw new WalletError('unsupported', `The protocol '${name}' is not supported`)
    if (!isWebOrigin(origin)) throw new WalletError('invalid_request', 'The origin of the website is not valid')
    // Otherwise an unsigned request could pass as a signed one, or the other way around
    if ((protocol === 'openid4vp-v1-signed') !== (typeof data.request === 'string')) {
      throw new WalletError('invalid_request', `The request is not one of the protocol '${protocol}'`)
    }

    const { client } = this.options
    const resolved = await withErrorCode('invalid_request', 'The presentation request is not valid', async () =>
      client.resolveOpenid4vpAuthorizationRequest({
        authorizationRequestPayload: client.parseOpenid4vpAuthorizationRequest({ authorizationRequest: data }).params,
        responseMode: { type: 'dc_api', expectedOrigin: origin },
      })
    )
    const pending = await this.toPending(resolved, base)
    return {
      ...pending,
      // The audience is the website, also for a signed request (Appendix A.4)
      clientId: `origin:${origin}`,
      dcApi: { protocol, origin },
      view: { ...pending.view, website: origin },
    }
  }

  private async toPending(
    resolved: ResolvedOpenid4vpAuthorizationRequest,
    base: { id: string; createdAt: number }
  ): Promise<PresentationRequest> {
    const request = resolved.authorizationRequestPayload
    if (isOpenid4vpAuthorizationRequestIae(request)) {
      throw new WalletError('unsupported', `The response mode '${request.response_mode}' is not supported`)
    }
    if (!resolved.dcql) throw new WalletError('unsupported', 'Only presentation requests with DCQL are supported')

    return {
      ...base,
      type: 'presentation',
      // Metadata can come from `client_metadata_uri`, and the response is encrypted with it
      request: { ...request, client_metadata: resolved.client.clientMetadata },
      clientId: resolved.client.effective,
      view: await this.createView(base.id, resolved),
    }
  }

  /** Those that are still valid first, and of those the newest. */
  private async match(dcqlQuery: unknown): Promise<Matches | undefined> {
    const { formats, storage, trust } = this.options
    const credentials = await storage.listCredentials()
    const infos = new Map<string, CredentialInfo>(
      credentials.map(({ id, format, copies }) => [id, formats[format].inspect(copies[0]?.encoded ?? '')])
    )
    const matches = await matchCredentials(dcqlQuery, credentials, async ({ id }, authority) => {
      const { x5c } = infos.get(id) ?? {}
      if (!x5c?.length) return false
      if (authority.type === 'aki') {
        const identifiers = x5c.map((certificate) => parseCertificate(certificate).authorityKeyIdentifier)
        return authority.values.some((value) => identifiers.includes(hex.encode(base64url.decode(value))))
      }
      if (authority.type !== 'etsi_tl') return false
      for (const url of authority.values) if (await trust.isListed?.({ url, x5c })) return true
      return false
    })

    const isExpired = ({ id }: StoredCredential) =>
      Number((infos.get(id)?.validUntil?.getTime() ?? Infinity) < Date.now())
    for (const { options } of matches?.queries ?? []) {
      options.sort(({ credential: a }, { credential: b }) => isExpired(a) - isExpired(b) || b.createdAt - a.createdAt)
    }
    return matches
  }

  private async createView(id: string, resolved: ResolvedOpenid4vpAuthorizationRequest): Promise<PresentationView> {
    const { client, dcql, jar } = resolved
    const matches = await withErrorCode('invalid_request', 'The DCQL query is not valid', async () =>
      this.match(dcql?.query)
    )
    const transactions = transactionsOf(resolved.authorizationRequestPayload)
    const { trust, crypto, fetch } = this.options
    const x5c = 'x5c' in client ? client.x5c : undefined
    const trustResult = await trust.evaluate({ role: 'access', x5c })
    if (this.options.requireTrustedVerifiers && !trustResult.trusted) {
      throw new WalletError(
        'untrusted',
        `The verifier is not trusted, so the request was refused. ${trustResult.reason}`
      )
    }
    const name = client.clientMetadata?.client_name
    const registration = await checkRegistration({
      info: resolved.authorizationRequestPayload.verifier_info,
      x5c,
      findUnregistered: ({ credentials }) => checkOverAsking(dcql?.query, credentials).issues,
      trust,
      crypto,
      fetch,
    })

    return {
      type: 'presentation',
      id,
      verifier: {
        identifier: client.effective,
        name: registeredName(registration) ?? trustResult.name ?? (typeof name === 'string' ? name : undefined),
        signed: jar?.signer !== undefined,
        trust: trustResult,
        registration,
      },
      satisfiable: matches !== undefined,
      queries: await Promise.all(
        (matches?.queries ?? []).map(async ({ queryId, multiple, options }) => ({
          queryId,
          // Only one credential may confirm a transaction (Section 5.1), and the user has to know which one it is
          multiple: multiple && !transactions.some(({ queryIds }) => queryIds.includes(queryId)),
          options: await Promise.all(options.map((option) => this.createOption(option))),
        }))
      ),
      choices: matches ? choicesFor(transactions, matches.choices) : [],
      transactions: transactions.length > 0 ? transactions.map(({ transaction }) => transaction) : undefined,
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
      claimLabels: credential.claimLabels,
      unbound: isUnbound(credential) || undefined,
      disclosedClaims: userClaims({ format, claims: await handler.claims(presentation) }),
    }
  }

  /**
   * `choices` is the alternative to present for each of the choices of the view, and `selection` the credentials for each
   * query. By default that is the first. Nothing is sent unless all of them can be presented.
   */
  async approve(pending: PresentationRequest, { selection, choices }: PresentationSelection = {}): Promise<Submission> {
    const { formats } = this.options
    const matches = await this.match(pending.request.dcql_query)
    if (!matches) throw new WalletError('no_matching_credential', 'No credential matches the request')

    const selected = selectedOptions(pending.view, { selection, choices })
    const claimsToSign = await transactionClaims(
      transactionsOf(pending.request),
      selected.map(({ queryId }) => queryId),
      { crypto: this.options.crypto, responseMode: pending.request.response_mode ?? 'fragment' }
    )
    // All of them are looked up before the first copy is taken, so that none is used up when one is gone
    const toPresent = selected.map(({ queryId, option: shown }) => {
      const options = matches.queries.find((query) => query.queryId === queryId)?.options ?? []
      const option = options.find(({ credential }) => credential.id === shown.credentialId)
      if (!option) throw cannotUse(queryId)
      return { queryId, ...option }
    })
    const vpToken = new Map<string, string[]>()
    for (const { queryId, credential, claims } of toPresent) {
      const copy = await this.takeCopy(credential)
      // Also for a verifier that doesn't require it, which OpenID4VP allows (Appendix B.3): it protects the user
      const binding = copy.keyId !== undefined && {
        keyId: copy.keyId,
        clientId: pending.clientId,
        nonce: pending.request.nonce,
        responseUri: isOpenid4vpAuthorizationRequestDcApi(pending.request) ? undefined : pending.request.response_uri,
        origin: pending.dcApi?.origin,
        encryptionJwk: encryptionJwk(pending.request),
        claims: claimsToSign.get(queryId),
      }
      const presentation = await formats[credential.format].present(copy.encoded, claims, binding || undefined)
      vpToken.set(queryId, [...(vpToken.get(queryId) ?? []), presentation])
    }

    return this.submit(pending, { vp_token: Object.fromEntries(vpToken) })
  }

  /**
   * The copy that was used least, which counts as used from now on. That is before it is sent, as the verifier can have
   * received it even when the response fails, and so that another client doesn't take the same one.
   */
  private async takeCopy(credential: StoredCredential): Promise<CredentialCopy> {
    let taken: CredentialCopy | undefined
    await this.options.storage.updateCredential(credential.id, (current) => {
      const copy = current.copies.reduce((least, copy) => (copy.uses < least.uses ? copy : least))
      taken = copy
      return {
        ...current,
        copies: current.copies.map((other) => (other === copy ? { ...copy, uses: copy.uses + 1 } : other)),
      }
    })
    // It can have been deleted or renewed since it was read, and then have other data in it
    if (!taken || !credential.copies.some(({ encoded }) => encoded === taken?.encoded)) {
      throw new WalletError('request_not_found', 'The credential just changed. Try it again')
    }
    return taken
  }

  async decline(pending: PresentationRequest): Promise<void> {
    // The client cancels the call of the website. An error would tell it more than that, see the privacy considerations
    if (pending.dcApi) return
    await this.submit(pending, { error: 'access_denied', error_description: 'The user declined the request' })
  }

  private async submit(
    { request, dcApi }: PresentationRequest,
    payload: { vp_token: Record<string, string[]> } | { error: string; error_description: string }
  ): Promise<Submission> {
    const { client, crypto } = this.options
    return withErrorCode('verifier_error', 'The response could not be sent to the verifier', async () => {
      const encrypt = isEncrypted(request) && 'vp_token' in payload
      const { authorizationResponsePayload, jarm } = await client.createOpenid4vpAuthorizationResponse({
        authorizationRequestPayload: request,
        origin: dcApi?.origin,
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
      if (dcApi || isOpenid4vpAuthorizationRequestDcApi(request)) {
        if (!dcApi) throw new Error('The request did not come over the Digital Credentials API')
        const data = jarm ? { response: jarm.responseJwt } : { ...authorizationResponsePayload }
        return { response: { protocol: dcApi.protocol, data } }
      }
      const { response } = await client.submitOpenid4vpAuthorizationResponse({
        authorizationRequestPayload: request,
        authorizationResponsePayload,
        jarm,
      })
      const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined
      const redirectUri = webUrl(body?.redirect_uri)
      // Some verifiers only tell the page the user returns to that they did not accept the presentation
      const problem = 'vp_token' in payload && redirectUri ? new URL(redirectUri).searchParams : undefined
      const reason = [body?.error_description, body?.message, problem?.get('error_description')].find(
        (text) => typeof text === 'string'
      )
      if (!response.ok || problem?.has('error')) {
        const status = response.ok ? '' : ` with status ${response.status}`
        throw new WalletError(
          'verifier_error',
          `The verifier rejected the response${status}${reason ? `: ${reason}` : ''}`
        )
      }
      return { redirectUri }
    })
  }
}

const transactionsOf = ({ transaction_data, dcql_query }: { transaction_data?: string[]; dcql_query?: unknown }) =>
  readTransactions(transaction_data, (dcql_query as DcqlQuery.Input | undefined)?.credentials ?? [])

const isEncrypted = ({ response_mode: mode }: PresentationRequest['request']) =>
  mode === 'direct_post.jwt' || mode === 'dc_api.jwt'

/** The key of the verifier the response is encrypted to, or `undefined` when the response is not encrypted. */
function encryptionJwk(request: PresentationRequest['request']) {
  const jwks = request.client_metadata?.jwks
  if (!isEncrypted(request) || !jwks) return undefined
  return extractEncryptionJwkFromJwks(jwks, { supportedAlgValues: ENCRYPTION_ALGORITHMS })
}

/** The API only exists on https websites, and on this computer. */
function isWebOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false
  const url = new URL(origin)
  return url.origin === origin && (url.protocol === 'https:' || url.hostname === 'localhost')
}

/** The client navigates to this URL, so schemes such as `javascript:` are dropped. */
function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined
  return ['https:', 'http:'].includes(new URL(value).protocol) ? value : undefined
}
