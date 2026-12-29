// @peculiar/x509 needs it
import 'reflect-metadata'
import {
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

  return {
    certificate: certificate.toString('base64'),
    issue: async (publicKey, subject, extensions = []) => {
      const issued = await X509CertificateGenerator.create({
        ...validity,
        subject,
        issuer: certificate.subject,
        publicKey,
        signingKey: keys.privateKey,
        signingAlgorithm: SIGNING_ALGORITHM,
        extensions: [new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true), ...extensions],
      })
      return issued.toString('base64')
    },
  }
}
