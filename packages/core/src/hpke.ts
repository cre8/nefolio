import type { Jwk } from '@owf/jose'

/**
 * Encrypts one message with HPKE (RFC 9180) in the base mode, with DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM.
 * That is the only suite for the protocol `org-iso-mdoc`, and Web Crypto has all that it is made of.
 */

const VERSION = text('HPKE-v1')
const KEM_SUITE = concat(text('KEM'), [0, 0x10])
const SUITE = concat(text('HPKE'), [0, 0x10], [0, 1], [0, 1])
const BASE_MODE = [0]
const NOTHING = new Uint8Array()
const P256 = { name: 'ECDH', namedCurve: 'P-256' }

export async function sealHpke(options: {
  recipientJwk: Jwk
  info: Uint8Array
  plaintext: Uint8Array
}): Promise<{ enc: Uint8Array; ciphertext: Uint8Array }> {
  const { kty, crv, x, y } = options.recipientJwk
  // Fails for a point that is not on the curve
  const recipient = await crypto.subtle.importKey('jwk', { kty, crv, x, y } as JsonWebKey, P256, true, [])
  const ephemeral = await crypto.subtle.generateKey(P256, true, ['deriveBits'])
  const raw = async (key: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', key))
  const enc = await raw(ephemeral.publicKey)

  // Section 4.1
  const dh = await crypto.subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256)
  const sharedSecret = await expand(
    KEM_SUITE,
    await extract(KEM_SUITE, NOTHING, 'eae_prk', new Uint8Array(dh)),
    'shared_secret',
    concat(enc, await raw(recipient)),
    32
  )
  // Section 5.1
  const context = concat(
    BASE_MODE,
    await extract(SUITE, NOTHING, 'psk_id_hash', NOTHING),
    await extract(SUITE, NOTHING, 'info_hash', options.info)
  )
  const secret = await extract(SUITE, sharedSecret, 'secret', NOTHING)
  const key = await crypto.subtle.importKey('raw', await expand(SUITE, secret, 'key', context, 16), 'AES-GCM', false, [
    'encrypt',
  ])
  // The key is only used once, so the nonce is that of the first message
  const iv = await expand(SUITE, secret, 'base_nonce', context, 12)
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new Uint8Array(options.plaintext))
  return { enc, ciphertext: new Uint8Array(ciphertext) }
}

/** `LabeledExtract` of Section 4. */
const extract = (suite: Uint8Array, salt: Uint8Array, label: string, input: Uint8Array) =>
  // An empty salt is the same as one of zeros, and Web Crypto refuses an empty key
  hmac(salt.length > 0 ? salt : new Uint8Array(32), concat(VERSION, suite, text(label), input))

/** `LabeledExpand` of Section 4, for up to the 32 bytes that one round of HKDF gives. */
const expand = async (suite: Uint8Array, secret: Uint8Array, label: string, info: Uint8Array, length: number) =>
  (await hmac(secret, concat([0, length], VERSION, suite, text(label), info, [1]))).slice(0, length)

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, new Uint8Array(data)))
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  return Uint8Array.from(parts.flatMap((part) => [...part]))
}
