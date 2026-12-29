// @peculiar/x509 needs it
import 'reflect-metadata'
import { type Extension, SubjectAlternativeNameExtension, X509CertificateGenerator } from '@peculiar/x509'
import type { CryptoKey } from 'jose'

export const dnsName = (value: string) => new SubjectAlternativeNameExtension([{ type: 'dns', value }])

/** Base64 encoded DER, as in an `x5c` header. */
export async function selfSignedCertificate(
  keys: { publicKey: CryptoKey; privateKey: CryptoKey },
  name: string,
  extensions: Extension[] = []
): Promise<string> {
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name,
    notBefore: new Date(Date.now() - 60 * 60 * 1000),
    notAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    keys,
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    extensions,
  })
  return certificate.toString('base64')
}
