import type { Openid4vpClient } from '@openid4vc/openid4vp'
import { randomId, type WalletFetch } from './callbacks.ts'
import { limitedFetch } from './limited-fetch.ts'
import { JOSE_ALGORITHMS } from './mdoc.ts'
import type { WalletCrypto } from './types.ts'

type ResolveOptions = Parameters<Openid4vpClient['resolveOpenid4vpAuthorizationRequest']>[0]

/** How the wallet encrypts its responses. */
export const RESPONSE_ENCRYPTION = { alg: ['ECDH-ES'], enc: ['A256GCM', 'A128GCM', 'A128CBC-HS256'] }

/** Without EdDSA, as `@owf/x509` doesn't read such a key from a certificate. */
const SIGNATURE_ALGORITHMS = ['ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512', 'RS256', 'RS384', 'RS512']
const COSE_ALGORITHMS = Object.entries(JOSE_ALGORITHMS).flatMap(([cose, jose]) =>
  SIGNATURE_ALGORITHMS.includes(jose) ? [Number(cose)] : []
)
/** What the keys of the wallet sign with, in JOSE and COSE. */
const KEY_ALGORITHM = { jose: 'ES256', cose: -7 }

/**
 * What the wallet can do (OpenID4VP 1.0 Section 10). It is the same for all users, so that it doesn't tell a verifier more
 * than which wallet it is. Only what works is in it, as a verifier can choose anything from it.
 */
export function walletMetadata(clientId: string) {
  return {
    vp_formats_supported: {
      'dc+sd-jwt': { 'sd-jwt_alg_values': SIGNATURE_ALGORITHMS, 'kb-jwt_alg_values': [KEY_ALGORITHM.jose] },
      mso_mdoc: {
        issuerauth_alg_values: COSE_ALGORITHMS,
        deviceauth_alg_values: [KEY_ALGORITHM.cose],
      },
    },
    client_id_prefixes_supported: ['x509_san_dns', 'x509_hash', 'redirect_uri'],
    response_types_supported: ['vp_token'],
    response_modes_supported: ['direct_post', 'direct_post.jwt'],
    authorization_encryption_alg_values_supported: RESPONSE_ENCRYPTION.alg,
    authorization_encryption_enc_values_supported: RESPONSE_ENCRYPTION.enc,
    // Not allowed for a prefix without signed requests (Section 5.10)
    ...(clientId.startsWith('redirect_uri:')
      ? {}
      : { request_object_signing_alg_values_supported: SIGNATURE_ALGORITHMS }),
  }
}

/**
 * Asks for the request object with `request_uri_method=post` (OpenID4VP 1.0 Section 5.10): the verifier learns what the
 * wallet can do, and has to sign a nonce of the wallet, so that nobody can replay an old request. `Openid4vpClient` 0.12
 * sends neither correctly. So the request object is loaded here and passed on as if it had come by value. The library
 * still verifies all of it, and with `expectedNonce` also the nonce. Any other request is returned as it is.
 */
export async function postForRequestObject(
  payload: ResolveOptions['authorizationRequestPayload'],
  { fetch, crypto }: { fetch: WalletFetch; crypto: WalletCrypto }
): Promise<Pick<ResolveOptions, 'authorizationRequestPayload' | 'wallet'>> {
  const { request_uri: uri, request_uri_method: method, ...params } = payload as Record<string, unknown>
  if (method !== 'post' || typeof uri !== 'string' || params.request !== undefined) {
    return { authorizationRequestPayload: payload }
  }
  const nonce = await randomId(crypto)
  const response = await limitedFetch(fetch, uri, {
    method: 'POST',
    headers: {
      Accept: 'application/oauth-authz-req+jwt',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      wallet_metadata: JSON.stringify(walletMetadata(String(params.client_id))),
      wallet_nonce: nonce,
    }),
  })
  if (!response.ok) throw new Error(`The verifier answered with status ${response.status} instead of the request`)
  const request = (await response.text()).trim()
  return {
    authorizationRequestPayload: { ...params, request } as ResolveOptions['authorizationRequestPayload'],
    wallet: { expectedNonce: nonce },
  }
}
