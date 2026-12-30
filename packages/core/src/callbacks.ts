import { type CallbackContext, clientAuthenticationNone } from '@openid4vc/oauth2'
import { base64url } from '@owf/identity-common'
import type { Jwk, JwsSigner, VerifyJwsCallback } from '@owf/jose'
import { parseCertificate } from '@owf/x509'
import type { KeyRef, Signer, WalletCrypto } from './types.ts'

export type WalletFetch = NonNullable<CallbackContext['fetch']>

export const randomId = async (crypto: WalletCrypto) => base64url.encode(await crypto.generateRandom(16))

/** The signer for a key of the key store. `kid` tells the signing callback which one, and is not put in the header. */
export const signerFor = ({ keyId, publicJwk }: KeyRef) =>
  ({ method: 'jwk', alg: 'ES256', publicJwk, kid: keyId }) satisfies JwsSigner

/** The key of the leaf certificate, when the certificate is valid at that time, by default now. The chain is for the TrustPolicy. */
export function leafJwk(x5c: string[], now = new Date()): Jwk | undefined {
  const leaf = x5c[0] ? parseCertificate(x5c[0]) : undefined
  if (!leaf?.publicKey.jwk || leaf.notBefore > now || leaf.notAfter < now) return undefined
  return leaf.publicKey.jwk as Jwk
}

/**
 * Establishes that the key in the token signed it. Whether that key belongs to a trusted party is for the TrustPolicy.
 */
export function createVerifyJws(crypto: WalletCrypto, now?: Date): VerifyJwsCallback {
  return async (signer, { signingInputBytes, signature }) => {
    const publicJwk =
      signer.method === 'jwk' ? signer.publicJwk : signer.method === 'x5c' ? leafJwk(signer.x5c, now) : undefined
    if (!publicJwk) return { verified: false }

    const verified = await crypto.verify({
      alg: signer.alg,
      publicJwk,
      data: signingInputBytes,
      signature: base64url.decode(signature),
    })
    return verified ? { verified, signerJwk: publicJwk } : { verified: false }
  }
}

export function createCallbacks(options: {
  signer: Signer
  crypto: WalletCrypto
  fetch: WalletFetch
  clientId: string
}): CallbackContext {
  const { crypto, fetch } = options

  return {
    fetch,
    hash: crypto.hash,
    generateRandom: crypto.generateRandom,
    encryptJwe: crypto.encryptJwe,
    decryptJwe: () => ({ decrypted: false }),
    clientAuthentication: clientAuthenticationNone({ clientId: options.clientId }),
    verifyJws: createVerifyJws(crypto),
    signJws: async (signer, { signingInputBytes }) => {
      if (signer.method !== 'jwk' || !signer.kid) throw new Error('The wallet only signs with keys of its key store')
      const signature = await options.signer.signForIssuance(signer.kid, signingInputBytes)
      return { signature: base64url.encode(signature), signerJwk: signer.publicJwk }
    },
    getX509CertificateMetadata: (certificate) => {
      const { dnsNames, uris } = parseCertificate(certificate).subjectAlternativeNames
      return { sanDnsNames: dnsNames, sanUriNames: uris }
    },
  }
}
