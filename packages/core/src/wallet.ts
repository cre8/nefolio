import { Openid4vciClient } from '@openid4vc/openid4vci'
import { Openid4vpClient } from '@openid4vc/openid4vp'
import { getGlobalConfig } from '@openid4vc/utils'
import { followToWallet } from './authorization-page.ts'
import { createCallbacks, randomId, type WalletFetch } from './callbacks.ts'
import { WalletError } from './error.ts'
import type { CredentialFormats } from './format.ts'
import { describeClaims, offered, presented, stored } from './history.ts'
import { type DeferredResult, ISSUANCE_PROTOCOL, IssuanceFlow, type ReceivedCredentials } from './issuance.ts'
import { fetchCheckedImage, fetchImage } from './limited-fetch.ts'
import { MdocFormat } from './mdoc.ts'
import {
  checkMistake,
  type IssuanceMistake,
  type Mistake,
  type MistakeResult,
  presentationMistakes,
} from './mistakes.ts'
import { isUnbound, PresentationFlow, type PresentationSelection, selectedOptions, userClaims } from './presentation.ts'
import { FlowLog, type LogFlow, type Parties, type ProtocolLog, type RecordOptions } from './protocol-log.ts'
import { needsRenewal } from './renewal.ts'
import { SdJwtVcFormat } from './sd-jwt-vc.ts'
import { noTrustAnchors } from './trust.ts'
import type { TrustListCache } from './trust-lists.ts'
import type {
  ApproveResult,
  CredentialDisplay,
  CredentialStatus,
  CredentialView,
  DcApiRequest,
  DcApiResponse,
  DeferredCredential,
  DeferredView,
  HistoryEntry,
  IssuerView,
  OfferResult,
  OfferView,
  PendingRequest,
  RequestView,
  Signer,
  StoredCredential,
  TrustPolicy,
  WalletCrypto,
  WalletProvider,
  WalletStorage,
} from './types.ts'
import { createStatusReader, type StatusReference } from './validity.ts'
import { MistakeMaker } from './wrong-issuance.ts'

export const DEFAULT_CLIENT_ID = 'nefolio'

const MINUTE_MS = 60 * 1000
/** Signing in at an issuer can take a while, for example with an eID card. */
const REQUEST_LIFETIME_MS = { offer: 10 * MINUTE_MS, presentation: 10 * MINUTE_MS, authorization: 60 * MINUTE_MS }

/** How many status lists are read at the same time. */
const LISTS_AT_ONCE = 5

export interface WalletOptions {
  storage: WalletStorage
  /** Holds the keys, and checks that the user confirmed a presentation. */
  signer: Signer
  crypto: WalletCrypto
  fetch: WalletFetch
  /** @default noTrustAnchors */
  trust?: TrustPolicy
  /** Refuse verifiers that the trust policy doesn't trust. By default the user is told, and decides. */
  requireTrustedVerifiers?: boolean
  /** Without it the wallet can't use issuers that require an attestation. */
  provider?: WalletProvider
  /** Whether the user revoked the wallet. Then it receives and renews nothing any more, but what it has can be shared. */
  isRevoked?: () => Promise<boolean>
  /** The `client_id` of the wallet at authorization servers. What was started with another one goes on with that. */
  clientId?: string
  /** The one that was used before the wallet kept it with what it receives. By default `clientId`. */
  formerClientId?: string
  /**
   * Where issuers return the user to after they signed in. The client passes the whole URL to `completeAuthorization`.
   * Without it the wallet only supports offers with a pre-authorized code.
   */
  redirectUri?: string
  /** Keeps status lists, also for other users. By default they are loaded each time. */
  statusLists?: TrustListCache
  /** Keeps what the wallet exchanged with the parties, so that a developer can see why something failed. */
  log?: ProtocolLog
  /** What to say in the log about how this wallet is set up. It must not have secrets, as it is not redacted. */
  setup?: string[]
  /** Let the user choose to do something wrong in a request, to test an issuer or a verifier. The signer also has to. */
  allowMistakes?: boolean
}

/** What the client passes on from the user. */
interface Approval extends Omit<PresentationSelection, 'mistake'> {
  txCode?: string
  confirmation?: unknown
  mistake?: Mistake
}

/** What talks to issuers and verifiers. */
interface Flows {
  issuance: IssuanceFlow
  presentation: PresentationFlow
  fetch: WalletFetch
}

/** The wallet of one user: receive a request, show it, then approve or decline it. */
export class Wallet {
  private readonly storage: WalletStorage
  private readonly signer: Signer
  private readonly crypto: WalletCrypto
  private readonly formats: CredentialFormats
  private readonly fetch: WalletFetch
  private readonly statusLists?: TrustListCache
  private readonly issuance: IssuanceFlow
  private readonly createFlows: (options: Parties) => Flows
  private readonly protocolLog: FlowLog
  private readonly allowMistakes: boolean
  private readonly isRevoked: () => Promise<boolean>

  constructor(options: WalletOptions) {
    const { storage, signer, crypto, fetch, provider, redirectUri } = options
    const { trust = noTrustAnchors, clientId = DEFAULT_CLIENT_ID, formerClientId = clientId } = options

    this.storage = storage
    this.signer = signer
    this.crypto = crypto
    this.fetch = fetch
    this.statusLists = options.statusLists
    this.allowMistakes = options.allowMistakes ?? false
    this.isRevoked = options.isRevoked ?? (async () => false)
    this.protocolLog = new FlowLog(options.log, options.setup)
    this.formats = createFormats({ crypto, fetch })
    this.createFlows = ({ crypto, fetch, onEncrypted }) => {
      const callbacks = createCallbacks({ signer, crypto, fetch, clientId })
      const formats = createFormats({ crypto, fetch })
      return {
        fetch,
        issuance: new IssuanceFlow({
          client: new Openid4vciClient({ callbacks }),
          callbacks,
          clientId,
          formerClientId,
          crypto,
          formats,
          signer,
          provider,
          redirectUri,
          storage,
          trust,
        }),
        presentation: new PresentationFlow({
          client: new Openid4vpClient({ callbacks }),
          fetch,
          formats,
          storage,
          trust,
          crypto,
          requireTrustedVerifiers: options.requireTrustedVerifiers,
          onEncrypted,
        }),
      }
    }
    this.issuance = this.createFlows(options).issuance
  }

  /** Before anything is sent or logged. Also when the issuer wants no attestation, so that it doesn't depend on that. */
  private async refuseIfRevoked(): Promise<void> {
    if (!(await this.isRevoked())) return
    throw new WalletError(
      'wallet_revoked',
      'You revoked this wallet, so it can not receive or renew credentials any more'
    )
  }

  /** Runs one action, and keeps what it sent and received if there is a log. Each has its own flows for that. */
  private record<T>(options: RecordOptions<T>, action: (flows: Flows) => Promise<T>) {
    return this.protocolLog.record(options, { fetch: this.fetch, crypto: this.crypto }, (parties) =>
      action(this.createFlows(parties))
    )
  }

  /**
   * Reads a credential offer or presentation request, for example from a QR code. Nothing is sent before approval. For the
   * URL of an issuer it returns what the user can get there.
   */
  async receiveRequest(input: string): Promise<RequestView> {
    if (!URL.canParse(input)) throw new WalletError('invalid_request', 'The input is not a link')
    const { searchParams: params } = new URL(input)
    const isOffer = params.has('credential_offer') || params.has('credential_offer_uri')
    const flow: LogFlow = isOffer ? 'offer' : params.has('client_id') ? 'presentation' : 'issuer'
    if (flow !== 'presentation') await this.refuseIfRevoked()
    const base = { id: await randomId(this.crypto), createdAt: Date.now() }
    const keep = ({ type }: RequestView) => type !== 'issuer'

    return this.record(
      { id: base.id, flow, action: 'receive', received: { input }, keep },
      async ({ issuance, presentation }): Promise<RequestView> => {
        if (flow === 'issuer') return describeIssuer(issuance, input, base.id)
        const request = await (isOffer ? issuance : presentation).receive(input, base)
        await this.storage.saveRequest(request)
        return this.withMistakes(request, issuance)
      }
    )
  }

  /** What the user can get from the issuer at this URL. The log is left out, as the user didn't ask for it. */
  async describeIssuer(url: string): Promise<IssuerView> {
    return describeIssuer(this.issuance, url, await randomId(this.crypto))
  }

  /** The same for a request that a website passed to the Digital Credentials API. See `ApproveResult` for the response. */
  async receiveDcApiRequest(input: DcApiRequest): Promise<RequestView> {
    const flow = input.protocol === ISSUANCE_PROTOCOL ? 'offer' : 'presentation'
    if (flow === 'offer') await this.refuseIfRevoked()
    const base = { id: await randomId(this.crypto), createdAt: Date.now() }
    return this.record({ id: base.id, flow, action: 'receive', received: input }, async (flows) => {
      const request = await (flow === 'offer' ? flows.issuance : flows.presentation).receiveDcApi(input, base)
      await this.storage.saveRequest(request)
      return this.withMistakes(request, flows.issuance)
    })
  }

  /** The view with what can be done wrong. It is not stored like that, as the user confirms what is stored. */
  private withMistakes(request: PendingRequest, issuance: IssuanceFlow): RequestView {
    if (!this.allowMistakes || request.type === 'authorization') return request.view
    if (request.type === 'offer') return { ...request.view, mistakes: issuance.mistakesFor(request) }
    const queries = request.view.queries.map(({ queryId, options, ...query }) => ({
      ...query,
      queryId,
      options: options.map((option) => ({ ...option, mistakes: presentationMistakes(request, { queryId, option }) })),
    }))
    return { ...request.view, queries }
  }

  /** When it fails the request can be approved again, for example with the right transaction code. */
  async approve(id: string, options: Approval = {}): Promise<ApproveResult> {
    const waiting = await this.storage.getRequest(id)
    // Also a presentation that an issuer asks for before it issues something
    if (waiting && (waiting.type !== 'presentation' || waiting.authorizationId)) await this.refuseIfRevoked()
    const request = await this.takeRequest(id)
    const result = await this.record<ApproveResult>(
      {
        id: request.view.id,
        flow: request.view.type,
        action: 'approve',
        returned: (result) => (result.type === 'presentation' || result.type === 'offer' ? result.response : undefined),
        mistakeOf: (result) => ('mistake' in result ? result.mistake : undefined),
      },
      (flows) => this.answer(request, options, flows)
    )
    if (result.type === 'offer') await this.copyLog(request.view.id, result)
    if (result.type !== 'presentation' || request.type !== 'presentation' || !request.authorizationId) return result
    return this.continueIssuance(request.authorizationId, result.redirectUri)
  }

  /** Answering a request again replaces its entry in the history. What came of a mistake before gets one of its own. */
  private async keepMistake(id: string): Promise<void> {
    const entry = (await this.storage.listHistory()).find((entry) => entry.id === id)
    // One that is pending is still about the same
    if (!entry?.mistake || entry.status === 'pending') return
    const kept = { ...entry, id: await randomId(this.crypto) }
    await this.storage.saveHistoryEntry(kept)
    await this.protocolLog.copy(id, kept.id)
  }

  private async answer(request: PendingRequest, options: Approval, flows: Flows): Promise<ApproveResult> {
    const { id } = request
    let submission: { redirectUri?: string; response?: DcApiResponse }
    let mistake: MistakeResult | undefined
    try {
      if (request.type === 'authorization') {
        throw new WalletError('request_not_found', 'The request waits for the user to sign in at the issuer')
      }
      const { allowMistakes: allowed } = this
      if (request.type === 'offer') {
        const { mistake } = options
        checkMistake(mistake, { allowed, possible: flows.issuance.mistakesFor(request) })
        const maker = this.mistakeMaker(mistake)
        const issuance = maker ? flows.issuance.making(maker) : flows.issuance
        if (!request.view.signIn)
          return await this.issue(request, () => issuance.approve(request, options.txCode), maker)
        return await this.logFailure(request, () => this.authorize(request, { ...flows, issuance }, maker), maker)
      }
      const { selection, choices, confirmation } = options
      const { mistake: chosen } = options
      const select = () => selectedOptions(request.view, { selection, choices })
      const possible = chosen ? select().flatMap((entry) => presentationMistakes(request, entry)) : []
      checkMistake(chosen, { allowed, possible })
      // Without a mistake it is as it always was, also for a signer that doesn't know them
      const confirmed = { selection, choices, ...(chosen && { mistake: chosen }) }
      const approved = await this.signer.approve(request, confirmed, confirmation)
      if (approved.mistake !== confirmed.mistake) {
        throw new WalletError(
          'unsupported',
          'The signer of this server does not know this mistake yet. Update it first'
        )
      }
      const { verifier: party, transactions } = request.view
      const credentials = presented(select().map(({ option }) => option))
      // A verifier can refuse a second answer to a request whatever is in it
      const isAnswered = chosen && (await this.storage.listHistory()).some((entry) => entry.id === id)
      try {
        submission = await flows.presentation.approve(request, confirmed, approved)
        // With a response, the website has yet to get it
        if (confirmed.mistake) {
          mistake = { type: confirmed.mistake, outcome: submission.response ? 'unknown' : 'accepted' }
        }
      } catch (error) {
        // Any other error is from before something was sent
        if (error instanceof WalletError && error.code === 'verifier_error') {
          if (confirmed.mistake) {
            error.mistake = { type: confirmed.mistake, outcome: error.refused && !isAnswered ? 'refused' : 'unknown' }
          }
          await this.log({
            id,
            type: 'presentation',
            status: 'failed',
            reason: error.message,
            mistake: error.mistake,
            party,
            credentials,
            transactions,
          })
        }
        throw error
      }
      await this.log({ id, type: 'presentation', status: 'completed', mistake, party, credentials, transactions })
    } catch (error) {
      await this.storage.saveRequest(request)
      throw error
    }

    // From here on the presentation is sent, so it can't be approved again
    return { type: 'presentation', ...submission, ...(mistake && { mistake }) }
  }

  private readonly mistakeMaker = (mistake: IssuanceMistake | undefined) =>
    mistake && new MistakeMaker(mistake, this.crypto)

  /** The entries of credentials that take longer have ids of their own, and should also show how it started. */
  private async copyLog(id: string, { credentials, deferred }: OfferResult): Promise<void> {
    for (const credential of deferred) await this.protocolLog.copy(id, credential.id)
    // Then the offer has no entry, with which this would be deleted
    if (credentials.length === 0) await this.protocolLog.delete(id)
  }

  /** Receives credentials, and keeps in the history how that went. */
  private async issue(
    request: { view: OfferView },
    receive: () => Promise<ReceivedCredentials>,
    maker?: MistakeMaker
  ): Promise<OfferResult> {
    const { credentials, deferred } = await this.logFailure(request, receive, maker)
    const mistake = maker?.result()
    const views = credentials.map((credential) => this.toView(credential))
    if (views.length > 0) {
      await this.log({
        id: request.view.id,
        type: 'issuance',
        status: 'completed',
        mistake,
        party: request.view.issuer,
        credentials: views.map(issuedEntry),
      })
    }
    for (const credential of deferred) await this.logDeferred(credential, { status: 'pending' })
    return {
      type: 'offer',
      credentials: views,
      deferred: deferred.map(deferredView),
      // Only an offer over the Digital Credentials API has a website
      ...(request.view.website && { response: { protocol: ISSUANCE_PROTOCOL, data: {} } }),
      ...(mistake && { mistake }),
    }
  }

  private async logFailure<T>(
    { view }: { view: OfferView },
    action: () => Promise<T>,
    maker?: MistakeMaker
  ): Promise<T> {
    try {
      return await action()
    } catch (error) {
      const reason = error instanceof WalletError ? error.message : 'Something went wrong'
      const { id, issuer: party } = view
      const mistake = maker?.result(error)
      if (error instanceof WalletError) error.mistake = mistake
      await this.log({ id, type: 'issuance', status: 'failed', reason, mistake, party, credentials: offered(view) })
      throw error
    }
  }

  /** The entry of a deferred credential is replaced when it is known what became of it. */
  private logDeferred(
    { id, name, format, claims, issuer, renews, mistake }: DeferredCredential,
    outcome: Pick<HistoryEntry, 'status' | 'reason' | 'unseen'> & Partial<Pick<HistoryEntry, 'credentials'>>
  ): Promise<void> {
    const renewed = renews ? true : undefined
    return this.log({
      id,
      type: 'issuance',
      renewed,
      mistake,
      party: issuer,
      credentials: [{ name, format, claims }],
      ...outcome,
    })
  }

  private async log(entry: Omit<HistoryEntry, 'createdAt'>): Promise<void> {
    await this.keepMistake(entry.id)
    await this.storage.saveHistoryEntry({ ...entry, createdAt: Date.now() })
  }

  private async authorize(
    offer: Extract<PendingRequest, { type: 'offer' }>,
    flows: Flows,
    maker?: MistakeMaker
  ): Promise<ApproveResult> {
    const { request, url, presentation } = await flows.issuance.authorize(offer)
    if (!presentation) {
      await this.storage.saveRequest(request)
      // Without a pushed request nothing was sent to the issuer yet
      const mistake = new URL(url).searchParams.has('request_uri') ? maker?.result() : undefined
      return { type: 'authorization', url, ...(mistake && { mistake }) }
    }

    try {
      const base = { id: await randomId(this.crypto), createdAt: Date.now() }
      const required = await flows.presentation.receive(presentation, base)
      const view = { ...required.view, forIssuance: true }
      await this.storage.saveRequest(request)
      await this.storage.saveRequest({ ...required, view, authorizationId: request.id })
      return { type: 'presentation_required', request: view }
    } catch (error) {
      await this.signer.deleteKey(request.key.keyId)
      throw error
    }
  }

  /** The issuer has what it asked for, and now returns the user to the wallet. That is done here, without a browser. */
  private async continueIssuance(authorizationId: string, start: string | undefined): Promise<OfferResult> {
    const authorization = await this.takeRequest(authorizationId)
    if (authorization.type !== 'authorization') throw new Error('Not an authorization')
    await this.storage.saveRequest(authorization)
    const url = await this.record({ id: authorization.view.id, flow: 'offer', action: 'continue' }, ({ fetch }) =>
      this.logFailure(authorization, async () => {
        const url = start && (await followToWallet(fetch, start, authorization.redirectUri).catch(() => undefined))
        if (url) return url
        await this.abandon(authorizationId)
        throw new WalletError('issuer_error', 'The issuer did not continue after the presentation')
      })
    )
    return this.completeAuthorization(url)
  }

  /** Receives the credentials of an approved offer, with the URL that the issuer redirected the user to. */
  async completeAuthorization(url: string): Promise<OfferResult> {
    await this.refuseIfRevoked()
    const received = URL.canParse(url) ? { input: url } : undefined
    // Without the right `state` it is not known which offer it is for
    const request = await this.record(
      { id: await randomId(this.crypto), flow: 'offer', action: 'complete', received, keep: () => false },
      () => this.takeAuthorization(url)
    )
    const { id } = request.view
    // Not when the operator turned it off since the user approved the offer
    const maker = this.mistakeMaker(this.allowMistakes ? request.mistake : undefined)
    const result = await this.record<OfferResult>(
      { id, flow: 'offer', action: 'complete', received, mistakeOf: ({ mistake }) => mistake },
      ({ issuance }) =>
        this.issue(request, () => (maker ? issuance.making(maker) : issuance).complete(request, url), maker)
    )
    await this.copyLog(id, result)
    return result
  }

  private async takeAuthorization(url: string): Promise<Extract<PendingRequest, { type: 'authorization' }>> {
    const state = URL.canParse(url) ? new URL(url).searchParams.get('state') : null
    if (!state) throw new WalletError('invalid_request', 'The link is not a response of an issuer')
    // Only the wallet that started the issuance has it, so a response can't be slipped to someone else
    const request = await this.takeRequest(state)
    if (request.type !== 'authorization') {
      await this.storage.saveRequest(request)
      throw new WalletError('invalid_request', 'The link is not a response of an issuer')
    }
    return request
  }

  /** Tells a verifier that the user declined. An issuer is not told. */
  async decline(id: string): Promise<void> {
    const request = await this.takeRequest(id)
    if (request.type === 'authorization') return this.signer.deleteKey(request.key.keyId)
    if (request.type === 'offer') {
      const { view } = request
      return this.log({ id, type: 'issuance', status: 'declined', party: view.issuer, credentials: offered(view) })
    }

    const { verifier, transactions } = request.view
    // Then the verifier may have the data already, and the entry has to go on saying so
    const wasSent = (await this.storage.listHistory()).some((entry) => entry.id === id)
    if (!wasSent) {
      const credentials = presented(selectedOptions(request.view).map(({ option }) => option))
      await this.log({ id, type: 'presentation', status: 'declined', party: verifier, credentials, transactions })
    }
    // The offer that the presentation is for is over as well
    if (request.authorizationId) await this.abandon(request.authorizationId)
    const told = this.record({ id, flow: 'presentation', action: 'decline' }, (flows) =>
      flows.presentation.decline(request)
    )
    // Most verifiers take only one answer. That they refuse this one means nothing to the user, who is done with it
    await (wasSent ? told.catch(() => {}) : told)
  }

  private async abandon(authorizationId: string): Promise<void> {
    const request = await this.storage.takeRequest(authorizationId)
    if (request?.type === 'authorization') await this.signer.deleteKey(request.key.keyId)
  }

  /** What the user did with the wallet, the newest first. It has which data was shared, but not the values. */
  listHistory(): Promise<HistoryEntry[]> {
    return this.storage.listHistory()
  }

  /** The user saw these entries, so they are no longer `unseen`. */
  markHistorySeen(ids: string[]): Promise<void> {
    return this.storage.markHistorySeen(ids)
  }

  async deleteHistoryEntry(id: string): Promise<void> {
    await this.storage.deleteHistoryEntry(id)
    await this.protocolLog.delete(id)
  }

  async listCredentials(): Promise<CredentialView[]> {
    return (await this.storage.listCredentials()).map((credential) => this.toView(credential))
  }

  /** Whether the issuers revoked or suspended credentials. Those without a status are left out. */
  async credentialStatuses(): Promise<Record<string, CredentialStatus>> {
    const lists = new Map<string, { id: string; status: StatusReference }[]>()
    for (const credential of await this.storage.listCredentials()) {
      const status = this.statusReference(credential)
      if (!status) continue
      const others = lists.get(status.uri) ?? []
      lists.set(status.uri, [...others, { id: credential.id, status }])
    }
    const waiting = [...lists.values()]
    const statuses: Record<string, CredentialStatus> = {}
    // A small list can unpack to many megabytes. So only a few are in memory at once, each with a reader of its own
    const readLists = async () => {
      for (let list = waiting.shift(); list; list = waiting.shift()) {
        const readStatus = this.statusReader()
        for (const { id, status } of list) statuses[id] = await readStatus(status)
      }
    }
    await Promise.all(Array.from({ length: LISTS_AT_ONCE }, readLists))
    return statuses
  }

  /** Asks the issuer now, for a user who doesn't want to wait. `undefined` when the credential has no status. */
  async checkCredentialStatus(id: string): Promise<CredentialStatus | undefined> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential) throw new WalletError('request_not_found', 'The credential does not exist')
    const status = this.statusReference(credential)
    return status && this.statusReader({ fresh: true })(status)
  }

  private statusReader(options: { fresh?: boolean } = {}) {
    return createStatusReader({ fetch: this.fetch, crypto: this.crypto, cache: this.statusLists, ...options })
  }

  private statusReference({ format, copies }: StoredCredential) {
    return this.formats[format].inspect(copies[0]?.encoded ?? '').status
  }

  /** Loads an image of a credential, or `undefined` when the credential doesn't have it. */
  async fetchImage(id: string, url: string): Promise<Response | undefined> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    return this.loadImage(credential?.display, url)
  }

  /** The same for a credential that is offered, by the id of the request. */
  async fetchOfferImage(id: string, url: string): Promise<Response | undefined> {
    const request = await this.storage.getRequest(id)
    if (request?.type !== 'offer') return undefined
    const displays = request.view.credentials.flatMap(({ display }) => display)
    return this.loadImage(displays, url)
  }

  private async loadImage(displays: CredentialDisplay[] = [], url: string): Promise<Response | undefined> {
    const shown = displays.filter(({ logo, backgroundImage }) => url === logo || url === backgroundImage)
    if (shown.length === 0) return undefined
    // The same image can be there for several languages, and only one of them with a hash
    const integrity = shown.find(({ integrity }) => integrity?.[url] !== undefined)?.integrity?.[url]
    if (integrity !== undefined) return fetchCheckedImage(this.fetch, url, integrity, this.crypto)
    return fetchImage(this.fetch, url)
  }

  /** Gets new copies of a credential from its issuer, which can also have other data in them. */
  async renewCredential(id: string): Promise<CredentialView> {
    // Only without a condition it always returns one
    return (await this.renew(id)) as CredentialView
  }

  /**
   * The same without the user, for a server that does it by itself. Returns nothing when the credential doesn't need it, also
   * because a client is renewing it right now.
   */
  async renewIfNeeded(id: string): Promise<CredentialView | undefined> {
    return this.renew(id, (credential) => needsRenewal(this.toView(credential)))
  }

  private async renew(
    id: string,
    isNeeded?: (credential: StoredCredential) => boolean
  ): Promise<CredentialView | undefined> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential) throw new WalletError('request_not_found', 'The credential does not exist')
    if (isNeeded && !isNeeded(credential)) return undefined
    await this.refuseIfRevoked()
    // What the server does by itself has one entry for each credential, as it can be every hour
    const entryId = isNeeded ? `renewal-${id}` : await randomId(this.crypto)
    const renewed = await this.record<StoredCredential | DeferredCredential | undefined>(
      {
        // A failure has no entry in the history. The next one replaces it, as the wallet tries it again by itself
        id: (renewed) => (!renewed ? id : 'transactionId' in renewed ? renewed.id : entryId),
        replace: true,
        flow: 'renewal',
        action: 'renew',
        keep: (renewed) => renewed !== undefined,
      },
      ({ issuance }) => issuance.renew(credential, isNeeded)
    )
    if (!renewed) return undefined
    await this.protocolLog.delete(id)
    if ('transactionId' in renewed) {
      await this.logDeferred(renewed, { status: 'pending' })
      return this.toView(credential)
    }
    const view = this.toView(renewed)
    await this.log({
      id: entryId,
      type: 'issuance',
      renewed: true,
      status: 'completed',
      party: { identifier: view.credentialIssuer, name: view.issuerName, trust: view.trust },
      credentials: [issuedEntry(view)],
    })
    return view
  }

  /** Tells the user that a credential is no longer renewed without them, as they didn't see the attempts. */
  async reportFailedRenewal(id: string, reason: string): Promise<void> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential) return
    const entryId = await randomId(this.crypto)
    // The log of the last attempt goes with the entry
    await this.protocolLog.copy(id, entryId)
    await this.protocolLog.delete(id)
    await this.log({
      id: entryId,
      type: 'issuance',
      renewed: true,
      status: 'failed',
      reason,
      party: { identifier: credential.credentialIssuer, name: credential.issuerName, trust: credential.trust },
      credentials: [stored(credential)],
      unseen: true,
    })
  }

  /**
   * Asks the issuers again for the credentials that they needed more time for, when it is time to. The client or the
   * server has to call it, as the wallet does nothing by itself. A revoked wallet only lists them, so that the user can still
   * cancel them.
   */
  async checkDeferred(): Promise<{ deferred: DeferredView[]; changed: boolean }> {
    if (await this.isRevoked()) {
      // Clients ask again at this time, and nothing will change
      const nextCheckAt = Date.now() + 60 * MINUTE_MS
      const deferred = (await this.storage.listDeferred()).map((credential) => ({
        ...deferredView(credential),
        nextCheckAt,
      }))
      return { deferred, changed: false }
    }
    let changed = false
    // One after the other, as credentials of the same offer can share a refresh token that can be used once
    for (const { id, nextCheckAt } of await this.storage.listDeferred()) {
      if (nextCheckAt > Date.now()) continue
      const result = await this.checkDeferredCredential(id)
      if (result?.status === 'issued' || result?.status === 'failed') changed = true
    }
    return { deferred: (await this.storage.listDeferred()).map(deferredView), changed }
  }

  /** The same for one of them. Returns nothing when it isn't due, or someone else is asking for it. */
  async checkDeferredCredential(id: string): Promise<DeferredResult | undefined> {
    await this.refuseIfRevoked()
    const deferred = await this.storage.claimDeferred(id, Date.now() + MINUTE_MS)
    if (!deferred) return undefined
    const errorOf = (result: DeferredResult) => ('error' in result ? result.error : undefined)
    const result = await this.record<DeferredResult>(
      {
        id,
        flow: 'deferred',
        action: 'check',
        replace: true,
        errorOf,
        // The wallet asks every few seconds
        keep: (result) => result.status !== 'pending' || errorOf(result) !== undefined,
      },
      ({ issuance }) => issuance.checkDeferred(deferred)
    )
    if (result.status === 'pending' || result.status === 'cancelled') return result

    await this.forgetDeferred(deferred)
    if (result.status === 'failed') {
      await this.logDeferred(deferred, { status: 'failed', reason: result.reason, unseen: true })
    } else {
      const credentials = [issuedEntry(this.toView(result.credential))]
      // The user waits for a new credential, but not for new copies of one that they have
      const unseen = deferred.renews ? undefined : true
      await this.logDeferred(deferred, { status: 'completed', credentials, unseen })
    }
    return result
  }

  /** Stops asking for a credential that the issuer is still preparing. The issuer is not told. */
  async cancelDeferred(id: string): Promise<void> {
    const deferred = (await this.storage.listDeferred()).find((credential) => credential.id === id)
    if (!deferred) return
    await this.forgetDeferred(deferred)
    await this.logDeferred(deferred, { status: 'cancelled' })
  }

  private async forgetDeferred(deferred: DeferredCredential): Promise<void> {
    await this.storage.deleteDeferred(deferred.id)
    await this.issuance.releaseDeferredKeys(deferred)
    // Of a client that tried to renew the credential while the issuer was preparing it
    if (deferred.renews) await this.protocolLog.delete(deferred.renews)
  }

  async deleteCredential(id: string): Promise<void> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential) return
    await this.storage.deleteCredential(id)
    await this.protocolLog.delete(id)
    const { credentialIssuer: identifier, issuerName: name, trust } = credential
    await this.issuance.releaseCredentialKeys(credential)
    const renewal = (await this.storage.listDeferred()).find(({ renews }) => renews === id)
    if (renewal) await this.cancelDeferred(renewal.id)
    await this.log({
      id: await randomId(this.crypto),
      type: 'deletion',
      status: 'completed',
      party: { identifier, name, trust },
      credentials: [stored(credential)],
    })
  }

  private async takeRequest(id: string): Promise<PendingRequest> {
    const request = await this.storage.takeRequest(id)
    if (!request || request.createdAt + REQUEST_LIFETIME_MS[request.type] < Date.now()) {
      if (request?.type === 'authorization') await this.signer.deleteKey(request.key.keyId)
      throw new WalletError('request_not_found', 'The request expired or was already handled')
    }
    return request
  }

  private toView({ copies, claims, refresh, transactionTypes: _, ...credential }: StoredCredential): CredentialView {
    return {
      ...credential,
      claims: userClaims({ format: credential.format, claims }),
      renewable: refresh !== undefined,
      unusedCopies: copies.filter(({ uses, keyId }) => uses === 0 || keyId === undefined).length,
      unbound: isUnbound({ copies }) || undefined,
      validUntil: this.formats[credential.format].inspect(copies[0]?.encoded ?? '').validUntil?.getTime(),
    }
  }
}

const createFormats = (options: Pick<WalletOptions, 'fetch' | 'crypto'>): CredentialFormats => ({
  'dc+sd-jwt': new SdJwtVcFormat(options),
  mso_mdoc: new MdocFormat(options),
})

async function describeIssuer(issuance: IssuanceFlow, input: string, id: string): Promise<IssuerView> {
  const { protocol, search, hash } = new URL(input)
  if (!/^https?:$/.test(protocol) || search || hash) {
    throw new WalletError(
      'invalid_request',
      'The link is not a credential offer, a presentation request or the address of an issuer'
    )
  }
  if (protocol === 'http:' && !getGlobalConfig().allowInsecureUrls) {
    throw new WalletError('invalid_request', 'The address of an issuer has to start with https')
  }
  return issuance.describeIssuer(input, id)
}

const issuedEntry = (view: CredentialView) => ({
  ...stored(view),
  claims: describeClaims(view.claims, view.claimLabels),
})

const deferredView = (deferred: DeferredCredential): DeferredView => {
  const { id, createdAt, nextCheckAt, name, format, display, issuer, renews } = deferred
  return {
    id,
    createdAt,
    nextCheckAt,
    name,
    format,
    display,
    issuerName: issuer.name,
    credentialIssuer: issuer.identifier,
    renewal: renews !== undefined,
  }
}
