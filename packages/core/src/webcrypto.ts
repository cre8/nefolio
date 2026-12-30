import { base64url } from '@owf/identity-common'
import type { Jwk } from '@owf/jose'
import { CompactEncrypt, compactDecrypt, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose'
import { sealHpke } from './hpke.ts'
import type { WalletCrypto } from './types.ts'

const ES256 = { name: 'ECDSA', hash: 'SHA-256' }

const SIGNATURE_ALGORITHMS: Record<string, AlgorithmIdentifier | EcdsaParams | RsaPssParams> = {
  ES256,
  ES384: { name: 'ECDSA', hash: 'SHA-384' },
  ES512: { name: 'ECDSA', hash: 'SHA-512' },
  EdDSA: { name: 'Ed25519' },
  Ed25519: { name: 'Ed25519' },
  RS256: { name: 'RSASSA-PKCS1-v1_5' },
  RS384: { name: 'RSASSA-PKCS1-v1_5' },
  RS512: { name: 'RSASSA-PKCS1-v1_5' },
  PS256: { name: 'RSA-PSS', saltLength: 32 },
  PS384: { name: 'RSA-PSS', saltLength: 48 },
  PS512: { name: 'RSA-PSS', saltLength: 64 },
}

/** {@link WalletCrypto} on Web Crypto, for Node.js and browsers. React Native needs its own implementation. */
export const webCrypto: WalletCrypto = {
  async hash(data, alg) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
    return new Uint8Array(await crypto.subtle.digest(alg.toUpperCase(), bytes))
  },

  generateRandom: (length) => crypto.getRandomValues(new Uint8Array(length)),

  async encryptJwe(encryptor, payload) {
    const { publicJwk, alg, enc } = encryptor
    const key = await importJWK(publicJwk as JWK, alg)
    const encrypt = new CompactEncrypt(new TextEncoder().encode(payload)).setProtectedHeader({
      alg,
      enc,
      kid: publicJwk.kid,
    })
    encrypt.setKeyManagementParameters({
      apu: encryptor.apu ? base64url.decode(encryptor.apu) : undefined,
      apv: encryptor.apv ? base64url.decode(encryptor.apv) : undefined,
    })
    return { jwe: await encrypt.encrypt(key), encryptionJwk: publicJwk }
  },

  sealHpke,

  async createDecryptionKey() {
    const { publicKey, privateKey } = await generateKeyPair('ECDH-ES')
    return {
      publicJwk: (await exportJWK(publicKey)) as Jwk,
      async decrypt(jwe) {
        const { plaintext } = await compactDecrypt(jwe, privateKey, { keyManagementAlgorithms: ['ECDH-ES'] })
        return new TextDecoder().decode(plaintext)
      },
    }
  },

  async verify({ alg, publicJwk, data, signature }) {
    const algorithm = SIGNATURE_ALGORITHMS[alg]
    if (!algorithm) return false
    const key = await importJWK(publicJwk as JWK, alg)
    if (key instanceof Uint8Array) return false
    return crypto.subtle.verify(algorithm, key, new Uint8Array(signature), new Uint8Array(data))
  },
}

export async function generateEs256KeyPair(): Promise<{ publicJwk: Jwk; privateJwk: Jwk }> {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', publicKey)
  const { d } = await crypto.subtle.exportKey('jwk', privateKey)
  const publicJwk = { kty, crv, x, y } as Jwk
  return { publicJwk, privateJwk: { ...publicJwk, d } as Jwk }
}

export async function signEs256(privateJwk: Jwk, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'jwk',
    privateJwk as JsonWebKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  )
  return new Uint8Array(await crypto.subtle.sign(ES256, key, new Uint8Array(data)))
}
