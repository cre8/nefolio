import type { CallbackContext } from '@openid4vc/oauth2'
import type { IssuerMetadataResult } from '@openid4vc/openid4vci'
import type { WalletFetch } from './callbacks.ts'
import { WalletError } from './error.ts'
import type { WalletCrypto } from './types.ts'

/** The wallet only has keys for this one. */
const ALGORITHM = 'ECDH-ES'
/** In order of preference. */
const CONTENT_ENCRYPTION = ['A256GCM', 'A128GCM', 'A256CBC-HS512', 'A128CBC-HS256']

/**
 * Asks for an encrypted response when the issuer supports that. The library then encrypts the request as well, so that
 * nobody in between can replace the key. The key is only used for one request.
 */
export async function responseEncryption({ credentialIssuer }: IssuerMetadataResult, crypto: WalletCrypto) {
  const supported = credentialIssuer.credential_response_encryption
  if (!supported) return undefined
  const enc = CONTENT_ENCRYPTION.find((value) => supported.enc_values_supported.includes(value))
  if (!enc || !supported.alg_values_supported.includes(ALGORITHM)) {
    if (!supported.encryption_required) return undefined
    throw new WalletError('unsupported', 'The issuer requires an encryption that this wallet does not support')
  }
  // Not allowed without an encrypted request. When the issuer requires it nonetheless, the library reports that
  if (!credentialIssuer.credential_request_encryption && !supported.encryption_required) return undefined

  const { publicJwk, decrypt } = await crypto.createDecryptionKey()
  const jwk = { ...publicJwk, alg: ALGORITHM, use: 'enc' }
  const decryptJwe: CallbackContext['decryptJwe'] = async (jwe) => {
    try {
      return { decrypted: true, decryptionJwk: jwk, payload: await decrypt(jwe) }
    } catch {
      return { decrypted: false }
    }
  }
  return { parameters: { jwk, enc }, decryptJwe }
}

/** Puts a `credential_identifier` in the credential request, as `Openid4vciClient` can't create a request with one. */
export function withIdentifier(
  callbacks: Pick<CallbackContext, 'fetch' | 'encryptJwe'>,
  credentialIdentifier: string
): Pick<CallbackContext, 'fetch' | 'encryptJwe'> {
  const fetch = callbacks.fetch as WalletFetch
  const replace = (body: string) => {
    const { credential_configuration_id: _, ...request } = JSON.parse(body)
    return JSON.stringify({ ...request, credential_identifier: credentialIdentifier })
  }
  return {
    encryptJwe: (encryptor, payload) => callbacks.encryptJwe(encryptor, replace(payload)),
    fetch: (url, init, ...rest) => {
      const body = String(init?.body)
      // An encrypted one has it already
      return fetch(url, body.startsWith('{') ? { ...init, body: replace(body) } : init, ...rest)
    },
  }
}
