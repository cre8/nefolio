import { base64, base64url, hex } from '@owf/identity-common'
import type { Jwk } from '@owf/jose'
import {
  CoseKey,
  DeviceRequest,
  DeviceResponse,
  DocRequest,
  Holder,
  IssuerSigned,
  ItemsRequest,
  type MdocContext,
  SessionTranscript,
  SignatureAlgorithm,
} from '@owf/mdoc'
import { parseCertificate, toPem } from '@owf/x509'
import type { ClaimQuery } from './disclosure.ts'
import { withErrorCode } from './error.ts'
import type { CredentialFormat, CredentialInfo, IssuedCredential, PresentationBinding } from './format.ts'
import type { KeyStore, WalletCrypto } from './types.ts'

export const JOSE_ALGORITHMS: Partial<Record<SignatureAlgorithm, string>> = {
  [SignatureAlgorithm.ES256]: 'ES256',
  [SignatureAlgorithm.ESP256]: 'ES256',
  [SignatureAlgorithm.ES384]: 'ES384',
  [SignatureAlgorithm.ESP384]: 'ES384',
  [SignatureAlgorithm.ES512]: 'ES512',
  [SignatureAlgorithm.ESP512]: 'ES512',
  [SignatureAlgorithm.EdDSA]: 'EdDSA',
  [SignatureAlgorithm.Ed25519]: 'EdDSA',
}

const SUBJECT_FIELDS: Record<string, string> = { C: 'countryName', ST: 'stateOrProvinceName' }

/** ISO/IEC 18013-5 requires a country in the certificate, but issuers for testing often leave it out. */
const COUNTRY_CHECK = /^Country name \(C\) must be present|'issuing_country' if present must match the 'countryName'/

const notUsed = (what: string) => () => {
  throw new Error(`The wallet does not use ${what}`)
}

/** ISO/IEC 18013-5 mdocs, presented as described in OpenID4VP 1.0 Appendix B.2, or for the protocol `org-iso-mdoc`. */
export class MdocFormat implements CredentialFormat {
  private readonly options: { keys?: Pick<KeyStore, 'sign'>; crypto: WalletCrypto }

  /** Without `keys` it can't sign, which is for the signer. */
  constructor(options: { keys?: Pick<KeyStore, 'sign'>; crypto: WalletCrypto }) {
    this.options = options
  }

  async verifyIssued(encoded: string): Promise<IssuedCredential> {
    const issuerSigned = IssuerSigned.fromEncodedForOid4Vci(encoded)
    const { mobileSecurityObject, certificateChain } = issuerSigned.issuerAuth

    // The chain is for the TrustPolicy. The status says whether the mdoc is still valid, not whether it is genuine
    await Holder.verifyIssuerSigned(
      {
        issuerSigned,
        disableCertificateChainValidation: true,
        status: { disableValidation: true },
        verificationCallback: ({ status, check, reason }) => {
          if (status === 'FAILED' && !COUNTRY_CHECK.test(check)) throw new Error(reason ?? check)
        },
      },
      createMdocContext(this.options)
    )
    return {
      type: mobileSecurityObject.docType,
      claims: readClaims(issuerSigned),
      bound: true,
      holderJwk: mobileSecurityObject.deviceKeyInfo.deviceKey.jwk as Jwk,
      x5c: certificateChain.map((certificate) => base64.encode(certificate)),
    }
  }

  inspect(encoded: string): CredentialInfo {
    const { mobileSecurityObject, certificateChain } = IssuerSigned.fromEncodedForOid4Vci(encoded).issuerAuth
    const statusList = mobileSecurityObject.status?.statusList
    return {
      x5c: certificateChain.map((certificate) => base64.encode(certificate)),
      validUntil: mobileSecurityObject.validityInfo.validUntil,
      status: statusList && { uri: statusList.uri, idx: statusList.idx },
    }
  }

  async present(encoded: string, queries: ClaimQuery[], binding?: PresentationBinding): Promise<string> {
    const issuerSigned = IssuerSigned.fromEncodedForOid4Vci(encoded)
    const { docType, deviceKeyInfo } = issuerSigned.issuerAuth.mobileSecurityObject

    const namespaces: Record<string, Record<string, boolean>> = {}
    for (const { path } of queries) {
      const [namespace, element] = path.map(String) as [string, string]
      namespaces[namespace] = { ...namespaces[namespace], [element]: false }
    }

    return withErrorCode('unsupported', 'The mdoc can not be presented', async () => {
      const response = await Holder.createDeviceResponseForDeviceRequest(
        {
          deviceRequest: DeviceRequest.create({
            docRequests: [DocRequest.create({ itemsRequest: ItemsRequest.create({ docType, namespaces }) })],
          }),
          sessionTranscript: await this.sessionTranscript(binding),
          documents: [
            {
              issuerSigned,
              docRequestIndex: 0,
              signature: {
                signingKey: CoseKey.fromJwk(deviceKeyInfo.deviceKey.jwk),
                algorithm: SignatureAlgorithm.ES256,
              },
            },
          ],
        },
        createMdocContext(this.options, binding?.keyId)
      )
      return response.encodedForOid4Vp
    })
  }

  async claims(presentation: string): Promise<Record<string, unknown>> {
    const [document] = DeviceResponse.fromEncodedForOid4Vp(presentation).documents ?? []
    return document ? readClaims(document.issuerSigned) : {}
  }

  private async sessionTranscript(binding?: PresentationBinding): Promise<SessionTranscript> {
    if (binding?.type === 'org-iso-mdoc') return isoMdocTranscript(binding, this.options.crypto)
    const jwkThumbprint = binding?.encryptionJwk && (await this.jwkThumbprint(binding.encryptionJwk))
    if (binding?.origin) {
      const { origin, nonce } = binding
      return SessionTranscript.forOid4VpDcApi({ origin, nonce, jwkThumbprint }, createMdocContext(this.options))
    }
    if (binding && !binding.responseUri) throw new Error('The request has no response_uri')
    return SessionTranscript.forOid4Vp(
      {
        clientId: binding?.clientId ?? '',
        nonce: binding?.nonce ?? '',
        responseUri: binding?.responseUri ?? '',
        jwkThumbprint,
      },
      createMdocContext(this.options)
    )
  }

  /** RFC 7638, for the EC and OKP keys that ECDH-ES can use. */
  private async jwkThumbprint({ crv, kty, x, y }: Jwk): Promise<Uint8Array> {
    return hash(this.options.crypto, JSON.stringify({ crv, kty, x, y }))
  }
}

/** What the parties of the protocol `org-iso-mdoc` sign. It has the website, and the key that the response is encrypted to. */
export const isoMdocTranscript = (
  { origin, encryptionInfo }: { origin: string; encryptionInfo: string },
  crypto: WalletCrypto
) =>
  SessionTranscript.forIsoMdocDcApi({ origin, encryptionInfoBase64Url: encryptionInfo }, createMdocContext({ crypto }))

const hash = (crypto: WalletCrypto, data: Uint8Array | string, algorithm = 'sha-256') =>
  crypto.hash(
    typeof data === 'string' ? data : new Uint8Array(data).buffer,
    algorithm as Parameters<WalletCrypto['hash']>[1]
  )

/** What the library needs for mdocs. Signs with the key `keyId`. Without one the signature is left empty. */
export function createMdocContext(
  { crypto, keys }: { crypto: WalletCrypto; keys?: Pick<KeyStore, 'sign'> },
  keyId?: string
): MdocContext {
  return {
    fetch: notUsed('status lists'),
    crypto: {
      random: notUsed('random values for mdocs'),
      digest: ({ digestAlgorithm, bytes }) => hash(crypto, bytes, digestAlgorithm.toLowerCase()),
    },
    cose: {
      sign1: {
        sign: async ({ toBeSigned }) => {
          if (!keyId) return new Uint8Array(64)
          if (!keys) throw new Error('No key to sign with')
          return keys.sign(keyId, toBeSigned)
        },
        verify: async ({ toBeVerified, signature, key, algorithm }) => {
          const alg = algorithm && JOSE_ALGORITHMS[algorithm]
          if (!alg) return false
          return crypto.verify({ alg, publicJwk: key.jwk as Jwk, data: toBeVerified, signature })
        },
      },
    },
    x509: {
      getSubjectNameField: ({ certificate, field }) =>
        parseCertificate(certificate)
          .subject.attributes.filter(({ name }) => name === SUBJECT_FIELDS[field])
          .map(({ value }) => value),
      getPublicKey: async ({ certificate }) => {
        const { jwk } = parseCertificate(certificate).publicKey
        if (!jwk) throw new Error('The key type of the certificate is not supported')
        return CoseKey.fromJwk(jwk as Record<string, unknown>)
      },
      verifyCertificateChain: notUsed('trust anchors for mdocs'),
      getCertificateData: async ({ certificate }) => {
        const { issuer, subject, serialNumber, notBefore, notAfter } = parseCertificate(certificate)
        return {
          issuerName: issuer.rfc4514,
          subjectName: subject.rfc4514,
          serialNumber,
          thumbprint: hex.encode(await hash(crypto, certificate)),
          notBefore,
          notAfter,
          pem: toPem(certificate),
        }
      },
    },
  }
}

export function readClaims(issuerSigned: IssuerSigned): Record<string, unknown> {
  const namespaces = issuerSigned.issuerNamespaces?.issuerNamespaces ?? new Map()
  return Object.fromEntries(
    [...namespaces.keys()].map((namespace) => [namespace, toJson(issuerSigned.getPrettyClaims(namespace))])
  )
}

/** CBOR has types that JSON does not have. Dates become ISO strings, and bytes a data URL for images, or base64url. */
function toJson(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    const type = imageType(value)
    return type ? `data:${type};base64,${base64.encode(value)}` : base64url.encode(value)
  }
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map(toJson)
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, child]) => [String(key), toJson(child)]))
  if ('toJSON' in value && typeof value.toJSON === 'function') return value.toJSON()
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, toJson(child)]))
}

function imageType(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  return undefined
}
