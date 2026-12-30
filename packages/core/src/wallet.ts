import { Openid4vciClient } from '@openid4vc/openid4vci'
import { Openid4vpClient } from '@openid4vc/openid4vp'
import { getGlobalConfig } from '@openid4vc/utils'
import { followToWallet } from './authorization-page.ts'
import { createCallbacks, randomId, type WalletFetch } from './callbacks.ts'
import { WalletError } from './error.ts'
import type { CredentialFormats } from './format.ts'
import { describeClaims, offered, presented, stored } from './history.ts'
import { ISSUANCE_PROTOCOL, IssuanceFlow, type ReceivedCredentials } from './issuance.ts'
import { fetchImage } from './limited-fetch.ts'
import { MdocFormat } from './mdoc.ts'
import { isUnbound, PresentationFlow, type PresentationSelection, selectedOptions, userClaims } from './presentation.ts'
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
import { createStatusReader } from './validity.ts'

const MINUTE_MS = 60 * 1000
/** Signing in at an issuer can take a while, for example with an eID card. */
const REQUEST_LIFETIME_MS = { offer: 10 * MINUTE_MS, presentation: 10 * MINUTE_MS, authorization: 60 * MINUTE_MS }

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
  /** The `client_id` of the wallet at authorization servers. */
  clientId?: string
  /**
   * Where issuers return the user to after they signed in. The client passes the whole URL to `completeAuthorization`.
   * Without it the wallet only supports offers with a pre-authorized code.
   */
  redirectUri?: string
  /** Keeps status lists, also for other users. By default they are loaded each time. */
  statusLists?: TrustListCache
}

/** The wallet of one user: receive a request, show it, then approve or decline it. */
export class Wallet {
  private readonly storage: WalletStorage
  private readonly signer: Signer
  private readonly crypto: WalletCrypto
  private readonly issuance: IssuanceFlow
  private readonly presentation: PresentationFlow
  private readonly formats: CredentialFormats
  private readonly fetch: WalletFetch
  private readonly statusLists?: TrustListCache

  constructor(options: WalletOptions) {
    const { storage, signer, crypto, fetch, provider, redirectUri } = options
    const { trust = noTrustAnchors, clientId = 'nefolio' } = options
    const callbacks = createCallbacks({ signer, crypto, fetch, clientId })
    const formats: CredentialFormats = {
      'dc+sd-jwt': new SdJwtVcFormat({ crypto, fetch }),
      mso_mdoc: new MdocFormat({ crypto }),
    }

    this.storage = storage
    this.signer = signer
    this.crypto = crypto
    this.formats = formats
    this.fetch = fetch
    this.statusLists = options.statusLists
    this.issuance = new IssuanceFlow({
      client: new Openid4vciClient({ callbacks }),
      callbacks,
      clientId,
      crypto,
      formats,
      signer,
      provider,
      redirectUri,
      storage,
      trust,
    })
    this.presentation = new PresentationFlow({
      client: new Openid4vpClient({ callbacks }),
      fetch,
      formats,
      storage,
      trust,
      crypto,
      requireTrustedVerifiers: options.requireTrustedVerifiers,
    })
  }

  /**
   * Reads a credential offer or presentation request, for example from a QR code. Nothing is sent before approval. For the
   * URL of an issuer it returns what the user can get there.
   */
  async receiveRequest(input: string): Promise<RequestView> {
    if (!URL.canParse(input)) throw new WalletError('invalid_request', 'The input is not a link')
    const url = new URL(input)
    const params = url.searchParams
    const base = { id: await randomId(this.crypto), createdAt: Date.now() }

    let request: Exclude<PendingRequest, { type: 'authorization' }>
    if (params.has('credential_offer') || params.has('credential_offer_uri')) {
      request = await this.issuance.receive(input, base)
    } else if (params.has('client_id')) {
      request = await this.presentation.receive(input, base)
    } else if (/^https?:$/.test(url.protocol) && !url.search && !url.hash) {
      if (url.protocol === 'http:' && !getGlobalConfig().allowInsecureUrls) {
        throw new WalletError('invalid_request', 'The address of an issuer has to start with https')
      }
      return this.issuance.describeIssuer(input, base.id)
    } else {
      throw new WalletError(
        'invalid_request',
        'The link is not a credential offer, a presentation request or the address of an issuer'
      )
    }

    await this.storage.saveRequest(request)
    return request.view
  }

  /** The same for a request that a website passed to the Digital Credentials API. See `ApproveResult` for the response. */
  async receiveDcApiRequest(input: DcApiRequest): Promise<RequestView> {
    const base = { id: await randomId(this.crypto), createdAt: Date.now() }
    const flow = input.protocol === ISSUANCE_PROTOCOL ? this.issuance : this.presentation
    const request = await flow.receiveDcApi(input, base)
    await this.storage.saveRequest(request)
    return request.view
  }

  /** When it fails the request can be approved again, for example with the right transaction code. */
  async approve(
    id: string,
    options: { txCode?: string; confirmation?: unknown } & PresentationSelection = {}
  ): Promise<ApproveResult> {
    const request = await this.takeRequest(id)
    let submission: { redirectUri?: string; response?: DcApiResponse }
    try {
      if (request.type === 'authorization') {
        throw new WalletError('request_not_found', 'The request waits for the user to sign in at the issuer')
      }
      if (request.type === 'offer' && request.view.signIn) {
        return await this.logFailure(request, () => this.authorize(request))
      }
      if (request.type === 'offer') {
        return await this.issue(request, () => this.issuance.approve(request, options.txCode))
      }
      const { selection, choices, confirmation } = options
      const approved = await this.signer.approve(request, { selection, choices }, confirmation)
      const { verifier: party, transactions } = request.view
      const credentials = presented(selectedOptions(request.view, { selection, choices }).map(({ option }) => option))
      try {
        submission = await this.presentation.approve(request, { selection, choices }, approved)
      } catch (error) {
        // Any other error is from before something was sent
        if (error instanceof WalletError && error.code === 'verifier_error') {
          await this.log({
            id,
            type: 'presentation',
            status: 'failed',
            reason: error.message,
            party,
            credentials,
            transactions,
          })
        }
        throw error
      }
      await this.log({ id, type: 'presentation', status: 'completed', party, credentials, transactions })
    } catch (error) {
      await this.storage.saveRequest(request)
      throw error
    }

    // From here on the presentation is sent, so it can't be approved again
    if (!request.authorizationId) return { type: 'presentation', ...submission }
    return this.continueIssuance(request.authorizationId, submission.redirectUri)
  }

  /** Receives credentials, and keeps in the history how that went. */
  private async issue(request: { view: OfferView }, receive: () => Promise<ReceivedCredentials>): Promise<OfferResult> {
    const { credentials, deferred } = await this.logFailure(request, receive)
    const views = credentials.map((credential) => this.toView(credential))
    if (views.length > 0) {
      await this.log({
        id: request.view.id,
        type: 'issuance',
        status: 'completed',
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
    }
  }

  private async logFailure<T>({ view }: { view: OfferView }, action: () => Promise<T>): Promise<T> {
    try {
      return await action()
    } catch (error) {
      const reason = error instanceof WalletError ? error.message : 'Something went wrong'
      const credentials = offered(view)
      await this.log({ id: view.id, type: 'issuance', status: 'failed', reason, party: view.issuer, credentials })
      throw error
    }
  }

  /** The entry of a deferred credential is replaced when it is known what became of it. */
  private logDeferred(
    { id, name, format, claims, issuer, renews }: DeferredCredential,
    outcome: Pick<HistoryEntry, 'status' | 'reason'> & Partial<Pick<HistoryEntry, 'credentials'>>
  ): Promise<void> {
    const renewed = renews ? true : undefined
    return this.log({
      id,
      type: 'issuance',
      renewed,
      party: issuer,
      credentials: [{ name, format, claims }],
      ...outcome,
    })
  }

  private log(entry: Omit<HistoryEntry, 'createdAt'>): Promise<void> {
    return this.storage.saveHistoryEntry({ ...entry, createdAt: Date.now() })
  }

  private async authorize(offer: Extract<PendingRequest, { type: 'offer' }>): Promise<ApproveResult> {
    const { request, url, presentation } = await this.issuance.authorize(offer)
    if (!presentation) {
      await this.storage.saveRequest(request)
      return { type: 'authorization', url }
    }

    try {
      const base = { id: await randomId(this.crypto), createdAt: Date.now() }
      const required = await this.presentation.receive(presentation, base)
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
    const url = await this.logFailure(authorization, async () => {
      const url = start && (await followToWallet(this.fetch, start, authorization.redirectUri).catch(() => undefined))
      if (url) return url
      await this.abandon(authorizationId)
      throw new WalletError('issuer_error', 'The issuer did not continue after the presentation')
    })
    return this.completeAuthorization(url)
  }

  /** Receives the credentials of an approved offer, with the URL that the issuer redirected the user to. */
  async completeAuthorization(url: string): Promise<OfferResult> {
    const state = URL.canParse(url) ? new URL(url).searchParams.get('state') : null
    if (!state) throw new WalletError('invalid_request', 'The link is not a response of an issuer')
    // Only the wallet that started the issuance has it, so a response can't be slipped to someone else
    const request = await this.takeRequest(state)
    if (request.type !== 'authorization') {
      await this.storage.saveRequest(request)
      throw new WalletError('invalid_request', 'The link is not a response of an issuer')
    }
    return this.issue(request, () => this.issuance.complete(request, url))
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
    const credentials = presented(selectedOptions(request.view).map(({ option }) => option))
    await this.log({ id, type: 'presentation', status: 'declined', party: verifier, credentials, transactions })
    // The offer that the presentation is for is over as well
    if (request.authorizationId) await this.abandon(request.authorizationId)
    await this.presentation.decline(request)
  }

  private async abandon(authorizationId: string): Promise<void> {
    const request = await this.storage.takeRequest(authorizationId)
    if (request?.type === 'authorization') await this.signer.deleteKey(request.key.keyId)
  }

  /** What the user did with the wallet, the newest first. It has which data was shared, but not the values. */
  listHistory(): Promise<HistoryEntry[]> {
    return this.storage.listHistory()
  }

  deleteHistoryEntry(id: string): Promise<void> {
    return this.storage.deleteHistoryEntry(id)
  }

  async listCredentials(): Promise<CredentialView[]> {
    return (await this.storage.listCredentials()).map((credential) => this.toView(credential))
  }

  /** Whether the issuers revoked or suspended credentials. Those without a status are left out. */
  async credentialStatuses(): Promise<Record<string, CredentialStatus>> {
    const readStatus = this.statusReader()
    const statuses = await Promise.all(
      (await this.storage.listCredentials()).map(async (credential) => {
        const status = this.statusReference(credential)
        return status ? [[credential.id, await readStatus(status)] as const] : []
      })
    )
    return Object.fromEntries(statuses.flat())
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
    if (!displays.some(({ logo, backgroundImage }) => url === logo || url === backgroundImage)) return undefined
    return fetchImage(this.fetch, url)
  }

  /** Gets new copies of a credential from its issuer, which can also have other data in them. */
  async renewCredential(id: string): Promise<CredentialView> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential) throw new WalletError('request_not_found', 'The credential does not exist')
    const renewed = await this.issuance.renew(credential)
    if ('transactionId' in renewed) {
      await this.logDeferred(renewed, { status: 'pending' })
      return this.toView(credential)
    }
    const view = this.toView(renewed)
    await this.log({
      id: await randomId(this.crypto),
      type: 'issuance',
      renewed: true,
      status: 'completed',
      party: { identifier: view.credentialIssuer, name: view.issuerName, trust: view.trust },
      credentials: [issuedEntry(view)],
    })
    return view
  }

  /**
   * Asks the issuers again for the credentials that they needed more time for, when it is time to. The client has to
   * call it, as the wallet does nothing by itself.
   */
  async checkDeferred(): Promise<{ deferred: DeferredView[]; changed: boolean }> {
    let changed = false
    // One after the other, as credentials of the same offer can share a refresh token that can be used once
    for (const { id, nextCheckAt } of await this.storage.listDeferred()) {
      if (nextCheckAt > Date.now()) continue
      const deferred = await this.storage.claimDeferred(id, Date.now() + MINUTE_MS)
      if (!deferred) continue
      const result = await this.issuance.checkDeferred(deferred)
      if (result.status === 'pending' || result.status === 'cancelled') continue

      changed = true
      await this.forgetDeferred(deferred)
      if (result.status === 'failed') await this.logDeferred(deferred, result)
      else {
        const credentials = [issuedEntry(this.toView(result.credential))]
        await this.logDeferred(deferred, { status: 'completed', credentials })
      }
    }
    return { deferred: (await this.storage.listDeferred()).map(deferredView), changed }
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
  }

  async deleteCredential(id: string): Promise<void> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential) return
    await this.storage.deleteCredential(id)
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

  private toView({ copies, claims, refresh, ...credential }: StoredCredential): CredentialView {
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
