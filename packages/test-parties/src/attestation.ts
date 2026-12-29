// @peculiar/x509 needs it
import 'reflect-metadata'
import { X509Certificate } from '@peculiar/x509'
import { decodeProtectedHeader, importX509, type JWTPayload, jwtVerify } from 'jose'

/** Verifies an attestation of a wallet provider, with the certificate in it and up to one of the trusted roots. */
export async function decodeAttestation(jwt: string, typ: string, trustedRoots: string[]): Promise<JWTPayload> {
  const { x5c } = decodeProtectedHeader(jwt)
  if (x5c?.length !== 1 || !x5c[0]) throw new Error('Expected only the certificate that signed the attestation')
  const certificate = new X509Certificate(x5c[0])
  if (await certificate.isSelfSigned()) throw new Error('The certificate is self-signed')

  const verified = await Promise.all(
    trustedRoots.map(async (pem) => {
      const root = new X509Certificate(pem)
      return certificate.issuer === root.subject && certificate.verify({ publicKey: root })
    })
  )
  if (!verified.includes(true)) throw new Error('The wallet provider is not trusted')

  const { payload } = await jwtVerify(jwt, await importX509(certificate.toString('pem'), 'ES256'), {
    typ,
    requiredClaims: ['exp'],
  })
  return payload
}
