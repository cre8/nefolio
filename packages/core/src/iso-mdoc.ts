import { base64, base64url, hex } from '@owf/identity-common'
import type { Jwk } from '@owf/jose'
import {
  cborEncode,
  DeviceRequest,
  DeviceResponse,
  EncryptedResponse,
  EncryptedResponseData,
  EncryptionInfo,
  IsoMdocDcApi,
  ReaderAuth,
  ReaderAuthentication,
  type SessionTranscript,
} from '@owf/mdoc'
import { leafJwk } from './callbacks.ts'
import type { ClaimQuery } from './disclosure.ts'
import { WalletError, withErrorCode } from './error.ts'
import { createMdocContext, isoMdocTranscript } from './mdoc.ts'
import type { IsoMdocRequestData, WalletCrypto } from './types.ts'

/**
 * The protocol `org-iso-mdoc` of the Digital Credentials API (ISO/IEC TS 18013-7:2025 Annex C). The text of ISO is not
 * public. This follows `@owf/mdoc`, and where that leaves something open, Multipaz of the OpenWallet Foundation.
 */

/** The library reads the whole request before anything else, so this is checked first. */
const MAX_LENGTH = 100_000
const MAX_DOCUMENTS = 20
const MAX_ALTERNATIVES = 100
/** The header with what the recipient of a signature has to understand (RFC 9052 Section 3.1). */
const CRITICAL_HEADER = 2

/** What can be asked of a document that would be wrong to ignore. Anything else that is unknown is only a hint. */
const UNSUPPORTED: Record<string, (value: unknown) => boolean> = {
  transactionData: () => true,
  // Encrypted once more, so that the website can't read it
  docResponseEncryption: () => true,
  docFormat: (value) => value !== 'mso_mdoc',
  zkRequest: (value) => value instanceof Map && value.get('zkRequired') === true,
}

/** One of the documents that are asked for. */
export interface DocumentQuery {
  id: string
  docType: string
  /** With what can be disclosed instead of each. */
  elements: { path: ClaimQuery['path']; alternatives: ClaimQuery['path'][][] }[]
  /** Whether a credential matches that only has some of the elements. */
  partial: boolean
  /** The key identifiers (hex) of the authorities that are accepted, or `undefined` for any. */
  issuers?: string[]
}

export interface DocumentQueries {
  queries: DocumentQuery[]
  /** The alternatives for each part of the request, as in the view. */
  choices: string[][][]
}

/**
 * Checks a request, and who signed it. `x5c` are the certificate chains of the readers that signed all of it, which can be
 * several. Whether one of them is trusted is for the TrustPolicy.
 */
export async function verifyIsoMdocRequest(
  data: Record<string, unknown>,
  { origin, crypto }: { origin: string; crypto: WalletCrypto }
): Promise<{ request: IsoMdocRequestData; signers: string[][] }> {
  const { deviceRequest, encryptionInfo } = data
  if (typeof deviceRequest !== 'string' || typeof encryptionInfo !== 'string') {
    throw new WalletError('invalid_request', 'The request needs a deviceRequest and an encryptionInfo')
  }
  if (deviceRequest.length + encryptionInfo.length > MAX_LENGTH) {
    throw new WalletError('invalid_request', 'The request is too large')
  }
  const request = { deviceRequest, encryptionInfo }

  return withErrorCode('invalid_request', 'The request for mdocs is not valid', async () => {
    const context = createMdocContext({ crypto })
    // Also verifies the signatures over single documents
    const parsed = await IsoMdocDcApi.parseRequest(
      { request, origin, disableReaderCertificateChainValidation: true },
      context
    )
    const { docRequests } = parsed.deviceRequest
    if (docRequests.length === 0) throw new Error('It does not ask for a document')
    if (docRequests.length > MAX_DOCUMENTS) throw new Error('It asks for too many documents')
    // Shows now whether the response can be encrypted to this key, and not after the user confirmed
    await encrypt(new Uint8Array(), request, { origin, crypto })

    const overAll = readerAuthAll(parsed.deviceRequest)
    const authentication = new ReaderAuthenticationAll(parsed.sessionTranscript, parsed.deviceRequest)
    for (const readerAuth of overAll) {
      await readerAuth.verify(
        { readerAuthentication: authentication, disableCertificateChainValidation: true },
        context
      )
    }

    const overOne = docRequests.map(({ readerAuth }) => readerAuth)
    for (const readerAuth of [...overAll, ...overOne]) {
      if (!readerAuth) continue
      if (readerAuth.protectedHeaders.headers?.has(CRITICAL_HEADER as never)) {
        throw new Error('The signature has a critical header that the wallet does not know')
      }
      if (!leafJwk(chainOf(readerAuth))) throw new Error('The certificate of the reader is expired or not valid yet')
    }

    const signers = overAll.map(chainOf)
    const [first, ...others] = overOne.map((readerAuth) => readerAuth && chainOf(readerAuth))
    if (first && others.every((chain) => chain?.[0] === first[0])) signers.push(first)
    // The user is told about one party. So it must not be possible to add a document to what someone else signed
    if (signers.length === 0 && overOne.some((readerAuth) => readerAuth)) {
      throw new WalletError('unsupported', 'The documents of the request are not all signed by the same reader')
    }
    return { request, signers }
  })
}

const chainOf = (readerAuth: ReaderAuth) => readerAuth.certificateChain.map((certificate) => base64.encode(certificate))

/** The signatures over the whole request, of the second edition of ISO/IEC 18013-5. The library doesn't know them yet. */
function readerAuthAll(deviceRequest: DeviceRequest): ReaderAuth[] {
  const encoded = (deviceRequest.encodedStructure as Map<unknown, unknown>).get('readerAuthAll')
  if (encoded === undefined) return []
  if (!Array.isArray(encoded) || encoded.length === 0 || encoded.length > MAX_DOCUMENTS) {
    throw new Error('Its readerAuthAll is not a list of signatures')
  }
  return encoded.map((signature) => ReaderAuth.fromEncodedStructure(signature))
}

/** What such a signature is over, for the check of a signature over one document. */
export class ReaderAuthenticationAll extends ReaderAuthentication {
  private readonly bytes: Uint8Array

  constructor(sessionTranscript: SessionTranscript, { docRequests, deviceRequestInfo }: DeviceRequest) {
    const [first] = docRequests
    if (!first) throw new Error('It does not ask for a document')
    super({ sessionTranscript, itemsRequest: first.itemsRequest })
    const authentication = cborEncode([
      'ReaderAuthenticationAll',
      sessionTranscript.encodedStructure,
      docRequests.map(({ itemsRequest }) => itemsRequest.asDataItem),
      deviceRequestInfo?.asDataItem ?? null,
    ])
    // `#6.24(bstr .cbor ReaderAuthenticationAll)`
    this.bytes = Uint8Array.from([0xd8, 24, ...cborEncode(authentication)])
  }

  override encode(): Uint8Array {
    return this.bytes
  }
}

/** What a request asks for. It has to be one that was verified. */
export function readDeviceRequest(encoded: string): DocumentQueries {
  const { version, docRequests, deviceRequestInfo } = DeviceRequest.decode(base64url.decode(encoded))
  const queries = docRequests.map(({ itemsRequest }, index): DocumentQuery => {
    const { docType, namespaces, requestInfo } = itemsRequest
    for (const [name, isUnsupported] of Object.entries(UNSUPPORTED)) {
      const value = requestInfo?.getExtension(name)
      if (value !== undefined && isUnsupported(value)) {
        throw new WalletError('unsupported', `The request for '${docType}' uses '${name}', which is not supported`)
      }
    }
    return {
      id: idOf(index),
      docType,
      elements: [...namespaces].flatMap(([namespace, elements]) =>
        [...elements.keys()].map((element) => ({
          path: [namespace, element],
          alternatives: (requestInfo?.alternativeDataElements ?? [])
            .filter(({ requestedElement: [inNamespace, name] }) => inNamespace === namespace && name === element)
            .flatMap(({ alternativeElementSets }) => alternativeElementSets as unknown as string[][][]),
        }))
      ),
      // In the first edition of ISO/IEC 18013-5 a wallet returns what it has. Since the second one, all has to be there
      partial: version === '1.0',
      issuers: requestInfo?.issuerIdentifiers?.map((identifier) => hex.encode(identifier)),
    }
  })

  const useCases = deviceRequestInfo?.useCases?.map(({ mandatory, documentSets }) => ({
    mandatory,
    alternatives: documentSets.map((indexes) => [...new Set(indexes)].map(idOf)),
  }))
  // Without use cases every document has to be there (ISO/IEC TS 23220-4)
  if (!useCases) return { queries, choices: [[queries.map(({ id }) => id)]] }

  if (useCases.flatMap(({ alternatives }) => alternatives).length > MAX_ALTERNATIVES) {
    throw new WalletError('invalid_request', 'The request has too many alternatives')
  }
  // Optional ones are left out, to not disclose more than needed. When all are optional, one of them is needed
  const mandatory = useCases.filter((useCase) => useCase.mandatory)
  return {
    queries,
    choices:
      mandatory.length > 0
        ? mandatory.map(({ alternatives }) => alternatives)
        : [useCases.flatMap(({ alternatives }) => alternatives)],
  }
}

const idOf = (index: number) => `document-${index + 1}`

/** Puts presentations with one document each in one `DeviceResponse`. */
export function joinDocuments(presentations: string[]): Uint8Array {
  const documents = presentations.flatMap(
    (presentation) => DeviceResponse.fromEncodedForOid4Vp(presentation).documents ?? []
  )
  return DeviceResponse.createSimple({ documents }).encode()
}

/** Encrypts a `DeviceResponse` to the website. */
export async function encryptIsoMdocResponse(
  deviceResponse: Uint8Array,
  request: IsoMdocRequestData,
  options: { origin: string; crypto: WalletCrypto }
): Promise<string> {
  const { docRequests } = DeviceRequest.decode(base64url.decode(request.deviceRequest))
  const limit = Math.min(...docRequests.map(({ itemsRequest }) => itemsRequest.requestInfo?.maximumResponseSize ?? 1e9))
  if (deviceResponse.length > limit) {
    throw new WalletError('unsupported', `The website only accepts ${limit} bytes, and this is more`)
  }

  const { enc, ciphertext } = await encrypt(deviceResponse, request, options)
  const encryptedResponseData = EncryptedResponseData.create({ enc, ciphertext })
  return EncryptedResponse.create({ encryptedResponseData }).toBase64Url()
}

async function encrypt(
  plaintext: Uint8Array,
  { encryptionInfo }: IsoMdocRequestData,
  { origin, crypto }: { origin: string; crypto: WalletCrypto }
) {
  const transcript = await isoMdocTranscript({ origin, encryptionInfo }, crypto)
  return crypto.sealHpke({
    recipientJwk: EncryptionInfo.fromBase64Url(encryptionInfo).recipientPublicKey.jwk as Jwk,
    info: transcript.encode(),
    plaintext,
  })
}
