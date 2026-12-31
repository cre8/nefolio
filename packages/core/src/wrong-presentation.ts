import { base64url, bytesToString, stringToBytes } from '@owf/identity-common'
import { DeviceResponse, IssuerSignedItem } from '@owf/mdoc'
import type { ClaimQuery } from './disclosure.ts'
import type { CredentialFormats, PresentationBinding } from './format.ts'
import type { PresentationMistake } from './mistakes.ts'
import { keyBindingClaims } from './sd-jwt-vc.ts'
import type { CredentialFormatId, KeyStore, WalletCrypto } from './types.ts'
import { generateEs256KeyPair, signEs256 } from './webcrypto.ts'

/**
 * Presentations with a mistake that the user confirmed. The signer makes them, so nothing here takes a value from anyone
 * else: what is wrong is random or fixed, and never of use for another request.
 */

const DAY = 24 * 60 * 60

/** Signs with a key that nobody has afterwards, whatever key it is asked for. */
export async function createThrowawayKeys(): Promise<Pick<KeyStore, 'sign'>> {
  const { privateJwk } = await generateEs256KeyPair()
  return { sign: (_, data) => signEs256(privateJwk, data) }
}

const random = async (crypto: WalletCrypto) => base64url.encode(await crypto.generateRandom(32))

/** What is signed when something in it is wrong. For any other mistake it stays as it is. */
async function wrongBinding(
  binding: PresentationBinding,
  mistake: PresentationMistake,
  crypto: WalletCrypto
): Promise<PresentationBinding> {
  // Only a hash of it is signed, so it doesn't have to be readable
  if (binding.type === 'org-iso-mdoc') {
    return mistake === 'wrong_session_transcript' ? { ...binding, encryptionInfo: await random(crypto) } : binding
  }
  const { claims } = binding
  const now = Math.floor(Date.now() / 1000)
  switch (mistake) {
    case 'wrong_nonce':
    case 'wrong_session_transcript':
      return { ...binding, nonce: await random(crypto) }
    case 'wrong_audience': {
      // Nobody can have an address that ends with `.invalid` (RFC 2606)
      const address = `https://${(await random(crypto)).toLowerCase().replaceAll(/[^a-z0-9]/g, '')}.invalid`
      return { ...binding, clientId: binding.origin ? `origin:${address}` : `redirect_uri:${address}` }
    }
    case 'old_key_binding':
      return { ...binding, claims: { ...claims, iat: now - DAY } }
    case 'expired_key_binding':
      return { ...binding, claims: { ...claims, exp: now - DAY / 24 } }
    case 'future_key_binding':
      return { ...binding, claims: { ...claims, iat: now + DAY } }
    case 'wrong_transaction_data': {
      const hashes = claims?.transaction_data_hashes
      if (!Array.isArray(hashes)) return binding
      return {
        ...binding,
        claims: { ...claims, transaction_data_hashes: await Promise.all(hashes.map(() => random(crypto))) },
      }
    }
    default:
      return binding
  }
}

export async function presentWrongly(
  mistake: PresentationMistake,
  options: {
    format: CredentialFormatId
    encoded: string
    claims: ClaimQuery[]
    binding: PresentationBinding
    keys: Pick<KeyStore, 'sign'>
    crypto: WalletCrypto
    createFormats: (keys: Pick<KeyStore, 'sign'>) => CredentialFormats
  }
): Promise<string> {
  const { format, encoded, claims, binding, keys, crypto, createFormats } = options
  const handler = createFormats(mistake === 'wrong_key' ? await createThrowawayKeys() : keys)[format]
  if (mistake === 'no_key_binding') return handler.present(encoded, claims)
  if (mistake !== 'changed_claim') {
    return handler.present(encoded, claims, await wrongBinding(binding, mistake, crypto))
  }
  // The signature of an mdoc doesn't cover the elements, and that of an SD-JWT VC does. So only the digest is wrong
  if (format === 'mso_mdoc') return changeClaim(format, await handler.present(encoded, claims, binding))
  if (binding.type !== 'openid4vp') throw new Error('An SD-JWT VC can not answer a request for mdocs')
  const changed = changeClaim(format, await handler.present(encoded, claims))
  const { _sd_alg: algorithm = 'sha-256' } = decode(changed.split('.')[1])
  const hash = await crypto.hash(changed, algorithm as Parameters<WalletCrypto['hash']>[1])
  const parts = [
    { typ: 'kb+jwt', alg: 'ES256' },
    { ...keyBindingClaims(binding), sd_hash: base64url.encode(hash) },
  ]
  const input = parts.map(encode).join('.')
  return `${changed}${input}.${base64url.encode(await keys.sign(binding.keyId, stringToBytes(input)))}`
}

/**
 * Changes one value in a presentation without a key binding JWT, so that it is not what the issuer signed. It only
 * replaces a value that is disclosed, so nobody learns more from it.
 */
export function changeClaim(format: CredentialFormatId, presentation: string): string {
  return format === 'mso_mdoc' ? changeElement(presentation) : changeDisclosure(presentation)
}

function changeDisclosure(presentation: string): string {
  const [jwt = '', ...disclosures] = presentation.split('~').slice(0, -1)
  const decoded = disclosures.map((disclosure) => JSON.parse(bytesToString(base64url.decode(disclosure))) as unknown[])
  const index = Math.max(
    decoded.findIndex((disclosure) => isSimple(disclosure.at(-1))),
    0
  )
  const disclosure = decoded[index]
  if (disclosure) {
    disclosures[index] = encode([...disclosure.slice(0, -1), changed(disclosure.at(-1))])
    return [jwt, ...disclosures, ''].join('~')
  }
  // The issuer always discloses everything in it, so there are no digests. Then the signature of the issuer is wrong
  const [header, payload, signature] = jwt.split('.')
  const claims = decode(payload)
  const names = Object.keys(claims).filter((name) => !['iss', 'vct', 'cnf', 'status', '_sd_alg'].includes(name))
  const name = names.find((name) => typeof claims[name] === 'string') ?? names[0]
  if (name === undefined) throw new Error('There is nothing to change in the credential')
  return `${header}.${encode({ ...claims, [name]: changed(claims[name]) })}.${signature}~`
}

function changeElement(presentation: string): string {
  const response = DeviceResponse.fromEncodedForOid4Vp(presentation)
  const namespaces = response.documents?.[0]?.issuerSigned.issuerNamespaces
  const elements = [...(namespaces?.issuerNamespaces ?? [])].flatMap(([namespace, items]) =>
    items.map((item) => ({ namespace, items, item }))
  )
  const { namespace, items, item } = elements.find(({ item }) => isSimple(item.elementValue)) ?? elements[0] ?? {}
  if (!namespaces || !namespace || !items || !item) throw new Error('There is nothing to change in the credential')
  const { digestId, random, elementIdentifier, elementValue } = item
  const wrong = IssuerSignedItem.fromOptions({
    digestId,
    random,
    elementIdentifier,
    elementValue: changed(elementValue),
  })
  namespaces.setIssuerNamespace(
    namespace,
    items.map((other) => (other === item ? wrong : other))
  )
  return response.encodedForOid4Vp
}

const isSimple = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value)

/** Another value of the same type where that is possible, so that the digest is all that a verifier can complain about. */
function changed(value: unknown): unknown {
  if (typeof value === 'number') return value + 1
  if (typeof value === 'boolean') return !value
  if (typeof value !== 'string') return 'changed'
  const last = value.at(-1) ?? ''
  if (!/\d/.test(last)) return value.slice(0, -1) + (last === 'x' ? 'y' : 'x')
  // Down where possible, so that a date is still one
  const digit = Number(last)
  return value.slice(0, -1) + (digit === 9 || (digit > 0 && value.at(-2) !== '0') ? digit - 1 : digit + 1)
}

const encode = (value: unknown) => base64url.encode(stringToBytes(JSON.stringify(value)))
const decode = (part = '') => JSON.parse(bytesToString(base64url.decode(part))) as Record<string, unknown>
