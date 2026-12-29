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
      ['organizationName', 'EUDI Test Wallet, not for production'],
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

  constructor(options: { loadIdentity: () => Promise<WalletProviderIdentity>; url: string }) {
    this.loadIdentity = options.loadIdentity
    this.url = options.url
  }

  async attestWallet({ clientId, publicJwk }: Parameters<WalletProvider['attestWallet']>[0]): Promise<string> {
    const { provider, signer } = await this.signing()
    return provider.createWalletAttestationJwt({
      signer,
      clientId,
      confirmation: { jwk: publicJwk },
      expiresAt: new Date(Date.now() + HOUR_MS),
      walletName: 'EUDI Test Wallet',
      walletLink: this.url,
      additionalPayload: {
        wallet_version: '0.1.0',
        wallet_solution_certification_information: 'Not certified, for testing only',
        // A random entry each time, so that issuers can't link the wallet by it
        client_status: this.status(1 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % (STATUS_LIST_SIZE - 1))),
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

  /** The Token Status List the attestations refer to. Nothing is ever revoked. */
  async statusListJwt(): Promise<string> {
    const { signer, signJws } = await this.signing()
    const { jwt } = await signStatusListJwt({
      statusList: new StatusList(new Array(STATUS_LIST_SIZE).fill(StatusType.Valid), 1),
      payload: {
        sub: this.statusListUrl,
        iat: dateToSeconds(new Date()),
        exp: dateToSeconds(new Date(Date.now() + DAY_MS)),
        ttl: 12 * 60 * 60,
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
