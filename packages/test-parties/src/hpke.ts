import { createDecipheriv, createHmac, createPublicKey, diffieHellman, type KeyObject } from 'node:crypto'

/**
 * The recipient of HPKE (RFC 9180): base mode, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM. The wallet encrypts
 * with Web Crypto, and this uses `node:crypto`.
 */
export function openHpke(options: {
  privateKey: KeyObject
  enc: Uint8Array
  ciphertext: Uint8Array
  info: Uint8Array
  aad?: Uint8Array
}): Uint8Array {
  const { privateKey, enc, ciphertext, info, aad } = options
  const kem = Buffer.from('4b454d0010', 'hex') // "KEM", 0x0010
  const hpke = Buffer.from('48504b45001000010001', 'hex') // "HPKE", 0x0010, 0x0001, 0x0001
  const none = Buffer.alloc(0)

  const dh = diffieHellman({ privateKey, publicKey: publicKeyOf(enc) })
  const sharedSecret = expand(kem, extract(kem, none, 'eae_prk', dh), 'shared_secret', [enc, pointOf(privateKey)], 32)
  const context = [Buffer.of(0), extract(hpke, none, 'psk_id_hash', none), extract(hpke, none, 'info_hash', info)]
  const secret = extract(hpke, sharedSecret, 'secret', none)

  const decipher = createDecipheriv(
    'aes-128-gcm',
    expand(hpke, secret, 'key', context, 16),
    expand(hpke, secret, 'base_nonce', context, 12)
  )
  if (aad) decipher.setAAD(aad)
  decipher.setAuthTag(ciphertext.slice(-16))
  return new Uint8Array(Buffer.concat([decipher.update(ciphertext.slice(0, -16)), decipher.final()]))
}

const hmac = (key: Uint8Array, parts: (Uint8Array | string)[]) =>
  parts.reduce((mac: ReturnType<typeof createHmac>, part) => mac.update(part), createHmac('sha256', key)).digest()

const extract = (suite: Uint8Array, salt: Uint8Array, label: string, input: Uint8Array) =>
  hmac(salt, ['HPKE-v1', suite, label, input])

const expand = (suite: Uint8Array, secret: Uint8Array, label: string, info: Uint8Array[], length: number) =>
  hmac(secret, [Buffer.of(0, length), 'HPKE-v1', suite, label, ...info, Buffer.of(1)]).subarray(0, length)

/** The key of an uncompressed point. */
function publicKeyOf(point: Uint8Array): KeyObject {
  if (point.length !== 65 || point[0] !== 4) throw new Error('The encapsulated key is not an uncompressed point')
  const coordinate = (start: number) => Buffer.from(point.slice(start, start + 32)).toString('base64url')
  return createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: coordinate(1), y: coordinate(33) } })
}

function pointOf(privateKey: KeyObject): Uint8Array {
  const { x = '', y = '' } = privateKey.export({ format: 'jwk' })
  return Buffer.concat([Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')])
}
