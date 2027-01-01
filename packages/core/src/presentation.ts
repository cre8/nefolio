import {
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
import { createVpToken, encryptionJwk, isEncrypted, isIsoMdoc } from './encrypted-response.ts'
import { WalletError, withErrorCode } from './error.ts'
import type { CredentialFormats, CredentialInfo, PresentationBinding } from './format.ts'
import { type DocumentQueries, readDeviceRequest, verifyIsoMdocRequest } from './iso-mdoc.ts'
import { isRefusal, type PresentationMistake } from './mistakes.ts'
import { checkRegistration, registeredName } from './registration.ts'
import { postForRequestObject } from './request-uri.ts'
import { choicesFor, readTransactions, transactionClaims } from './transaction.ts'
import type {
  ApprovedPresentation,
  CopyToPresent,
  CredentialCopy,
  CredentialFormatId,
  DcApiRequest,
  DcApiResponse,
  OpenId4VpDcApiProtocol,
  OpenId4VpRequest,
  PartyView,
  PendingRequest,
  PresentationOption,
  PresentationRequest,
  PresentationView,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletStorage,
} from './types.ts'
import { changeClaim } from './wrong-presentation.ts'

export interface PresentationSelection {
  /** The credential for each query, or a list of them where the view says `multiple`. */
  selection?: Record<string, string | string[]>
  choices?: number[]
  /** What to do wrong, for someone who tests the verifier. The user confirms it with the rest. */
  mistake?: PresentationMistake
}

const OPENID4VP_PROTOCOLS: OpenId4VpDcApiProtocol[] = ['openid4vp-v1-signed', 'openid4vp-v1-unsigned']

/** What came of an answer: where the verifier wants the user to go, or what the client has to deliver to it. */
interface Submission {
  redirectUri?: string
  response?: DcApiResponse
}

type Base = Pick<PendingRequest, 'id' | 'createdAt'>

/** Claims about the credential itself. They are always disclosed, and mean nothing to the user. */
const TECHNICAL_CLAIMS = new Set([
  'iss',
  'iat',
  'nbf',
  'exp',
  'cnf',
  'vct',
  'vct#integrity',
  'transaction_data_types',
  'status',
  '_sd_alg',
])

export const userClaims = ({ format, claims }: Pick<StoredCredential, 'format' | 'claims'>) =>
  // An mdoc has the data about the credential itself outside of the claims
  format === 'mso_mdoc'
    ? claims
    : Object.fromEntries(Object.entries(claims).filter(([name]) => !TECHNICAL_CLAIMS.has(name)))

/** The types of the transactions that a credential for this query can confirm. */
const transactionTypesFor = (transactions: ReturnType<typeof transactionsOf>, queryId: string): string[] =>
  transactions.flatMap(({ transaction, queryIds }) => (queryIds.includes(queryId) ? transaction.type : []))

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

/** The URLs of all trust lists that a query names, in its order. */
const namedLists = (dcqlQuery: unknown): string[] =>
  DcqlQuery.parse(dcqlQuery as DcqlQuery.Input)
    .credentials.flatMap(({ trusted_authorities: authorities = [] }) => authorities)
    .flatMap(({ type, values }) => (type === 'etsi_tl' ? values : []))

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

/**
 * The same for a request of the protocol `org-iso-mdoc`, which is only for mdocs. An element that a credential doesn't have
 * is replaced by the first of its alternatives that the credential has all of.
 */
export function matchDocuments(
  { queries, choices }: DocumentQueries,
  credentials: StoredCredential[],
  authoritiesOf: (credential: StoredCredential) => (string | undefined)[] = () => []
): Matches | undefined {
  const has = ({ claims }: StoredCredential, path: ClaimQuery['path']) => {
    const [namespace, element] = path.map(String)
    const elements = Object.hasOwn(claims, namespace ?? '') ? (claims[namespace ?? ''] as Record<string, unknown>) : {}
    return Object.hasOwn(elements, element ?? '')
  }

  const matches = queries.map(({ id, docType, elements, partial, issuers }): Match => {
    const options = credentials.flatMap((credential) => {
      if (credential.format !== 'mso_mdoc' || credential.type !== docType || isUnbound(credential)) return []
      if (issuers && !authoritiesOf(credential).some((authority) => authority && issuers.includes(authority))) return []
      const found = elements.flatMap(({ path, alternatives }) => {
        const paths = [[path], ...alternatives].find((paths) => paths.every((path) => has(credential, path)))
        return paths ? [paths] : []
      })
      if (found.length === 0 || (!partial && found.length < elements.length)) return []
      const claims = new Map(found.flat().map((path) => [JSON.stringify(path), { path }]))
      return [{ credential, claims: [...claims.values()] }]
    })
    return { queryId: id, multiple: false, options }
  })

  const canAnswer = (id: string) => matches.some(({ queryId, options }) => queryId === id && options.length > 0)
  const possible = choices.map((alternatives) => alternatives.filter((ids) => ids.every(canAnswer)))
  if (possible.some((alternatives) => alternatives.length === 0)) return undefined
  const used = new Set(possible.flat(2))
  return { queries: matches.filter(({ queryId }) => used.has(queryId)), choices: possible }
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

/** The one that is presented next. */
const leastUsed = (copies: CredentialCopy[]) => copies.reduce((least, copy) => (copy.uses < least.uses ? copy : least))

/** What the presentations for a request sign, so that they are only valid for it. */
export async function createBindings(
  pending: PresentationRequest,
  selected: ReturnType<typeof selectedOptions>,
  crypto: WalletCrypto
): Promise<(queryId: string, keyId: string) => PresentationBinding> {
  if (isIsoMdoc(pending)) {
    const { request, dcApi } = pending
    const { encryptionInfo } = request
    return (_, keyId) => ({ type: 'org-iso-mdoc', keyId, origin: dcApi.origin, encryptionInfo })
  }
  const { request, clientId, dcApi } = pending
  const claimsToSign = await transactionClaims(
    transactionsOf(request),
    selected.map(({ queryId }) => queryId),
    { crypto, responseMode: request.response_mode ?? 'fragment' }
  )
  return (queryId, keyId) => ({
    type: 'openid4vp',
    keyId,
    clientId,
    nonce: request.nonce,
    responseUri: isOpenid4vpAuthorizationRequestDcApi(request) ? undefined : request.response_uri,
    origin: dcApi?.origin,
    encryptionJwk: encryptionJwk(request),
    claims: claimsToSign.get(queryId),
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
    /** Gets what is in an encrypted response, without the signatures, as only the signer knows it. */
    onEncrypted?: (response: string, content: string) => void
  }

  constructor(options: PresentationFlow['options']) {
    this.options = options
  }

  async receive(input: string, base: Base): Promise<Base & OpenId4VpRequest> {
    const { client } = this.options
    const resolved = await withErrorCode('invalid_request', 'The presentation request is not valid', async () => {
      const { params } = client.parseOpenid4vpAuthorizationRequest({ authorizationRequest: input })
      const request = await postForRequestObject(params, this.options)
      return client.resolveOpenid4vpAuthorizationRequest({ ...request, responseMode: { type: 'direct_post' } })
    })

    if (isOpenid4vpAuthorizationRequestDcApi(resolved.authorizationRequestPayload)) {
      throw new WalletError('unsupported', 'This request is only for the Digital Credentials API')
    }
    return this.toPending(resolved, base)
  }

  /** The same for a request that a website passed to the Digital Credentials API (OpenID4VP 1.0 Appendix A). */
  async receiveDcApi({ protocol: name, data, origin }: DcApiRequest, base: Base): Promise<PresentationRequest> {
    const protocol = OPENID4VP_PROTOCOLS.find((protocol) => protocol === name)
    if (!protocol && name !== 'org-iso-mdoc') {
      throw new WalletError('unsupported', `The protocol '${name}' is not supported`)
    }
    if (!isWebOrigin(origin)) throw new WalletError('invalid_request', 'The origin of the website is not valid')
    if (!protocol) return this.receiveIsoMdoc(data, origin, base)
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

  private async receiveIsoMdoc(
    data: Record<string, unknown>,
    origin: string,
    base: Base
  ): Promise<PresentationRequest> {
    const { request, signers } = await verifyIsoMdocRequest(data, { origin, crypto: this.options.crypto })
    const matches = await this.matchDocuments(request.deviceRequest)
    // Such as when the alternatives make it more than the two `age_over_NN` that can be shared at once
    const view = await withErrorCode('unsupported', 'The wallet can not answer the request', () =>
      this.createView(base.id, {
        matches,
        verifier: { identifier: `origin:${origin}`, signed: signers.length > 0 },
        signers,
      })
    )
    return {
      ...base,
      type: 'presentation',
      request,
      dcApi: { protocol: 'org-iso-mdoc', origin },
      view: { ...view, website: origin },
    }
  }

  private async toPending(
    resolved: ResolvedOpenid4vpAuthorizationRequest,
    base: Base
  ): Promise<Base & OpenId4VpRequest> {
    const request = resolved.authorizationRequestPayload
    if (isOpenid4vpAuthorizationRequestIae(request)) {
      throw new WalletError('unsupported', `The response mode '${request.response_mode}' is not supported`)
    }
    if (!resolved.dcql) throw new WalletError('unsupported', 'Only presentation requests with DCQL are supported')

    const pending: Base & OpenId4VpRequest = {
      ...base,
      type: 'presentation',
      // Metadata can come from `client_metadata_uri`, and the response is encrypted with it
      request: { ...request, client_metadata: resolved.client.clientMetadata },
      clientId: resolved.client.effective,
      view: await this.createOpenId4VpView(base.id, resolved),
    }
    // Also not one that would have to be loaded, as the user confirms the key together with the request
    if (isEncrypted(pending) && !encryptionJwk(pending.request)) {
      throw new WalletError('unsupported', 'The request has no key to encrypt the response with')
    }
    return pending
  }

  private async matchDcql(dcqlQuery: unknown): Promise<Matches | undefined> {
    // Before the credentials are read, as a verifier that hosts the lists sees which ones are loaded, and when
    const isListed = await this.options.trust.createListCheck?.(namedLists(dcqlQuery))
    return this.match((credentials, chainOf) =>
      matchCredentials(dcqlQuery, credentials, async (credential, authority) => {
        const x5c = chainOf(credential)
        if (!x5c.length) return false
        if (authority.type === 'aki') {
          const identifiers = authoritiesOf(x5c)
          return authority.values.some((value) => identifiers.includes(hex.encode(base64url.decode(value))))
        }
        if (authority.type !== 'etsi_tl') return false
        for (const url of authority.values) if (await isListed?.({ url, x5c })) return true
        return false
      })
    )
  }

  private matchDocuments(deviceRequest: string): Promise<Matches | undefined> {
    return this.match(async (credentials, chainOf) =>
      matchDocuments(readDeviceRequest(deviceRequest), credentials, (credential) => authoritiesOf(chainOf(credential)))
    )
  }

  /** Those that are still valid first, and of those the newest. */
  private async match(
    find: (
      credentials: StoredCredential[],
      chainOf: (credential: StoredCredential) => string[]
    ) => Promise<Matches | undefined>
  ): Promise<Matches | undefined> {
    const { formats, storage } = this.options
    const credentials = await storage.listCredentials()
    const infos = new Map<string, CredentialInfo>(
      credentials.map(({ id, format, copies }) => [id, formats[format].inspect(copies[0]?.encoded ?? '')])
    )
    const matches = await find(credentials, ({ id }) => infos.get(id)?.x5c ?? [])

    const isExpired = ({ id }: StoredCredential) =>
      Number((infos.get(id)?.validUntil?.getTime() ?? Infinity) < Date.now())
    for (const { options } of matches?.queries ?? []) {
      options.sort(({ credential: a }, { credential: b }) => isExpired(a) - isExpired(b) || b.createdAt - a.createdAt)
    }
    return matches
  }

  private async createOpenId4VpView(
    id: string,
    resolved: ResolvedOpenid4vpAuthorizationRequest
  ): Promise<PresentationView> {
    const { client, dcql, jar } = resolved
    const matches = await withErrorCode('invalid_request', 'The DCQL query is not valid', async () =>
      this.matchDcql(dcql?.query)
    )
    const x5c = 'x5c' in client ? client.x5c : undefined
    const name = client.clientMetadata?.client_name
    return this.createView(id, {
      matches,
      transactions: transactionsOf(resolved.authorizationRequestPayload),
      verifier: {
        identifier: client.effective,
        name: typeof name === 'string' ? name : undefined,
        signed: jar?.signer !== undefined,
      },
      signers: x5c ? [x5c] : [],
      checkRegistration: () =>
        checkRegistration({
          info: resolved.authorizationRequestPayload.verifier_info,
          x5c,
          findUnregistered: ({ credentials }) => checkOverAsking(dcql?.query, credentials).issues,
          trust: this.options.trust,
          crypto: this.options.crypto,
          fetch: this.options.fetch,
        }),
    })
  }

  private async createView(
    id: string,
    {
      matches,
      transactions = [],
      verifier,
      signers,
      checkRegistration,
    }: {
      matches: Matches | undefined
      transactions?: ReturnType<typeof transactionsOf>
      verifier: Pick<PartyView, 'identifier' | 'name' | 'signed'>
      /** The certificate chains of those that signed the request. One that is trusted is enough. */
      signers: string[][]
      checkRegistration?: () => Promise<PartyView['registration']>
    }
  ): Promise<PresentationView> {
    const { trust } = this.options
    let trustResult = await trust.evaluate({ role: 'access', x5c: signers[0] })
    for (const x5c of signers.slice(1)) {
      if (!trustResult.trusted) trustResult = await trust.evaluate({ role: 'access', x5c })
    }
    if (this.options.requireTrustedVerifiers && !trustResult.trusted) {
      throw new WalletError(
        'untrusted',
        `The verifier is not trusted, so the request was refused. ${trustResult.reason}`
      )
    }
    const registration = await checkRegistration?.()

    return {
      type: 'presentation',
      id,
      verifier: {
        ...verifier,
        name: registeredName(registration) ?? trustResult.name ?? verifier.name,
        trust: trustResult,
        registration,
      },
      satisfiable: matches !== undefined,
      queries: await Promise.all(
        (matches?.queries ?? []).map(async ({ queryId, multiple, options }) => ({
          queryId,
          // Only one credential may confirm a transaction (Section 5.1), and the user has to know which one it is
          multiple: multiple && !transactions.some(({ queryIds }) => queryIds.includes(queryId)),
          options: await Promise.all(
            options.map((option) => this.createOption(option, transactionTypesFor(transactions, queryId)))
          ),
        }))
      ),
      choices: matches ? choicesFor(transactions, matches.choices) : [],
      transactions: transactions.length > 0 ? transactions.map(({ transaction }) => transaction) : undefined,
      transactionQueries: transactions.length > 0 ? transactions.map(({ queryIds }) => queryIds) : undefined,
    }
  }

  /** Reads the claims back from the presentation, so the user sees what is sent and not what was asked for. */
  private async createOption(
    { credential, claims }: Match['options'][number],
    transactionTypes: string[]
  ): Promise<PresentationOption> {
    const { format } = credential
    const handler = this.options.formats[format]
    const presentation = await handler.present(leastUsed(credential.copies).encoded, claims)
    return {
      credentialId: credential.id,
      name: credential.name,
      format,
      claimLabels: credential.claimLabels,
      // Kept with the credential. Loading it now would tell the issuer that the credential is used
      transactionTypes:
        transactionTypes.length > 0
          ? credential.transactionTypes?.filter(({ type }) => transactionTypes.includes(type))
          : undefined,
      unbound: isUnbound(credential) || undefined,
      disclosedClaims: userClaims({ format, claims: await handler.claims(presentation) }),
    }
  }

  /**
   * `choices` is the alternative to present for each of the choices of the view, and `selection` the credentials for each
   * query. By default that is the first. Nothing is sent unless all of them can be presented. `approved` is from the
   * signer, for the same request and selection.
   */
  async approve(
    pending: PresentationRequest,
    selection: PresentationSelection,
    approved: ApprovedPresentation
  ): Promise<Submission> {
    const selected = selectedOptions(pending.view, selection)
    const matches = isIsoMdoc(pending)
      ? await this.matchDocuments(pending.request.deviceRequest)
      : await this.matchDcql(pending.request.dcql_query)
    const copies = await this.takeCopies(matches, selected)
    if (isEncrypted(pending)) {
      const { response, content } = await approved.respond(copies.map(({ copy }) => copy))
      this.options.onEncrypted?.(response, content)
      if (isIsoMdoc(pending)) return { response: { protocol: pending.dcApi.protocol, data: { response } } }
      return this.submit(pending, { response })
    }

    const presentations: { queryId: string; presentation: string }[] = []
    for (const { format, copy } of copies) {
      const { queryId, encoded, keyId, claims } = copy
      // Signed also for a verifier that doesn't require it, which OpenID4VP allows (Appendix B.3): it protects the user
      const presentation =
        keyId === undefined
          ? await this.options.formats[format].present(encoded, claims)
          : await approved.present({ ...copy, keyId })
      // The signer has no part in it without a key. With one it already made the mistake
      const isWrong = keyId === undefined && selection.mistake === 'changed_claim'
      presentations.push({ queryId, presentation: isWrong ? changeClaim(format, presentation) : presentation })
    }
    return this.submit(pending as OpenId4VpRequest, { vp_token: createVpToken(presentations) })
  }

  private async takeCopies(
    matches: Matches | undefined,
    selected: ReturnType<typeof selectedOptions>
  ): Promise<{ format: CredentialFormatId; copy: CopyToPresent }[]> {
    if (!matches) throw new WalletError('no_matching_credential', 'No credential matches the request')
    // All of them are looked up before the first copy is taken, so that none is used up when one is gone
    const toPresent = selected.map(({ queryId, option: shown }) => {
      const options = matches.queries.find((query) => query.queryId === queryId)?.options ?? []
      const option = options.find(({ credential }) => credential.id === shown.credentialId)
      if (!option) throw cannotUse(queryId)
      return { queryId, ...option }
    })
    const copies: { format: CredentialFormatId; copy: CopyToPresent }[] = []
    for (const { queryId, credential, claims } of toPresent) {
      const { encoded, keyId } = await this.takeCopy(credential)
      copies.push({ format: credential.format, copy: { queryId, credentialId: credential.id, encoded, keyId, claims } })
    }
    return copies
  }

  /**
   * The copy that was used least, which counts as used from now on. That is before it is sent, as the verifier can have
   * received it even when the response fails, and so that another client doesn't take the same one.
   */
  private async takeCopy(credential: StoredCredential): Promise<CredentialCopy> {
    let taken: CredentialCopy | undefined
    await this.options.storage.updateCredential(credential.id, (current) => {
      const copy = leastUsed(current.copies)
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
    if (isIsoMdoc(pending) || pending.dcApi) return
    await this.submit(pending, { error: 'access_denied', error_description: 'The user declined the request' })
  }

  private async submit(
    { request, dcApi }: OpenId4VpRequest,
    answer:
      | { vp_token: Record<string, string[]> }
      /** Encrypted. */
      | { response: string }
      | { error: string; error_description: string }
  ): Promise<Submission> {
    const { client } = this.options
    return withErrorCode('verifier_error', 'The response could not be sent to the verifier', async () => {
      const data =
        'response' in answer
          ? answer
          : (
              await client.createOpenid4vpAuthorizationResponse({
                authorizationRequestPayload: request,
                origin: dcApi?.origin,
                authorizationResponsePayload: answer as { vp_token: Record<string, [string]> },
              })
            ).authorizationResponsePayload
      if (dcApi || isOpenid4vpAuthorizationRequestDcApi(request)) {
        if (!dcApi) throw new Error('The request did not come over the Digital Credentials API')
        return { response: { protocol: dcApi.protocol, data: { ...data } } }
      }
      const { response } = await client.submitOpenid4vpAuthorizationResponse({
        authorizationRequestPayload: request,
        authorizationResponsePayload: data as { vp_token: Record<string, [string]> },
        jarm: 'response' in answer ? { responseJwt: answer.response } : undefined,
      })
      const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined
      const redirectUri = webUrl(body?.redirect_uri)
      // Some verifiers only tell the page the user returns to that they did not accept the presentation
      const problem = !('error' in answer) && redirectUri ? new URL(redirectUri).searchParams : undefined
      const reason = [body?.error_description, body?.message, problem?.get('error_description')].find(
        (text) => typeof text === 'string'
      )
      const hasError = !('error' in answer) && typeof body?.error === 'string'
      if (!response.ok || hasError || problem?.has('error')) {
        const status = response.ok ? '' : ` with status ${response.status}`
        const error = new WalletError(
          'verifier_error',
          `The verifier rejected the response${status}${reason ? `: ${reason}` : ''}`
        )
        error.refused = response.ok || isRefusal(response.status)
        throw error
      }
      return { redirectUri }
    })
  }
}

/** The key identifiers (hex) of the authorities in a certificate chain. */
const authoritiesOf = (x5c: string[]) => x5c.map((certificate) => parseCertificate(certificate).authorityKeyIdentifier)

const transactionsOf = ({ transaction_data, dcql_query }: { transaction_data?: string[]; dcql_query?: unknown }) =>
  readTransactions(transaction_data, (dcql_query as DcqlQuery.Input | undefined)?.credentials ?? [])

/** The API only exists on https websites, and on this computer. */
export function isWebOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false
  const url = new URL(origin)
  return url.origin === origin && (url.protocol === 'https:' || url.hostname === 'localhost')
}

/** The client navigates to this URL, so schemes such as `javascript:` are dropped. */
function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined
  return ['https:', 'http:'].includes(new URL(value).protocol) ? value : undefined
}
