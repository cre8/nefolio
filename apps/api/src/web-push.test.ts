import { generateKeyPairSync } from 'node:crypto'
import { expect, test } from 'vitest'
import { toBase64Url } from './base64.ts'
import { createPushReceiver, verifyPushAuthorization } from './push-receiver.ts'
import { arePushKeys, createPushIdentity, encryptPushMessage, fromBase64Url } from './web-push.ts'

/** The example of RFC 8291, section 5 and appendix A. */
const EXAMPLE = {
  message: 'When I grow up, I want to be a watermelon',
  senderPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  senderPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
}
const text = (value: string) => new TextEncoder().encode(value)

const createKey = (namedCurve = 'P-256') =>
  generateKeyPairSync('ec', { namedCurve }).privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')

test('encrypts the example of RFC 8291', async () => {
  const curve = { name: 'ECDH', namedCurve: 'P-256' }
  const point = fromBase64Url(EXAMPLE.senderPublic)
  const jwk = { kty: 'EC', crv: 'P-256', x: toBase64Url(point.slice(1, 33)), y: toBase64Url(point.slice(33)) }
  const sender = {
    publicKey: await crypto.subtle.importKey('raw', point, curve, true, []),
    privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: EXAMPLE.senderPrivate }, curve, false, [
      'deriveBits',
    ]),
  }
  const { p256dh, auth, salt, message } = EXAMPLE
  const fixed = { sender, salt: fromBase64Url(salt), paddedLength: 0 }
  expect(toBase64Url(await encryptPushMessage(text(message), { p256dh, auth }, fixed))).toBe(EXAMPLE.body)
})

test('encrypts each message with another key, and hides its length', async () => {
  const { subscription, decrypt } = await createPushReceiver('https://push.example/1')
  const bodies = [
    await encryptPushMessage(text('short'), subscription.keys),
    await encryptPushMessage(text('a longer message'), subscription.keys),
    await encryptPushMessage(text('short'), subscription.keys),
  ]
  expect(await Promise.all(bodies.map(decrypt))).toEqual(['short', 'a longer message', 'short'])
  expect(new Set(bodies.map(({ length }) => length)).size).toBe(1)
  expect(new Set(bodies.map((body) => toBase64Url(body.slice(0, 86)))).size).toBe(3)
  const other = await createPushReceiver('https://push.example/2')
  await expect(other.decrypt(bodies[0] as never)).rejects.toThrow()
})

test('refuses keys that are none', async () => {
  const { p256dh, auth } = EXAMPLE
  expect(await arePushKeys({ p256dh, auth })).toBe(true)
  expect(await arePushKeys({ p256dh, auth: 'AAAA' })).toBe(false)
  expect(await arePushKeys({ p256dh: '%', auth })).toBe(false)
  // Not on the curve
  expect(await arePushKeys({ p256dh: `${p256dh.slice(0, -4)}AAAA`, auth })).toBe(false)
})

test('shows the push service who sends', async () => {
  const identity = await createPushIdentity(createKey(), 'https://wallet.example')
  const header = await identity.authorize('https://push.example:8443/some/path?token=1')
  const { header: head, claims } = await verifyPushAuthorization(header, identity.publicKey)
  expect(head).toEqual({ typ: 'JWT', alg: 'ES256' })
  expect(claims).toMatchObject({ aud: 'https://push.example:8443', sub: 'https://wallet.example' })
  const lifetime = claims.exp - Date.now() / 1000
  expect(lifetime).toBeGreaterThan(60 * 60)
  // More is refused
  expect(lifetime).toBeLessThan(24 * 60 * 60)
})

test.each(['no key', '', createKey('P-384')])('refuses another key of the operator', async (key) => {
  await expect(createPushIdentity(key, 'https://wallet.example')).rejects.toThrow('VAPID_PRIVATE_KEY is not a key')
})
