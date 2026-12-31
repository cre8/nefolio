import { base64, base64url, bytesToString } from '@owf/identity-common'
import { DeviceRequest, DeviceResponse, IssuerSigned } from '@owf/mdoc'
import { parseCertificate } from '@owf/x509'
import { readClaims } from './mdoc.ts'
import type { LogMessage, LogStep } from './protocol-log.ts'
import { isObject, type LogValue } from './redactor.ts'

/**
 * What was exchanged as it is, with all secrets and data of the user, for those who turned that on. It is kept next to the
 * redacted log and never in place of it, so that there is always one that can be passed on. Nothing here is used for that.
 */
export interface FullLog {
  steps: LogStep[]
  /** What was encrypted or decrypted, see `keyOf`. */
  plaintexts: Record<string, string>
}

/** In bytes of JSON. A row of Cloudflare D1 can have 2 MB, and encrypting it for the database adds a third. */
const MAX_FULL_LOG = 800_000
/** Below this it says nothing any more. */
const MIN_TEXT = 100
const MAX_DEPTH = 20

/**
 * How much is decoded of a log, in characters. A party can put a text into its messages many times, or into another one that
 * is encrypted, so that a small log would get larger than the memory of the server. Real ones need less than a fifth.
 */
const MAX_DECODED = 8_000_000
/** What a value costs that has no length. */
const VALUE_COST = 16

const END = 32
const CUT = /… \[cut, it has (\d+) characters\] …[\s\S]{32}$/

/** What an encrypted text is found by, also after it was cut: its length, and its end, which is a tag or a ciphertext. */
const keyOf = (encrypted: string) => `${CUT.exec(encrypted)?.[1] ?? encrypted.length} ${encrypted.slice(-END)}`

/** Cuts the largest texts until all of it fits. Returns nothing when it never does. */
export function createFullLog(steps: LogStep[], plaintexts: Map<string, string>): FullLog | undefined {
  const all: FullLog = {
    steps,
    plaintexts: Object.fromEntries([...plaintexts].map(([encrypted, content]) => [keyOf(encrypted), content])),
  }
  const encoder = new TextEncoder()
  for (let max = MAX_FULL_LOG; max >= MIN_TEXT; max /= 2) {
    const json = JSON.stringify(all, (_, value) => (typeof value === 'string' ? cut(value, Math.floor(max)) : value))
    if (encoder.encode(json).length <= MAX_FULL_LOG) return JSON.parse(json)
  }
  return undefined
}

const cut = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}… [cut, it has ${text.length} characters] …${text.slice(-END)}` : text

export function captureHeaders(headers: Headers): Record<string, LogValue> {
  const all = new Map<string, LogValue>()
  // Each cookie comes on its own
  headers.forEach((value, name) => {
    const before = all.get(name)
    all.set(name, before === undefined ? value : [before, value].flat())
  })
  return Object.fromEntries(all)
}

/** The steps, with what is in the encoded and encrypted parts of them in `decoded`. */
export function decodeFullLog({ steps, plaintexts }: FullLog): LogStep[] {
  const decode = createDecoder(plaintexts)
  const message = (message: LogMessage): LogMessage => {
    const headers = Object.entries(message.headers).flatMap(([name, value]) => {
      const decoded = decode(value)
      return isSame(decoded, value) ? [] : [[name, decoded]]
    })
    const type = String(message.headers['content-type'] ?? '')
    const body = typeof message.body === 'string' ? decodeBody(message.body, type, decode) : undefined
    const decoded = {
      ...(headers.length > 0 && { headers: Object.fromEntries(headers) }),
      ...(body !== undefined && { body }),
    }
    return Object.keys(decoded).length > 0 ? { ...message, decoded } : message
  }

  return steps.map((step) => {
    if (step.type === 'error') return step
    if (step.type === 'exchange') {
      const query = decodeQuery(step.url, decode)
      return {
        ...step,
        ...(query !== undefined && { query }),
        request: message(step.request),
        ...(step.response && { response: message(step.response) }),
      }
    }
    const decoded =
      step.type === 'received' && step.address !== undefined
        ? decodeQuery(step.address, decode)
        : step.data === undefined
          ? undefined
          : decode(step.data)
    return decoded === undefined || isSame(decoded, step.data) ? step : { ...step, decoded }
  })
}

type Decode = (value: unknown) => LogValue

const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function decodeQuery(url: string, decode: Decode): LogValue | undefined {
  if (!URL.canParse(url)) return undefined
  const { search, hash } = new URL(url)
  // Some servers answer in the fragment
  const params = new URLSearchParams(search || (hash.includes('=') ? hash.slice(1) : ''))
  return params.size > 0 ? decodeParams(params, decode) : undefined
}

/** A name can come up more than once, which can be what is wrong. */
const decodeParams = (params: URLSearchParams, decode: Decode): LogValue =>
  Object.fromEntries(
    [...new Set(params.keys())].map((name) => {
      const values = params.getAll(name).map(decode)
      return [name, values.length === 1 ? (values[0] as LogValue) : values]
    })
  )

function decodeBody(body: string, type: string, decode: Decode): LogValue | undefined {
  if (/^application\/x-www-form-urlencoded\b/i.test(type.trim())) return decodeParams(new URLSearchParams(body), decode)
  const decoded = decode(body)
  return isSame(decoded, body) ? undefined : decoded
}

/** Decodes all that it recognizes, wherever it is. What it doesn't is left as it is. */
function createDecoder(plaintexts: Record<string, string>): Decode {
  let left = MAX_DECODED
  const decode = (value: unknown, depth: number): LogValue => {
    // Before it is parsed, as that takes time as well
    left -= typeof value === 'string' ? value.length + VALUE_COST : VALUE_COST
    if (left < 0) return '[not decoded, as there is too much in this log]'
    if (depth > MAX_DEPTH) return typeof value === 'object' && value !== null ? '[nested too deep]' : toValue(value)
    const next = (child: unknown) => decode(child, depth + 1)
    if (Array.isArray(value)) return value.map(next)
    if (isObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([name, child]) => [
          name,
          name === 'x5c' && Array.isArray(child) ? child.map(certificate) : next(child),
        ])
      )
    }
    return typeof value === 'string' ? decodeText(value, next) : toValue(value)
  }

  const decodeText = (value: string, next: Decode): LogValue => {
    const text = value.trim()
    const plaintext = Object.hasOwn(plaintexts, keyOf(text)) ? plaintexts[keyOf(text)] : undefined
    const attempts = [
      () => (/^[[{]/.test(text) ? next(JSON.parse(text)) : undefined),
      () => {
        const isJwe = /^eyJ[\w-]*\.[\w-]*\.[\w-]*\.[\w-]+\.[\w-]*$/.test(text)
        // One that was cut no longer looks like it
        return isJwe || (plaintext !== undefined && /^eyJ[\w-]*\./.test(text)) ? jwe(text, plaintext, next) : undefined
      },
      () => (plaintext === undefined ? undefined : { $type: 'Encrypted', ...decrypted(plaintext, next) }),
      () => (/^eyJ[\w-]*\.[\w-]*\.[\w-]*~/.test(text) ? sdJwt(text, next) : undefined),
      () => (/^eyJ[\w-]*\.[\w-]+\.[\w-]*$/.test(text) ? jwt(text, next) : undefined),
      // Encoded JSON, such as `transaction_data`
      () => (/^(?:eyJ|W3si|WyJ)[\w-]*$/.test(text) ? next(parseJson(text)) : undefined),
      // How a map starts in CBOR
      ...(/^[op][\w-]{60,}$/.test(text)
        ? [() => deviceResponse(text, next), () => mdoc(text, next), () => deviceRequest(text)]
        : []),
    ]
    for (const attempt of attempts) {
      try {
        const decoded = attempt()
        if (decoded !== undefined) return decoded
      } catch {
        // It only looked like that
      }
    }
    return value
  }

  return (value) => decode(value, 0)
}

/** Numbers and so on are the same in JSON. */
const toValue = (value: unknown): LogValue => (JSON.parse(JSON.stringify(value) ?? 'null') as LogValue) ?? null

const parseJson = (part = ''): unknown => JSON.parse(bytesToString(base64url.decode(part)))

function jwt(text: string, next: Decode): LogValue {
  const [header, payload, signature = ''] = text.split('.')
  return { $type: 'JWT', header: next(parseJson(header)), payload: next(parseJson(payload)), signature }
}

function jwe(text: string, plaintext: string | undefined, next: Decode): LogValue {
  return {
    $type: 'JWE',
    header: next(parseJson(text.split('.')[0])),
    ...(plaintext === undefined
      ? { content: '[not decrypted, as the wallet does not have it]' }
      : decrypted(plaintext, next)),
  }
}

/** Also as it was, as nobody else can decrypt it to look at a signature or a digest. */
const decrypted = (plaintext: string, next: Decode) => ({ content: next(plaintext), plaintext })

function sdJwt(text: string, next: Decode): LogValue {
  const [credential = '', ...rest] = text.split('~')
  const keyBinding = rest.pop()
  const [header, payload, signature = ''] = credential.split('.')
  return {
    $type: 'SD-JWT VC',
    header: next(parseJson(header)),
    payload: next(parseJson(payload)),
    signature,
    // The salt, the name and the value
    disclosures: rest.map((disclosure) => {
      try {
        return toValue(parseJson(disclosure))
      } catch {
        return disclosure
      }
    }),
    ...(keyBinding ? { keyBinding: next(keyBinding) } : {}),
  }
}

function certificate(value: unknown): LogValue {
  try {
    const { subject, issuer, notBefore, notAfter } = parseCertificate(String(value))
    return {
      $type: 'Certificate',
      subject: subject.rfc4514,
      issuer: issuer.rfc4514,
      notBefore: notBefore.toISOString(),
      notAfter: notAfter.toISOString(),
      encoded: String(value),
    }
  } catch {
    return toValue(value)
  }
}

const issuerSigned = (signed: IssuerSigned, next: Decode): Record<string, LogValue> => {
  const { mobileSecurityObject, certificateChain } = signed.issuerAuth
  const { docType, version, digestAlgorithm, validityInfo, deviceKeyInfo, status } = mobileSecurityObject
  return {
    $type: 'mdoc',
    docType,
    version,
    digestAlgorithm,
    namespaces: next(readClaims(signed)),
    validityInfo: {
      signed: validityInfo.signed.toISOString(),
      validFrom: validityInfo.validFrom.toISOString(),
      validUntil: validityInfo.validUntil.toISOString(),
    },
    deviceKey: toValue(deviceKeyInfo.deviceKey.jwk),
    ...(status?.statusList && { status: { uri: status.statusList.uri, idx: status.statusList.idx } }),
    certificates: certificateChain.map((bytes) => certificate(base64.encode(bytes))),
  }
}

const mdoc = (text: string, next: Decode) => issuerSigned(IssuerSigned.fromEncodedForOid4Vci(text), next)

function deviceResponse(text: string, next: Decode): LogValue {
  const { version, status, documents = [] } = DeviceResponse.decode(base64url.decode(text))
  return {
    $type: 'DeviceResponse',
    version,
    status,
    documents: (documents ?? []).map((document) => issuerSigned(document.issuerSigned, next)),
  }
}

function deviceRequest(text: string): LogValue {
  const { version, docRequests } = DeviceRequest.decode(base64url.decode(text))
  return {
    $type: 'DeviceRequest',
    version,
    documents: docRequests.map(({ itemsRequest, readerAuth }) => ({
      docType: itemsRequest.docType,
      signed: readerAuth !== undefined,
      // With whether the verifier wants to keep it
      namespaces: Object.fromEntries(
        [...itemsRequest.namespaces].map(([namespace, elements]) => [namespace, Object.fromEntries(elements)])
      ),
    })),
  }
}
