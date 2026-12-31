import { fromBase64, toBase64Url } from './base64.ts'

/** The keys of a browser, for what only it can read. Both are base64url. */
export interface PushKeys {
  /** An uncompressed point on P-256. */
  p256dh: string
  auth: string
}

/** Every message has this length, so that nobody on the way can tell them apart by it. */
const PADDED_LENGTH = 128
const JWT_LIFETIME_SECONDS = 12 * 60 * 60

const text = (value: string) => new TextEncoder().encode(value)
export const fromBase64Url = (value: string) => fromBase64(value.replaceAll('-', '+').replaceAll('_', '/'))

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    all.set(part, offset)
    offset += part.length
  }
  return all
}

const ECDH = { name: 'ECDH', namedCurve: 'P-256' }
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' }

/** Throws unless it is a point on the curve. */
const importReceiver = (p256dh: string) => crypto.subtle.importKey('raw', fromBase64Url(p256dh), ECDH, false, [])

/** Whether a client sent keys that a message can be encrypted for. */
export async function arePushKeys({ p256dh, auth }: PushKeys): Promise<boolean> {
  try {
    await importReceiver(p256dh)
    return fromBase64Url(p256dh).length === 65 && fromBase64Url(auth).length === 16
  } catch {
    return false
  }
}

async function hkdf(
  secret: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number
) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8))
}

/** Encrypts a message for a browser (RFC 8291), as one record of `aes128gcm` (RFC 8188). */
export async function encryptPushMessage(
  message: Uint8Array,
  keys: PushKeys,
  /** Only for the example of the RFC. */
  fixed: { salt?: Uint8Array<ArrayBuffer>; sender?: CryptoKeyPair; paddedLength?: number } = {}
): Promise<Uint8Array<ArrayBuffer>> {
  const { salt = crypto.getRandomValues(new Uint8Array(16)), paddedLength = PADDED_LENGTH } = fixed
  // A new key for each message
  const sender = fixed.sender ?? ((await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as CryptoKeyPair)
  const publicKey = new Uint8Array((await crypto.subtle.exportKey('raw', sender.publicKey)) as ArrayBuffer)
  const receiver = await importReceiver(keys.p256dh)
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: receiver }, sender.privateKey, 256)

  const keyInfo = concat(text('WebPush: info\0'), fromBase64Url(keys.p256dh), publicKey)
  const secret = await hkdf(new Uint8Array(shared), fromBase64Url(keys.auth), keyInfo, 32)
  const contentKey = await hkdf(secret, salt, text('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(secret, salt, text('Content-Encoding: nonce\0'), 12)

  // 2 says that this is the last record, and what comes after it is padding
  const padded = concat(message, new Uint8Array([2]), new Uint8Array(Math.max(0, paddedLength - message.length)))
  const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt'])
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, padded))

  const recordSize = new Uint8Array(4)
  new DataView(recordSize.buffer).setUint32(0, 4096)
  return concat(salt, recordSize, new Uint8Array([publicKey.length]), publicKey, encrypted)
}

/** Shows push services who sends, with the key of the operator (VAPID, RFC 8292). */
export interface PushIdentity {
  /** What a browser binds its subscription to, so that nobody else can send to it. */
  publicKey: string
  authorize: (endpoint: string) => Promise<string>
}

/** `privateKey` is PKCS #8 in base64, as OpenSSL makes it. `subject` is where the push service finds the operator. */
export async function createPushIdentity(privateKey: string, subject: string): Promise<PushIdentity> {
  let imported: CryptoKey
  try {
    imported = await crypto.subtle.importKey('pkcs8', fromBase64(privateKey), ECDSA, true, ['sign'])
  } catch (cause) {
    throw new Error('VAPID_PRIVATE_KEY is not a key on P-256 in PKCS #8, see .env.example', { cause })
  }
  const { x = '', y = '' } = await crypto.subtle.exportKey('jwk', imported)
  const publicKey = toBase64Url(concat(new Uint8Array([4]), fromBase64Url(x), fromBase64Url(y)))
  const encode = (value: object) => toBase64Url(text(JSON.stringify(value)))

  return {
    publicKey,
    async authorize(endpoint) {
      const exp = Math.floor(Date.now() / 1000) + JWT_LIFETIME_SECONDS
      const input = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud: new URL(endpoint).origin, exp, sub: subject })}`
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, imported, text(input))
      return `vapid t=${input}.${toBase64Url(new Uint8Array(signature))}, k=${publicKey}`
    },
  }
}
