import { Openid4vciClient } from '@openid4vc/openid4vci'
import { Openid4vpClient } from '@openid4vc/openid4vp'
import { createCallbacks, randomId, type WalletFetch } from './callbacks.ts'
import { WalletError } from './error.ts'
import { IssuanceFlow } from './issuance.ts'
import { MdocFormat } from './mdoc.ts'
import { PresentationFlow, userClaims } from './presentation.ts'
import { SdJwtVcFormat } from './sd-jwt-vc.ts'
import { noTrustAnchors } from './trust.ts'
import type {
  ApproveResult,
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

  constructor(options: WalletOptions) {
    const { storage, keys, crypto, fetch, provider, redirectUri } = options
    const { trust = noTrustAnchors, clientId = 'eudi-test-wallet' } = options
    const callbacks = createCallbacks({ keys, crypto, fetch, clientId })
    const formats = {
      'dc+sd-jwt': new SdJwtVcFormat({ keys, crypto, fetch }),
      mso_mdoc: new MdocFormat({ keys, crypto }),
    }

    this.storage = storage
    this.keys = keys
    this.crypto = crypto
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
    options: { txCode?: string; selection?: Record<string, string> } = {}
  ): Promise<ApproveResult> {
    const request = await this.takeRequest(id)
    try {
      if (request.type === 'authorization') {
        throw new WalletError('request_not_found', 'The request waits for the user to sign in at the issuer')
      }
      if (request.type === 'offer' && request.view.signIn) {
        const authorization = await this.issuance.authorize(request)
        await this.storage.saveRequest(authorization.request)
        return { type: 'authorization', url: authorization.url }
      }
      if (request.type === 'offer') {
        const credentials = await this.issuance.approve(request, options.txCode)
        return { type: 'offer', credentials: credentials.map(toView) }
      }
      return { type: 'presentation', ...(await this.presentation.approve(request, options.selection)) }
    } catch (error) {
      await this.storage.saveRequest(request)
      throw error
    }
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
    return { type: 'offer', credentials: (await this.issuance.complete(request, url)).map(toView) }
  }

  /** Tells a verifier that the user declined. An issuer is not told. */
  async decline(id: string): Promise<void> {
    const request = await this.takeRequest(id)
    if (request.type === 'presentation') await this.presentation.decline(request)
    if (request.type === 'authorization') await this.keys.delete(request.key.keyId)
  }

  async listCredentials(): Promise<CredentialView[]> {
    return (await this.storage.listCredentials()).map(toView)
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
}

const toView = ({ copies, claims, ...credential }: StoredCredential): CredentialView => ({
  ...credential,
  claims: userClaims({ format: credential.format, claims }),
  unusedCopies: copies.filter(({ uses }) => uses === 0).length,
})
