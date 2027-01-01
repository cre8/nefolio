// @peculiar/x509 needs it
import 'reflect-metadata'
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  CRLDistributionPointsExtension,
  type Extension,
  KeyUsageFlags,
  KeyUsagesExtension,
  SubjectAlternativeNameExtension,
  X509Certificate,
  X509CertificateGenerator,
  X509CrlGenerator,
  X509CrlReason,
} from '@peculiar/x509'
import { type CryptoKey, generateKeyPair } from 'jose'

const KEY_USAGE = '2.5.29.15'
const HOUR_MS = 60 * 60 * 1000
const SIGNING_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' }

export const dnsName = (value: string) => new SubjectAlternativeNameExtension([{ type: 'dns', value }])

/** A certificate authority. Certificates are base64 encoded DER, as in an `x5c` header. */
export interface Authority {
  certificate: string
  /** Its key identifier (base64url), as a DCQL query names trusted authorities with `aki`. */
  keyIdentifier: string
  issue(publicKey: CryptoKey, subject: string, extensions?: Extension[]): Promise<string>
  /** An authority below this one. */
  createAuthority(name: string, options?: AuthorityOptions): Promise<Authority>
  /** Its list of revoked certificates (CRL), as DER. */
  revocationList(options?: { revoked?: string[]; thisUpdate?: Date; nextUpdate?: Date | null }): Promise<Uint8Array>
}

export interface AuthorityOptions {
  /** Where the certificates that it issues say that its CRL is. */
  crlUrls?: string[]
  /** Its own certificate says that it can't sign CRLs. */
  withoutCrlSign?: boolean
  /** How many authorities can be below it in a chain. An authority below another one allows none by default. */
  pathLength?: number
}

export const createAuthority = (name: string, options?: AuthorityOptions): Promise<Authority> =>
  createAuthorityBelow(undefined, name, options)

async function createAuthorityBelow(
  parent: { issue: Authority['issue'] } | undefined,
  name: string,
  { crlUrls = [], withoutCrlSign = false, pathLength = parent && 0 }: AuthorityOptions = {}
): Promise<Authority> {
  const keys = await generateKeyPair('ES256', { extractable: true })
  const validity = {
    notBefore: new Date(Date.now() - HOUR_MS),
    notAfter: new Date(Date.now() + 365 * 24 * HOUR_MS),
  }
  const usages = new KeyUsagesExtension(KeyUsageFlags.keyCertSign | (withoutCrlSign ? 0 : KeyUsageFlags.cRLSign), true)
  const certificate = parent
    ? new X509Certificate(
        await parent.issue(keys.publicKey, name, [new BasicConstraintsExtension(true, pathLength, true), usages])
      )
    : await X509CertificateGenerator.createSelfSigned({
        ...validity,
        name,
        keys,
        signingAlgorithm: SIGNING_ALGORITHM,
        extensions: [new BasicConstraintsExtension(true, pathLength, true), usages],
      })

  const keyIdentifier = await AuthorityKeyIdentifierExtension.create(keys.publicKey)
  const crlExtensions = crlUrls.length > 0 ? [new CRLDistributionPointsExtension(crlUrls)] : []
  const authority: Authority = {
    certificate: certificate.toString('base64'),
    keyIdentifier: Buffer.from(keyIdentifier.keyId ?? '', 'hex').toString('base64url'),
    issue: async (publicKey, subject, extensions = []) => {
      const issued = await X509CertificateGenerator.create({
        ...validity,
        subject,
        issuer: certificate.subject,
        publicKey,
        signingKey: keys.privateKey,
        signingAlgorithm: SIGNING_ALGORITHM,
        extensions: [
          ...(extensions.some(({ type }) => type === KEY_USAGE)
            ? []
            : [new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true)]),
          keyIdentifier,
          ...crlExtensions,
          ...extensions,
        ],
      })
      return issued.toString('base64')
    },
    createAuthority: (childName, options) => createAuthorityBelow(authority, childName, options),
    async revocationList({ revoked = [], thisUpdate = new Date(Date.now() - HOUR_MS), nextUpdate } = {}) {
      const crl = await X509CrlGenerator.create({
        issuer: certificate.subject,
        thisUpdate,
        nextUpdate: nextUpdate === null ? undefined : (nextUpdate ?? new Date(Date.now() + 24 * HOUR_MS)),
        signingAlgorithm: SIGNING_ALGORITHM,
        signingKey: keys.privateKey,
        entries: revoked.map((issued) => ({
          serialNumber: new X509Certificate(issued).serialNumber,
          revocationDate: thisUpdate,
          reason: X509CrlReason.keyCompromise,
        })),
      })
      return new Uint8Array(crl.rawData)
    },
  }
  return authority
}
