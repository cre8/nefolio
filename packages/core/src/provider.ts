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

/** The status list that was signed last. Not a promise, as a Worker can't wait for what another request started. */
export interface ProviderCache {
  statusList?: { url: string; signedAt: number; jwt: string }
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
  /** Where the provider describes itself, with the status list at `/status-list` below it. */
  private readonly url: string
  private readonly cache: ProviderCache

  /** `cache` is for a server that creates a new provider for each request. */
  constructor(options: {
    loadIdentity: () => Promise<WalletProviderIdentity>
    url: string
    cache?: ProviderCache
  }) {
    this.loadIdentity = options.loadIdentity
    this.url = options.url
    this.cache = options.cache ?? {}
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
        // A random entry each time, so that issuers can't link the wallet by it
        client_status: this.status(
          state === 'revoked'
            ? REVOKED_INDEX
            : 1 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % (STATUS_LIST_SIZE - 1))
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
      // All keys are stored the same way, so they share an entry
      additionalPayload: { key_storage_status: this.status(0) },
    })
  }

  /**
   * The Token Status List the attestations refer to. Of a wallet nothing is ever revoked, only the entry that is for
   * testing. It never changes, so it is signed again only when the last one gets old.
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

  private async signStatusList(): Promise<string> {
    const { signer, signJws } = await this.signing()
    const statuses: number[] = new Array(STATUS_LIST_SIZE + 8).fill(StatusType.Valid)
    statuses[REVOKED_INDEX] = StatusType.Invalid
    const issuedAt = dateToSeconds(new Date())
    const { jwt } = await signStatusListJwt({
      statusList: new StatusList(statuses, 1),
      payload: {
        sub: this.statusListUrl,
        iat: issuedAt,
        exp: issuedAt + STATUS_LIST_LIFETIME,
        ttl: STATUS_LIST_TTL,
      },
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

  private status(idx: number) {
    return {
      status: { status_list: { idx, uri: this.statusListUrl } },
      exp: dateToSeconds(new Date(Date.now() + 365 * DAY_MS)),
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
