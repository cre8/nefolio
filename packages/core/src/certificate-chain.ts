import { base64 } from '@owf/identity-common'
import type { Jwk } from '@owf/jose'
import { type Certificate, parseCertificate, type SignatureVerifier, verifyCertificateSignature } from '@owf/x509'
import type { WalletCrypto } from './types.ts'

/** Name constraints are left out on purpose: they are not checked, so a certificate that relies on them is rejected. */
const UNDERSTOOD_CRITICAL_EXTENSIONS = new Set([
  '2.5.29.15', // key usage
  '2.5.29.17', // subject alternative name
  '2.5.29.19', // basic constraints
  '2.5.29.32', // certificate policies
  '2.5.29.37', // extended key usage
])

const isValid = ({ notBefore, notAfter, extensions }: Certificate, now: Date) =>
  notBefore <= now &&
  now <= notAfter &&
  extensions.every(({ critical, oid }) => !critical || UNDERSTOOD_CRITICAL_EXTENSIONS.has(oid))

/** `intermediates` is the number of CA certificates between this one and the leaf. */
const canIssue = ({ basicConstraints, keyUsage }: Certificate, intermediates: number) =>
  basicConstraints?.cA === true &&
  (basicConstraints.pathLenConstraint ?? Number.POSITIVE_INFINITY) >= intermediates &&
  (!keyUsage || keyUsage.includes('keyCertSign'))

export const createSignatureVerifier =
  (crypto: WalletCrypto): SignatureVerifier =>
  ({ signatureAlgorithmName, publicKey, data, signatureP1363, signature }) =>
    signatureAlgorithmName && publicKey.jwk
      ? crypto.verify({
          alg: signatureAlgorithmName,
          publicJwk: publicKey.jwk as Jwk,
          data,
          signature: signatureP1363 ?? signature,
        })
      : false

/** A certificate between a party and a trust anchor, and who issued it. */
export interface ChainLink {
  certificate: Certificate
  /** Not set when the anchor is the certificate of the party itself, as nothing says who issued that. */
  issuer?: Certificate
}

/**
 * The anchor that a certificate chain leads to. That is an authority that issued one of its certificates, or, as trust
 * lists can also name the certificate of a party itself, the leaf. Whether a certificate was revoked is not checked, but
 * `path` has what is needed for it: the certificates below the anchor, with the leaf first.
 */
export async function findTrustPath<Anchor extends { certificate: string }>(options: {
  /** Base64 encoded DER, with the leaf first. */
  x5c: string[]
  anchors: Anchor[]
  crypto: WalletCrypto
  now?: Date
}): Promise<{ anchor: Anchor; path: ChainLink[] } | undefined> {
  const { x5c, crypto, now = new Date() } = options
  const chain = x5c.map((certificate) => parseCertificate(certificate))
  const anchors = options.anchors.flatMap((anchor) => {
    try {
      const certificate = parseCertificate(anchor.certificate)
      return isValid(certificate, now) ? [{ anchor, certificate, der: base64.encode(certificate.der) }] : []
    } catch {
      // One certificate that can't be read should not make the rest of the list useless
      return []
    }
  })
  const verifier = createSignatureVerifier(crypto)
  /** The first certificates of the chain. Each was issued by the next one. */
  const pathTo = (length: number): ChainLink[] =>
    chain.slice(0, length).map((certificate, index) => ({ certificate, issuer: chain[index + 1] }))

  for (const [index, certificate] of chain.entries()) {
    if (!isValid(certificate, now)) return undefined
    const previous = chain[index - 1]
    if (
      previous &&
      !(canIssue(certificate, index - 1) && (await verifyCertificateSignature(previous, certificate, verifier)))
    ) {
      return undefined
    }

    const der = base64.encode(certificate.der)
    const listed = anchors.find((candidate) => candidate.der === der)
    if (listed) return { anchor: listed.anchor, path: index === 0 ? [{ certificate }] : pathTo(index) }
    for (const { anchor, certificate: authority } of anchors) {
      if (canIssue(authority, index) && (await verifyCertificateSignature(certificate, authority, verifier))) {
        // The chain can go on with another certificate of the same authority, but this is the one that is trusted
        return { anchor, path: [...pathTo(index), { certificate, issuer: authority }] }
      }
    }
  }
  return undefined
}
