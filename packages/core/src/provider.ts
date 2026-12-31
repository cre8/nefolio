import { Openid4vciWalletProvider } from '@openid4vc/openid4vci'
import { base64url, dateToSeconds } from '@owf/identity-common'
import type { Jwk, JwsSigner, SignJwsCallback } from '@owf/jose'
import { StatusList, StatusType, signStatusListJwt } from '@owf/token-status-list'
import { createCertificate, toPem } from '@owf/x509'
import type { WalletProvider } from './types.ts'
import { generateEs256KeyPair, signEs256 } from './webcrypto.ts'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** TS3 asks for at least 10000 entries, so that an entry says little about whose it is. */
const STATUS_LIST_SIZE = 2 ** 14
/** The only one that is revoked. It is behind the others, so that no attestation of a wallet ever has it. */
const REVOKED_INDEX = STATUS_LIST_SIZE
const HOUR = 60 * 60
/** An issuer can keep the list for `ttl`. A signed one is handed out only as long as it then doesn't expire before that. */
const STATUS_LIST_TTL = 12 * HOUR
const STATUS_LIST_LIFETIME = 24 * HOUR

/** The entries of a list that wallets can be revoked on. Each attestation has one of its own. */
export const WALLET_STATUS_LIST_SIZE = 2 ** 17
/** Short, as whoever revokes a wallet for a test wants to see it. The same as `Cache-Control` in `app.ts`. */
export const WALLET_STATUS_LIST_TTL = 5 * 60
/** How long a signed one is handed out. Another server or isolate can have revoked a wallet in the meantime. */
const WALLET_STATUS_LIST_REUSE_MS = 60 * 1000
/** Above the longest that a list can get, about 21,900 characters when half of its entries are revoked. */
const PADDED_LENGTH = 22_000

/** The status lists that were signed last. Not promises, as a Worker can't wait for what another request started. */
export interface ProviderCache {
  statusList?: { url: string; signedAt: number; jwt: string }
  walletStatusLists?: Map<string, { signedAt: number; jwt: string }>
  /** Counts the revocations, so that no list is kept that was read before the last one. */
  revocations?: number
}

/**
 * Takes an entry of a status list for one new attestation of a wallet, which nothing else gets until `expiresAt` (in
 * milliseconds). Throws when the wallet was revoked.
 */
export type TakeStatus = (expiresAt: number) => Promise<{ list: string; idx: number }>

interface ProviderOptions {
  loadIdentity: () => Promise<WalletProviderIdentity>
  /** Where the provider describes itself, with the status lists below it. */
  url: string
  /** For a server that creates a new provider for each request. */
  cache?: ProviderCache
  /** Set by `forWallet`. Without it the attestations refer to a list on which no wallet can be revoked. */
  takeStatus?: TakeStatus
}

/** The key and certificates of a wallet provider. Issuers that trust `rootCertificate` accept its attestations. */
export interface WalletProviderIdentity {
  privateJwk: Jwk
  /** Base64 encoded DER, as in an `x5c` header. */
  certificate: string
  rootCertificate: string
}

/** Attestations must not be signed with a self-signed certificate, so this also creates a root. Its key is not kept. */
export async function createWalletProviderIdentity(): Promise<WalletProviderIdentity> {
  const root = await generateEs256KeyPair()
  const leaf = await generateEs256KeyPair()
  const subject = (commonName: string) =>
    [
      ['organizationName', 'Nefolio, not for production'],
      ['commonName', commonName],
    ] as const
  const shared = {
    notBefore: new Date(Date.now() - HOUR_MS),
    notAfter: new Date(Date.now() + 10 * 365 * DAY_MS),
    signatureAlgorithm: 'ES256' as const,
    signer: (tbs: Uint8Array) => signEs256(root.privateJwk, tbs),
    hasher: async (data: ArrayBuffer) => new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
  }
  const serialNumber = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    // Positive, and without a leading zero
    bytes[0] = ((bytes[0] ?? 0) & 0x3f) | 0x40
    return bytes
  }

  const rootCertificate = await createCertificate({
    ...shared,
    subject: subject('Test Wallet Provider Root'),
    subjectPublicKey: root.publicJwk as JsonWebKey,
    serialNumber: serialNumber(),
    basicConstraints: { cA: true, pathLenConstraint: 0 },
  })
  const certificate = await createCertificate({
    ...shared,
    subject: subject('Test Wallet Provider'),
    subjectPublicKey: leaf.publicJwk as JsonWebKey,
    issuerCertificate: rootCertificate.der,
    serialNumber: serialNumber(),
  })
  return {
    privateJwk: leaf.privateJwk,
    certificate: base64(certificate.der),
    rootCertificate: base64(rootCertificate.der),
  }
}

/**
 * A wallet provider for testing: it attests whatever it is asked to, without checking anything. Its attestations have
 * the claims of TS3, but the keys they describe are software keys.
 */
export class TestWalletProvider implements WalletProvider {
  private readonly loadIdentity: () => Promise<WalletProviderIdentity>
  private readonly url: string
  private readonly cache: ProviderCache
  private readonly takeStatus?: TakeStatus

  constructor({ loadIdentity, url, cache = {}, takeStatus }: ProviderOptions) {
    this.loadIdentity = loadIdentity
    this.url = url
    this.cache = cache
    this.takeStatus = takeStatus
  }

  /** The same for one wallet, whose attestations can then be revoked. */
  forWallet(takeStatus: TakeStatus): WalletProvider {
    const { loadIdentity, url, cache } = this
    return new TestWalletProvider({ loadIdentity, url, cache, takeStatus })
  }

  async attestWallet({ clientId, publicJwk, state }: Parameters<WalletProvider['attestWallet']>[0]): Promise<string> {
    const { provider, signer } = await this.signing()
    const expiresAt = new Date(Date.now() + (state === 'expired' ? -HOUR_MS : HOUR_MS))
    return provider.createWalletAttestationJwt({
      signer,
      clientId,
      confirmation: { jwk: publicJwk },
      issuedAt: state === 'expired' ? new Date(expiresAt.getTime() - HOUR_MS) : undefined,
      expiresAt,
      walletName: 'Nefolio',
      walletLink: this.url,
      additionalPayload: {
        wallet_version: '0.1.0',
        wallet_solution_certification_information: 'Not certified, for testing only',
        // Another entry each time, so that issuers can't link the wallet by it
        client_status: await this.status(
          state === 'revoked'
            ? REVOKED_INDEX
            : 1 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % (STATUS_LIST_SIZE - 1)),
          // Otherwise it would not be a mistake any more
          state === 'revoked' ? undefined : this.takeStatus
        ),
      },
    })
  }

  async attestKeys(options: Parameters<WalletProvider['attestKeys']>[0]): Promise<string> {
    const { publicJwks, nonce, keyStorage, userAuthentication } = options
    const { provider, signer } = await this.signing()
    return provider.createKeyAttestationJwt({
      signer,
      nonce,
      attestedKeys: publicJwks.map((jwk) => ({ ...jwk, alg: 'ES256' })),
      expiresAt: new Date(Date.now() + HOUR_MS),
      keyStorage: [keyStorage?.[0] ?? 'iso_18045_basic'],
      userAuthentication: [userAuthentication?.[0] ?? 'iso_18045_basic'],
      certification: this.url,
      // TS3 allows one entry for all keys that are stored the same way. That could not be revoked for one wallet
      additionalPayload: { key_storage_status: await this.status(0, this.takeStatus) },
    })
  }

  /**
   * The Token Status List that attestations referred to before each had an entry of its own. Nobody knows whose they are, so
   * only the entry that is for testing is revoked. It never changes, so it is signed again only when the last one gets old.
   */
  async statusListJwt(): Promise<string> {
    const { statusList: last } = this.cache
    const oldest = Date.now() - (STATUS_LIST_LIFETIME - STATUS_LIST_TTL) * 1000
    if (last?.url === this.statusListUrl && last.signedAt > oldest) return last.jwt
    const signedAt = Date.now()
    const jwt = await this.signStatusList()
    this.cache.statusList = { url: this.statusListUrl, signedAt, jwt }
    return jwt
  }

  private signStatusList(): Promise<string> {
    const statuses: number[] = new Array(STATUS_LIST_SIZE + 8).fill(StatusType.Valid)
    statuses[REVOKED_INDEX] = StatusType.Invalid
    return this.signList(this.statusListUrl, new StatusList(statuses, 1), { ttl: STATUS_LIST_TTL })
  }

  /**
   * A list on which wallets can be revoked. `findRevoked` returns the revoked entries, or `undefined` when there is no such
   * list, and then this does too.
   */
  async walletStatusListJwt(
    id: string,
    findRevoked: (id: string) => Promise<number[] | undefined>
  ): Promise<string | undefined> {
    const uri = this.walletStatusListUrl(id)
    this.cache.walletStatusLists ??= new Map()
    const { walletStatusLists: lists, revocations } = this.cache
    const oldest = Date.now() - WALLET_STATUS_LIST_REUSE_MS
    const last = lists.get(uri)
    if (last && last.signedAt > oldest) return last.jwt

    const signedAt = Date.now()
    const revoked = await findRevoked(id)
    if (!revoked) return undefined
    const statuses: number[] = new Array(WALLET_STATUS_LIST_SIZE).fill(StatusType.Valid)
    for (const idx of revoked) statuses[idx] = StatusType.Invalid
    const list = new StatusList(statuses, 1)
    // The more entries are revoked, the longer the list. Random, as a proxy that compresses it would show that otherwise
    const missing = PADDED_LENGTH - base64url.encode(list.compressStatusListToBytes()).length
    const padding = base64url
      .encode(crypto.getRandomValues(new Uint8Array(PADDED_LENGTH)))
      .slice(0, Math.max(0, missing))
    const jwt = await this.signList(uri, list, { ttl: WALLET_STATUS_LIST_TTL, padding })

    if (this.cache.revocations === revocations) {
      for (const [other, { signedAt }] of lists) if (signedAt <= oldest) lists.delete(other)
      lists.set(uri, { signedAt, jwt })
    }
    return jwt
  }

  /** After a wallet was revoked, so that the next one who asks for a list sees it. */
  forgetWalletStatusLists(): void {
    this.cache.revocations = (this.cache.revocations ?? 0) + 1
    this.cache.walletStatusLists?.clear()
  }

  private async signList(
    uri: string,
    statusList: StatusList,
    claims: { ttl: number; padding?: string }
  ): Promise<string> {
    const { signer, signJws } = await this.signing()
    const issuedAt = dateToSeconds(new Date())
    const { jwt } = await signStatusListJwt({
      statusList,
      payload: { sub: uri, iat: issuedAt, exp: issuedAt + STATUS_LIST_LIFETIME, ...claims },
      signer,
      signJwsCallback: signJws,
    })
    return jwt
  }

  /** The certificate that issuers have to trust, as PEM. */
  async rootCertificate(): Promise<string> {
    const { rootCertificate } = await this.loadIdentity()
    return toPem(Uint8Array.from(atob(rootCertificate), (char) => char.charCodeAt(0)))
  }

  private get statusListUrl() {
    return `${this.url}/status-list`
  }

  private walletStatusListUrl(id: string) {
    return `${this.url}/status-lists/${id}`
  }

  /** `idx` is that on the list from before, for a provider that can't take another one. */
  private async status(idx: number, takeStatus: TakeStatus | undefined) {
    const expiresAt = Date.now() + 365 * DAY_MS
    const taken = await takeStatus?.(expiresAt)
    return {
      status: {
        status_list: taken
          ? { idx: taken.idx, uri: this.walletStatusListUrl(taken.list) }
          : { idx, uri: this.statusListUrl },
      },
      exp: dateToSeconds(new Date(expiresAt)),
    }
  }

  private async signing() {
    const { privateJwk, certificate } = await this.loadIdentity()
    const { d: _, ...publicJwk } = privateJwk
    const signJws: SignJwsCallback = async (_signer, { signingInputBytes }) => ({
      signature: base64url.encode(await signEs256(privateJwk, signingInputBytes)),
      signerJwk: publicJwk as Jwk,
    })
    const signer: JwsSigner = { method: 'x5c', alg: 'ES256', x5c: [certificate] }
    return { signer, signJws, provider: new Openid4vciWalletProvider({ callbacks: { signJws } }) }
  }
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
