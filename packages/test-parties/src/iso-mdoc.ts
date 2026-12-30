import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { base64url, type CryptoKey } from 'jose'
import { openHpke } from './hpke.ts'
import {
  type CborMap,
  cbor,
  embedded,
  isEqual,
  MDOC_NAMESPACE,
  MDOC_PID,
  type MdocIssuer,
  parse,
  sha256,
  sign,
  verifyDocuments,
} from './mdoc.ts'

/** A website that asks for mdocs with the protocol `org-iso-mdoc` (ISO/IEC TS 18013-7:2025 Annex C). */

/** Who signs a request, with its certificate (base64 encoded DER). */
export interface Reader {
  privateKey: CryptoKey
  certificate: string
}

export interface RequestedDocument {
  docType?: string
  namespace?: string
  elements?: string[]
  requestInfo?: Map<string, unknown>
  /** Signs the request for this document. */
  reader?: Reader
}

export interface IsoMdocRequestOptions {
  origin: string
  /** By default a PID. */
  documents?: RequestedDocument[]
  version?: '1.0' | '1.1'
  /** Signs all of the documents with one signature, since version 1.1. */
  readerOfAll?: Reader
  /** Which documents belong together, by their index. */
  useCases?: { mandatory: boolean; documentSets: number[][] }[]
}

export interface IsoMdocSession {
  origin: string
  encryptionInfo: string
  privateKey: KeyObject
  documents: RequestedDocument[]
}

export async function createIsoMdocRequest(options: IsoMdocRequestOptions) {
  const { origin, documents = [{}], version = '1.0', readerOfAll, useCases } = options
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x = '', y = '' } = publicKey.export({ format: 'jwk' })
  const encryptionInfo = base64url.encode(
    cbor([
      'dcapi',
      new Map<string, unknown>([
        ['nonce', crypto.getRandomValues(new Uint8Array(16))],
        [
          'recipientPublicKey',
          new Map<number, unknown>([
            [1, 2],
            [-1, 1],
            [-2, base64url.decode(x)],
            [-3, base64url.decode(y)],
          ]),
        ],
      ]),
    ])
  )
  const session: IsoMdocSession = { origin, encryptionInfo, privateKey, documents }
  const transcript = await sessionTranscript(session)

  const itemsRequests = documents.map((document) => {
    const { docType, namespace, elements } = withDefaults(document)
    return embedded(
      new Map<string, unknown>([
        ['docType', docType],
        ['nameSpaces', new Map([[namespace, new Map(elements.map((element) => [element, false]))]])],
        ...(document.requestInfo ? ([['requestInfo', document.requestInfo]] as const) : []),
      ])
    )
  })
  const docRequests = await Promise.all(
    itemsRequests.map(async (itemsRequest, index) => {
      const reader = documents[index]?.reader
      const docRequest = new Map<string, unknown>([['itemsRequest', itemsRequest]])
      if (reader) docRequest.set('readerAuth', await signed(reader, ['ReaderAuthentication', transcript, itemsRequest]))
      return docRequest
    })
  )
  const deviceRequest = new Map<string, unknown>([
    ['version', version],
    ['docRequests', docRequests],
  ])
  const info =
    useCases && embedded(new Map([['useCases', useCases.map((useCase) => new Map(Object.entries(useCase)))]]))
  if (info) deviceRequest.set('deviceRequestInfo', info)
  if (readerOfAll) {
    const authentication = ['ReaderAuthenticationAll', transcript, itemsRequests, info ?? null]
    deviceRequest.set('readerAuthAll', [await signed(readerOfAll, authentication)])
  }

  return { session, data: { deviceRequest: base64url.encode(cbor(deviceRequest)), encryptionInfo } }
}

/** A COSE_Sign1 with a detached payload. */
async function signed({ privateKey, certificate }: Reader, payload: unknown[]) {
  const protectedHeader = cbor(new Map([[1, -7]]))
  const chain = new Map([[33, new Uint8Array(Buffer.from(certificate, 'base64'))]])
  return [protectedHeader, chain, null, await sign(privateKey, protectedHeader, cbor(embedded(payload)))]
}

const withDefaults = ({
  docType = MDOC_PID,
  namespace = MDOC_NAMESPACE,
  elements = ['given_name', 'birth_date'],
}: RequestedDocument) => ({ docType, namespace, elements })

const sessionTranscript = async ({ encryptionInfo, origin }: Pick<IsoMdocSession, 'encryptionInfo' | 'origin'>) => [
  null,
  null,
  ['dcapi', await sha256(cbor([encryptionInfo, origin]))],
]

/** Decrypts a response, and verifies the documents in it. */
export async function verifyIsoMdocResponse(
  data: Record<string, unknown>,
  { documents: requested, ...session }: IsoMdocSession,
  issuer: Pick<MdocIssuer, 'certificate' | 'publicKey'>
) {
  const transcript = await sessionTranscript(session)
  const deviceResponse = decryptIsoMdocResponse(String(data.response), session.privateKey, cbor(transcript))
  const documents = await verifyDocuments(deviceResponse, transcript, issuer)
  for (const { claims } of documents) {
    const isRequested = requested
      .map(withDefaults)
      .some(({ elements }) => Object.keys(claims).every((element) => elements.includes(element)))
    if (!isRequested) throw new Error('The response has more than what was requested')
  }
  return documents
}

export function decryptIsoMdocResponse(
  response: string,
  privateKey: KeyObject,
  sessionTranscript: Uint8Array
): Uint8Array {
  const bytes = base64url.decode(response)
  const [type, encrypted] = parse<[string, CborMap]>(bytes)
  if (type !== 'dcapi' || encrypted.size !== 2) throw new Error('This is not an encrypted response')
  if (!isEqual(bytes, cbor([type, encrypted]))) throw new Error('The response is not encoded as expected')
  return openHpke({
    privateKey,
    enc: encrypted.get('enc') as Uint8Array,
    ciphertext: encrypted.get('cipherText') as Uint8Array,
    info: sessionTranscript,
  })
}
