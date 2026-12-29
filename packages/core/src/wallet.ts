import { Openid4vciClient } from '@openid4vc/openid4vci'
import { Openid4vpClient } from '@openid4vc/openid4vp'
import { followToWallet } from './authorization-page.ts'
import { createCallbacks, randomId, type WalletFetch } from './callbacks.ts'
import { WalletError } from './error.ts'
import type { CredentialFormats } from './format.ts'
import { IssuanceFlow } from './issuance.ts'
import { MdocFormat } from './mdoc.ts'
import { PresentationFlow, type PresentationSelection, userClaims } from './presentation.ts'
import { SdJwtVcFormat } from './sd-jwt-vc.ts'
import { noTrustAnchors } from './trust.ts'
import type {
  ApproveResult,
  CredentialStatus,
  CredentialView,
  KeyStore,
  OfferResult,
  PendingRequest,
  RequestView,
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
  keys: KeyStore
  crypto: WalletCrypto
  fetch: WalletFetch
  /** @default noTrustAnchors */
  trust?: TrustPolicy
  /** Refuse verifiers that the trust policy doesn't trust. By default the user is told, and decides. */
  requireTrustedVerifiers?: boolean
  /**
   * Called before a presentation is signed, with what the client passed to `approve` as `confirmation`. Has to throw when
   * the user did not confirm this request with this selection. Without it, calling `approve` is enough.
   */
  confirmPresentation?: (
    request: PendingRequest,
    selection: PresentationSelection,
    confirmation: unknown
  ) => Promise<void>
  /** Without it the wallet can't use issuers that require an attestation. */
  provider?: WalletProvider
  /** The `client_id` of the wallet at authorization servers. */
  clientId?: string
  /**
   * Where issuers return the user to after they signed in. The client passes the whole URL to `completeAuthorization`.
   * Without it the wallet only supports offers with a pre-authorized code.
   */
  redirectUri?: string
}

/** The wallet of one user: receive a request, show it, then approve or decline it. */
export class Wallet {
  private readonly storage: WalletStorage
  private readonly keys: KeyStore
  private readonly crypto: WalletCrypto
  private readonly issuance: IssuanceFlow
  private readonly presentation: PresentationFlow
  private readonly formats: CredentialFormats
  private readonly fetch: WalletFetch
  private readonly confirmPresentation: WalletOptions['confirmPresentation']

  constructor(options: WalletOptions) {
    const { storage, keys, crypto, fetch, provider, redirectUri } = options
    const { trust = noTrustAnchors, clientId = 'eudi-test-wallet' } = options
    const callbacks = createCallbacks({ keys, crypto, fetch, clientId })
    const formats: CredentialFormats = {
      'dc+sd-jwt': new SdJwtVcFormat({ keys, crypto, fetch }),
      mso_mdoc: new MdocFormat({ keys, crypto }),
    }

    this.storage = storage
    this.keys = keys
    this.crypto = crypto
    this.formats = formats
    this.fetch = fetch
    this.confirmPresentation = options.confirmPresentation
    this.issuance = new IssuanceFlow({
      client: new Openid4vciClient({ callbacks }),
      callbacks,
      clientId,
      crypto,
      formats,
      keys,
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

  /** Reads a credential offer or presentation request, for example from a QR code. Nothing is sent before approval. */
  async receiveRequest(input: string): Promise<RequestView> {
    if (!URL.canParse(input)) throw new WalletError('invalid_request', 'The input is not a link')
    const params = new URL(input).searchParams
    const base = { id: await randomId(this.crypto), createdAt: Date.now() }

    let request: Exclude<PendingRequest, { type: 'authorization' }>
    if (params.has('credential_offer') || params.has('credential_offer_uri')) {
      request = await this.issuance.receive(input, base)
    } else if (params.has('client_id')) {
      request = await this.presentation.receive(input, base)
    } else {
      throw new WalletError('invalid_request', 'The link is not a credential offer or presentation request')
    }

    await this.storage.saveRequest(request)
    return request.view
  }

  /** When it fails the request can be approved again, for example with the right transaction code. */
  async approve(
    id: string,
    options: { txCode?: string; confirmation?: unknown } & PresentationSelection = {}
  ): Promise<ApproveResult> {
    const request = await this.takeRequest(id)
    let redirectUri: string | undefined
    try {
      if (request.type === 'authorization') {
        throw new WalletError('request_not_found', 'The request waits for the user to sign in at the issuer')
      }
      if (request.type === 'offer' && request.view.signIn) {
        return await this.authorize(request)
      }
      if (request.type === 'offer') {
        const credentials = await this.issuance.approve(request, options.txCode)
        return { type: 'offer', credentials: credentials.map((credential) => this.toView(credential)) }
      }
      const { selection, choices, confirmation } = options
      await this.confirmPresentation?.(request, { selection, choices }, confirmation)
      redirectUri = (await this.presentation.approve(request, { selection, choices })).redirectUri
    } catch (error) {
      await this.storage.saveRequest(request)
      throw error
    }

    // From here on the presentation is sent, so it can't be approved again
    if (!request.authorizationId) return { type: 'presentation', redirectUri }
    return this.continueIssuance(request.authorizationId, redirectUri)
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
      await this.keys.delete(request.key.keyId)
      throw error
    }
  }

  /** The issuer has what it asked for, and now returns the user to the wallet. That is done here, without a browser. */
  private async continueIssuance(authorizationId: string, start: string | undefined): Promise<OfferResult> {
    const authorization = await this.takeRequest(authorizationId)
    const redirectUri = authorization.type === 'authorization' ? authorization.redirectUri : ''
    await this.storage.saveRequest(authorization)
    const url = start && (await followToWallet(this.fetch, start, redirectUri).catch(() => undefined))
    if (!url) {
      await this.decline(authorizationId)
      throw new WalletError('issuer_error', 'The issuer did not continue after the presentation')
    }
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
    return {
      type: 'offer',
      credentials: (await this.issuance.complete(request, url)).map((credential) => this.toView(credential)),
    }
  }

  /** Tells a verifier that the user declined. An issuer is not told. */
  async decline(id: string): Promise<void> {
    const request = await this.takeRequest(id)
    if (request.type === 'presentation') {
      // The offer that the presentation is for is over as well
      if (request.authorizationId) await this.decline(request.authorizationId)
      await this.presentation.decline(request)
    }
    if (request.type === 'authorization') await this.keys.delete(request.key.keyId)
  }

  async listCredentials(): Promise<CredentialView[]> {
    return (await this.storage.listCredentials()).map((credential) => this.toView(credential))
  }

  /** Whether the issuers revoked or suspended credentials. Those without a status are left out. */
  async credentialStatuses(): Promise<Record<string, CredentialStatus>> {
    const readStatus = createStatusReader({ fetch: this.fetch, crypto: this.crypto })
    const statuses = await Promise.all(
      (await this.storage.listCredentials()).map(async ({ id, format, copies }) => {
        const { status } = this.formats[format].inspect(copies[0]?.encoded ?? '')
        return status ? [[id, await readStatus(status)] as const] : []
      })
    )
    return Object.fromEntries(statuses.flat())
  }

  /** Loads an image of a credential, or `undefined` when the credential doesn't have it. */
  async fetchImage(id: string, url: string): Promise<Response | undefined> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential?.display?.some(({ logo, backgroundImage }) => url === logo || url === backgroundImage)) {
      return undefined
    }
    const response = await this.fetch(url, { headers: { Accept: 'image/*' } }, { type: 'jwks' })
    return response.ok ? (response as unknown as Response) : undefined
  }

  async deleteCredential(id: string): Promise<void> {
    const credential = (await this.storage.listCredentials()).find((credential) => credential.id === id)
    if (!credential) return
    await this.storage.deleteCredential(id)
    await Promise.all(credential.copies.map(({ keyId }) => this.keys.delete(keyId)))
  }

  private async takeRequest(id: string): Promise<PendingRequest> {
    const request = await this.storage.takeRequest(id)
    if (!request || request.createdAt + REQUEST_LIFETIME_MS[request.type] < Date.now()) {
      if (request?.type === 'authorization') await this.keys.delete(request.key.keyId)
      throw new WalletError('request_not_found', 'The request expired or was already handled')
    }
    return request
  }

  private toView({ copies, claims, ...credential }: StoredCredential): CredentialView {
    return {
      ...credential,
      claims: userClaims({ format: credential.format, claims }),
      unusedCopies: copies.filter(({ uses }) => uses === 0).length,
      validUntil: this.formats[credential.format].inspect(copies[0]?.encoded ?? '').validUntil?.getTime(),
    }
  }
}
