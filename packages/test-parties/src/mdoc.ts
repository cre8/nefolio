import { decode, encode, Tag } from 'cbor2'
import { base64url, calculateJwkThumbprint, generateKeyPair, type JWK } from 'jose'
import type { Authority } from './certificate.ts'

/** A minimal ISO/IEC 18013-5 issuer and verifier. See `index.ts` for why it does not use the libraries of the wallet. */

export const MDOC_PID = 'eu.europa.ec.eudi.pid.1'
export const MDOC_NAMESPACE = 'eu.europa.ec.eudi.pid.1'

const ES256 = { name: 'ECDSA', hash: 'SHA-256' }
const P256 = { name: 'ECDSA', namedCurve: 'P-256' }

// The smallest PNG there is
const PORTRAIT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg'

const PID_ELEMENTS: Record<string, unknown> = {
  given_name: 'Erika',
  family_name: 'Mustermann',
  birth_date: new Tag(1004, '1984-08-12'),
  nationality: ['DE'],
  age_over_18: true,
  issuing_country: 'DE',
  portrait: base64url.decode(PORTRAIT.replaceAll('+', '-').replaceAll('/', '_')),
}

export type CborMap = Map<unknown, unknown>
export const cbor = (value: unknown) => new Uint8Array(encode(value))
export const parse = <T>(bytes: Uint8Array) => decode<T>(bytes, { preferMap: true })
/** `#6.24(bstr .cbor value)`: CBOR in a byte string, so that its exact bytes can be signed or hashed. */
export const embedded = (value: unknown) => new Tag(24, cbor(value))
export const sha256 = async (bytes: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))
export const isEqual = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index])
const timestamp = (date: Date) => new Tag(0, date.toISOString().replace(/\.\d+Z$/, 'Z'))

const signatureInput = (protectedHeader: Uint8Array, payload: Uint8Array) =>
  new Uint8Array(cbor(['Signature1', protectedHeader, new Uint8Array(), payload]))

export const sign = async (key: CryptoKey, protectedHeader: Uint8Array, payload: Uint8Array) =>
  new Uint8Array(await crypto.subtle.sign(ES256, key, signatureInput(protectedHeader, payload)))

export type MdocIssuer = Awaited<ReturnType<typeof createMdocIssuer>>

export async function createMdocIssuer(authority: Authority) {
  const keys = await generateKeyPair('ES256', { extractable: true })
  const wrongKey = (await generateKeyPair('ES256')).privateKey
  const certificate = base64url.decode(
    // Without a country, as with some real test issuers, although ISO/IEC 18013-5 requires it
    (await authority.issue(keys.publicKey, 'O=Test PID Issuer, CN=Test mdoc Issuer'))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
  )

  /** `status` is its entry on the status list of the issuer. */
  async function issue(
    deviceJwk: JWK,
    status: { uri: string; idx: number },
    { invalidSignature = false } = {}
  ): Promise<string> {
    const items = Object.entries(PID_ELEMENTS).map(([elementIdentifier, elementValue], digestID) =>
      embedded(
        new Map<string, unknown>([
          ['digestID', digestID],
          ['random', crypto.getRandomValues(new Uint8Array(32))],
          ['elementIdentifier', elementIdentifier],
          ['elementValue', elementValue],
        ])
      )
    )
    const digests = new Map<number, Uint8Array>()
    for (const [index, item] of items.entries()) digests.set(index, await sha256(cbor(item)))

    const now = new Date()
    const payload = cbor(
      embedded(
        new Map<string, unknown>([
          ['version', '1.0'],
          ['digestAlgorithm', 'SHA-256'],
          ['valueDigests', new Map([[MDOC_NAMESPACE, digests]])],
          [
            'deviceKeyInfo',
            new Map([
              [
                'deviceKey',
                new Map<number, unknown>([
                  [1, 2],
                  [-1, 1],
                  [-2, base64url.decode(String(deviceJwk.x))],
                  [-3, base64url.decode(String(deviceJwk.y))],
                ]),
              ],
            ]),
          ],
          ['docType', MDOC_PID],
          ['status', new Map([['status_list', new Map<string, unknown>(Object.entries(status))]])],
          [
            'validityInfo',
            new Map([
              ['signed', timestamp(now)],
              ['validFrom', timestamp(now)],
              ['validUntil', timestamp(new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000))],
            ]),
          ],
        ])
      )
    )
    const protectedHeader = cbor(new Map([[1, -7]]))
    const signature = await sign(invalidSignature ? wrongKey : keys.privateKey, protectedHeader, payload)
    const issuerSigned = new Map<string, unknown>([
      ['nameSpaces', new Map([[MDOC_NAMESPACE, items]])],
      ['issuerAuth', [protectedHeader, new Map([[33, certificate]]), payload, signature]],
    ])
    return base64url.encode(cbor(issuerSigned))
  }

  return { issue, certificate, publicKey: keys.publicKey }
}

export interface MdocSession {
  nonce: string
  clientId: string
  responseUri: string
  /** Set for the Digital Credentials API. */
  origin?: string
  encryptionJwk?: JWK
  issuer: Pick<MdocIssuer, 'certificate' | 'publicKey'>
}

type CoseSign1 = [Uint8Array, CborMap, Uint8Array | null, Uint8Array]

/** Verifies a `DeviceResponse` with one document, for OpenID4VP 1.0 (Appendix B.2). */
export async function verifyDeviceResponse(encoded: string, session: MdocSession) {
  const documents = await verifyDocuments(base64url.decode(encoded), await sessionTranscript(session), session.issuer)
  const [document, ...others] = documents
  if (!document || others.length > 0) throw new Error('Expected one document')
  return document
}

/** Verifies all documents of a `DeviceResponse` (ISO/IEC 18013-5 9.1). */
export async function verifyDocuments(
  deviceResponse: Uint8Array,
  transcript: unknown[],
  issuer: MdocSession['issuer']
) {
  const response = parse<CborMap>(deviceResponse)
  if (response.get('version') !== '1.0' || response.get('status') !== 0) throw new Error('Wrong version or status')
  const documents = (response.get('documents') ?? []) as CborMap[]
  return Promise.all(documents.map((document) => verifyDocument(document, transcript, issuer)))
}

async function verifyDocument(document: CborMap, transcript: unknown[], issuer: MdocSession['issuer']) {
  const docType = document.get('docType')
  const issuerSigned = document.get('issuerSigned') as CborMap
  const deviceSigned = document.get('deviceSigned') as CborMap

  const [protectedHeader, unprotected, payload, signature] = issuerSigned.get('issuerAuth') as CoseSign1
  if (!payload || !isEqual(unprotected.get(33) as Uint8Array, issuer.certificate)) {
    throw new Error('Unknown issuer')
  }
  if (!(await verify(issuer.publicKey, signature, signatureInput(protectedHeader, payload)))) {
    throw new Error('Wrong issuer signature')
  }
  const mso = parse<CborMap>(parse<Tag>(payload).contents as Uint8Array)
  if (docType !== MDOC_PID || mso.get('docType') !== docType) throw new Error('Wrong doctype')

  const claims: Record<string, unknown> = {}
  const digests = mso.get('valueDigests') as Map<string, Map<number, Uint8Array>>
  for (const [namespace, items] of (issuerSigned.get('nameSpaces') ?? new Map()) as Map<string, Tag[]>) {
    for (const item of items) {
      const element = parse<CborMap>(item.contents as Uint8Array)
      const digest = digests.get(namespace)?.get(element.get('digestID') as number)
      if (!digest || !isEqual(digest, await sha256(cbor(item)))) throw new Error('Wrong digest')
      const value = element.get('elementValue')
      // cbor2 reads a full-date as a Date
      claims[String(element.get('elementIdentifier'))] =
        value instanceof Date ? value.toISOString().slice(0, 10) : value
    }
  }

  const deviceKey = (mso.get('deviceKeyInfo') as CborMap).get('deviceKey') as Map<number, Uint8Array>
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: base64url.encode(deviceKey.get(-2) as Uint8Array),
    y: base64url.encode(deviceKey.get(-3) as Uint8Array),
  }
  const deviceAuthentication = cbor(
    embedded(['DeviceAuthentication', transcript, docType, deviceSigned.get('nameSpaces')])
  )
  const [deviceHeader, , detached, deviceSignature] = (deviceSigned.get('deviceAuth') as CborMap).get(
    'deviceSignature'
  ) as CoseSign1
  if (detached !== null) throw new Error('The payload of the device signature is not detached')
  const publicKey = await crypto.subtle.importKey('jwk', jwk, P256, false, ['verify'])
  if (!(await verify(publicKey, deviceSignature, signatureInput(deviceHeader, deviceAuthentication)))) {
    throw new Error('Wrong device signature')
  }
  return { claims, holderKey: await calculateJwkThumbprint(jwk) }
}

async function sessionTranscript({ clientId, nonce, responseUri, origin, encryptionJwk }: MdocSession) {
  const thumbprint = encryptionJwk ? base64url.decode(await calculateJwkThumbprint(encryptionJwk)) : null
  if (origin) {
    return [null, null, ['OpenID4VPDCAPIHandover', await sha256(cbor([origin, nonce, thumbprint]))]]
  }
  const handoverInfo = cbor([clientId, nonce, thumbprint, responseUri])
  return [null, null, ['OpenID4VPHandover', await sha256(handoverInfo)]]
}

const verify = (key: CryptoKey, signature: Uint8Array, data: Uint8Array) =>
  crypto.subtle.verify(ES256, key, new Uint8Array(signature), new Uint8Array(data))
