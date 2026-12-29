// @peculiar/x509 needs it
import 'reflect-metadata'
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  type Extension,
  KeyUsageFlags,
  KeyUsagesExtension,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from '@peculiar/x509'
import { type CryptoKey, generateKeyPair } from 'jose'

const HOUR_MS = 60 * 60 * 1000
const SIGNING_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' }

export const dnsName = (value: string) => new SubjectAlternativeNameExtension([{ type: 'dns', value }])

/** A certificate authority. Certificates are base64 encoded DER, as in an `x5c` header. */
export interface Authority {
  certificate: string
  /** Its key identifier (base64url), as a DCQL query names trusted authorities with `aki`. */
  keyIdentifier: string
  issue(publicKey: CryptoKey, subject: string, extensions?: Extension[]): Promise<string>
}

export async function createAuthority(name: string): Promise<Authority> {
  const keys = await generateKeyPair('ES256', { extractable: true })
  const validity = {
    notBefore: new Date(Date.now() - HOUR_MS),
    notAfter: new Date(Date.now() + 365 * 24 * HOUR_MS),
  }
  const certificate = await X509CertificateGenerator.createSelfSigned({
    ...validity,
    name,
    keys,
    signingAlgorithm: SIGNING_ALGORITHM,
    extensions: [
      new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
    ],
  })

  const keyIdentifier = await AuthorityKeyIdentifierExtension.create(keys.publicKey)
  return {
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
        extensions: [new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true), keyIdentifier, ...extensions],
      })
      return issued.toString('base64')
    },
  }
}
