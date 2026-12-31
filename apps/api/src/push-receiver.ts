import { toBase64Url } from './base64.ts'
import { fromBase64Url } from './web-push.ts'

/**
 * A browser that gets push messages, for tests. It has its own code to decrypt them, as RFC 8291 describes it in steps, so
 * that a mistake in `web-push.ts` shows.
 */
export async function createPushReceiver(endpoint: string) {
  const curve = { name: 'ECDH', namedCurve: 'P-256' }
  const pair = (await crypto.subtle.generateKey(curve, true, ['deriveBits'])) as CryptoKeyPair
  const publicKey = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)
  const auth = crypto.getRandomValues(new Uint8Array(16))
  const subscription = { endpoint, keys: { p256dh: toBase64Url(publicKey), auth: toBase64Url(auth) } }

  const hmac = async (secret: Uint8Array<ArrayBuffer>, ...parts: Uint8Array[]) => {
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, new Uint8Array(parts.flatMap((part) => [...part]))))
  }
  const text = (value: string) => new TextEncoder().encode(value)
  const one = new Uint8Array([1])

  return {
    subscription,
    async decrypt(body: Uint8Array<ArrayBuffer>): Promise<string> {
      const salt = body.slice(0, 16)
      const sender = body.slice(21, 86)
      const senderKey = await crypto.subtle.importKey('raw', sender, curve, false, [])
      const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: senderKey }, pair.privateKey, 256)
      const mixed = await hmac(auth, new Uint8Array(shared))
      const secret = await hmac(mixed, text('WebPush: info\0'), publicKey, sender, one)
      const extracted = await hmac(salt, secret)
      const contentKey = (await hmac(extracted, text('Content-Encoding: aes128gcm\0'), one)).slice(0, 16)
      const iv = (await hmac(extracted, text('Content-Encoding: nonce\0'), one)).slice(0, 12)
      const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['decrypt'])
      const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, body.slice(86)))
      return new TextDecoder().decode(padded.slice(0, padded.lastIndexOf(2)))
    },
  }
}

/** Checks what a push service checks (RFC 8292), and returns the claims. */
export async function verifyPushAuthorization(header: string, publicKey: string) {
  const [, input = '', signature = '', key] = /^vapid t=([\w-]+\.[\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header) ?? []
  if (key !== publicKey) throw new Error('Not the key of the subscription')
  const ecdsa = { name: 'ECDSA', namedCurve: 'P-256' }
  const imported = await crypto.subtle.importKey('raw', fromBase64Url(key), ecdsa, false, ['verify'])
  const data = new TextEncoder().encode(input)
  const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, imported, fromBase64Url(signature), data)
  if (!valid) throw new Error('The signature is wrong')
  const [head = '', claims = ''] = input.split('.')
  const decode = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part)))
  return { header: decode(head), claims: decode(claims) }
}
