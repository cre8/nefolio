import { type ValidationIssue, validationErrorMessage } from '@owf/identity-common'
import type { WalletFetch } from './callbacks.ts'
import { WalletError } from './error.ts'
import { captureHeaders, createFullLog, type FullLog } from './full-log.ts'
import type { MistakeResult } from './mistakes.ts'
import { body, createRedactor, describeData, describeHeaders, describeIsoMdocResponse } from './protocol-fields.ts'
import { fit, id as identifier, isObject, type LogValue, party, type Redactor, splitUrl, text } from './redactor.ts'
import type { DcApiIssuanceResponse, DcApiRequest, DcApiResponse, WalletCrypto } from './types.ts'

export type { LogValue }

/** Something with headers, that was sent or received. Everything in it is redacted, unless it is from a `FullLog`. */
export interface LogMessage {
  headers: Record<string, LogValue>
  /** Decoded: what was a JWT is an object with a `$type`. */
  body?: LogValue
  /** Only of a `FullLog`, where `body` is what was sent: what is in the encoded parts of the headers and the body. */
  decoded?: LogValue
}

/** What the client passed to the wallet: a link, or the request of a website. */
interface ReceivedStep {
  type: 'received'
  at: number
  address?: string
  protocol?: string
  origin?: string
  data?: LogValue
  /** As in `LogMessage`. */
  decoded?: LogValue
}

interface ExchangeStep {
  type: 'exchange'
  at: number
  /** Until the headers of the response were there. */
  duration: number
  method: string
  url: string
  query?: LogValue
  request: LogMessage
  /** Not set when there was no response. */
  status?: number
  response?: LogMessage
  /** Why there was no response. */
  failure?: string
  /** Only of a `FullLog`: where the response is from, when `fetch` followed a redirect. */
  redirectedTo?: string
}

/** What the client has to pass on to the website. */
interface ReturnedStep {
  type: 'returned'
  at: number
  protocol: string
  data: LogValue
  /** As in `LogMessage`. */
  decoded?: LogValue
}

/** Why it failed, with what caused that. */
interface ErrorStep {
  type: 'error'
  at: number
  code?: string
  messages: string[]
}

export type LogStep = ReceivedStep | ExchangeStep | ReturnedStep | ErrorStep

export type LogFlow = 'offer' | 'presentation' | 'issuer' | 'renewal' | 'deferred'
export type LogAction = 'receive' | 'approve' | 'continue' | 'complete' | 'decline' | 'renew' | 'check'

/** What the wallet did at once. A flow has several of these, as the client calls the wallet more than once for it. */
export interface LogPart {
  createdAt: number
  flow: LogFlow
  action: LogAction
  /** The issuer or the verifier, as it is called in the request. */
  party?: string
  /** How the wallet was set up, when that is not as usual. In words, and without secrets. */
  setup?: string[]
  /** What the wallet did wrong on purpose, and what the other side made of it. Both are from a fixed list. */
  mistake?: MistakeResult
  steps: LogStep[]
}

/**
 * Where to keep what the wallet exchanged with issuers and verifiers, by the id of the request, which is also that of its
 * history entry. A `LogPart` has no secrets and no values of claims.
 */
export interface ProtocolLog {
  /** Whether the user wants to keep everything. Only then `add` gets `full`, which has secrets and data of the user. */
  readonly keepsAll?: boolean
  /** `replace` is for an action that is tried again and again: only the last time counts. */
  add(id: string, part: LogPart, options?: { replace?: boolean; full?: FullLog }): Promise<void>
  /** Also adds everything in a log to another one. */
  copy(from: string, to: string): Promise<void>
  delete(id: string): Promise<void>
}

/** Larger ones are left out. The metadata of an issuer with many credentials can have some hundred KB. */
const MAX_BODY_BYTES = 512 * 1024
/** In characters of JSON. */
const MAX_STEP = 80_000
const MAX_PART = 300_000
const MAX_STEPS = 60
const MAX_CAUSES = 6
/** How long to wait for a body that the wallet itself had no use for. */
const BODY_TIMEOUT_MS = 500

type Received = { input: string } | DcApiRequest
type Returned = DcApiResponse | DcApiIssuanceResponse

interface Exchange {
  at: number
  duration: number
  url: string
  init?: RequestInit
  response?: Response
  /** `undefined` when it was too large or could not be read. */
  content?: Promise<string | undefined>
  failure?: unknown
}

/** Remembers one action. It has its own `fetch` and `crypto`, so that actions that run at once don't mix. */
export class Recorder {
  readonly fetch: WalletFetch
  readonly crypto: WalletCrypto
  private readonly exchanges: Exchange[] = []
  /** By the encrypted text. */
  private readonly plaintexts = new Map<string, string>()

  constructor({ fetch, crypto }: Parties) {
    this.fetch = (async (url: string | URL, init?: RequestInit, ...rest: unknown[]) => {
      const exchange: Exchange = { at: Date.now(), duration: 0, url: String(url), init }
      this.exchanges.push(exchange)
      const start = performance.now()
      try {
        const response = (await (fetch as (...args: unknown[]) => Promise<unknown>)(url, init, ...rest)) as Response
        exchange.response = response
        exchange.content = readCopy(response)
        return response
      } catch (error) {
        exchange.failure = error
        throw error
      } finally {
        exchange.duration = Math.round(performance.now() - start)
      }
    }) as unknown as WalletFetch

    this.crypto = {
      ...crypto,
      encryptJwe: async (encryptor, payload) => {
        const result = await crypto.encryptJwe(encryptor, payload)
        this.plaintexts.set(result.jwe, payload)
        return result
      },
      createDecryptionKey: async () => {
        const { publicJwk, decrypt } = await crypto.createDecryptionKey()
        return {
          publicJwk,
          decrypt: async (jwe) => {
            const plaintext = await decrypt(jwe)
            this.plaintexts.set(jwe, plaintext)
            return plaintext
          },
        }
      },
    }
  }

  /** For what the signer encrypted, which only it can decode. */
  readonly onEncrypted = (response: string, content: string): void => void this.plaintexts.set(response, content)

  /** What happened, without anything that must not be kept. */
  async describe(options: { received?: Received; returned?: Returned; error?: unknown }): Promise<{
    steps: LogStep[]
    party?: string
  }> {
    const contents = await Promise.all(this.exchanges.map(({ content }) => content && withTimeout(content)))
    const redactor = createRedactor()
    for (const [jwe, plaintext] of this.plaintexts) redactor.plaintexts.set(jwe, plaintext)
    const describe = () => this.steps(options, contents, redactor)
    // Once to find all that has to be hidden, as it can come up before the wallet knows that
    describe()
    const steps = describe()
    return { steps: limit(steps), party: partyOf(steps) }
  }

  /** The same as it was, with all secrets and data of the user. */
  async capture({ received, returned, error }: Parameters<Recorder['describe']>[0]): Promise<FullLog | undefined> {
    const contents = await Promise.all(this.exchanges.map(({ content }) => content && withTimeout(content)))
    const steps = this.exchanges.map((exchange, index) => captureExchange(exchange, contents[index]))
    if (received) {
      const at = this.exchanges[0]?.at ?? Date.now()
      const { protocol, origin, data } = 'protocol' in received ? received : {}
      steps.unshift({
        ...{ type: 'received', at },
        ...('input' in received ? { address: received.input } : { protocol, origin, data: data as LogValue }),
      })
    }
    if (returned) {
      const { protocol, data } = returned
      steps.push({ type: 'returned', at: Date.now(), protocol, data: data as LogValue })
    }
    if (error !== undefined) {
      const code = error instanceof WalletError ? error.code : undefined
      steps.push({ type: 'error', at: Date.now(), code, messages: allMessagesOf(error) })
    }
    return createFullLog(steps, this.plaintexts)
  }

  private steps(
    { received, returned, error }: Parameters<Recorder['describe']>[0],
    contents: (string | undefined)[],
    redactor: Redactor
  ): LogStep[] {
    const steps = this.exchanges.map((exchange, index) => describeExchange(exchange, contents[index], redactor))
    if (received) steps.unshift(describeReceived(received, this.exchanges[0]?.at ?? Date.now(), redactor))
    if (returned) {
      const { protocol, data } = returned
      const isIsoMdoc = protocol === 'org-iso-mdoc'
      steps.push({
        type: 'returned',
        at: Date.now(),
        protocol,
        data: isIsoMdoc
          ? describeIsoMdocResponse(this.plaintexts.get(String((data as { response?: unknown }).response)), redactor)
          : describeData(data as Record<string, unknown>, redactor),
      })
    }
    if (error !== undefined) steps.push({ at: Date.now(), ...describeError(error, redactor) })
    return steps
  }
}

/** The body for the log, while the wallet reads the original. */
async function readCopy(response: Response): Promise<string | undefined> {
  try {
    const { body } = response.clone()
    if (!body) return ''
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let content = ''
    let length = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return content + decoder.decode()
      length += value.length
      if (length > MAX_BODY_BYTES) {
        // Not awaited, as that waits for the wallet to be done with the original
        reader.cancel().catch(() => {})
        return undefined
      }
      content += decoder.decode(value, { stream: true })
    }
  } catch {
    return undefined
  }
}

async function withTimeout(content: Promise<string | undefined>): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), BODY_TIMEOUT_MS)
  })
  try {
    return await Promise.race([content, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function describeExchange(
  { at, duration, url, init, response, failure }: Exchange,
  content: string | undefined,
  redactor: Redactor
): LogStep {
  const target = URL.canParse(url) ? splitUrl(url, redactor) : { address: text(url, redactor) as string }
  const headers = new Headers(init?.headers)
  const sent = init?.body
  return {
    type: 'exchange',
    at,
    duration,
    method: init?.method ?? 'GET',
    url: target.address,
    query: target.query,
    request: {
      headers: describeHeaders(headers, redactor),
      body:
        typeof sent === 'string' || sent instanceof URLSearchParams
          ? body(
              String(sent),
              sent instanceof URLSearchParams
                ? 'application/x-www-form-urlencoded'
                : (headers.get('content-type') ?? undefined),
              redactor
            )
          : undefined,
    },
    ...(response && {
      status: response.status,
      response: {
        headers: describeHeaders(response.headers, redactor),
        body:
          content === undefined
            ? '[left out, as it is too large or could not be read]'
            : content === ''
              ? undefined
              : body(content, response.headers.get('content-type') ?? undefined, redactor),
      },
    }),
    ...(failure !== undefined && { failure: messagesOf(failure, redactor).join(': ') }),
  }
}

function captureExchange(
  { at, duration, url, init, response, failure }: Exchange,
  content: string | undefined
): LogStep {
  const sent = init?.body
  const headers = captureHeaders(new Headers(init?.headers))
  // As `fetch` does it
  if (sent instanceof URLSearchParams) headers['content-type'] ??= 'application/x-www-form-urlencoded;charset=UTF-8'
  return {
    ...{ type: 'exchange', at, duration, method: init?.method ?? 'GET', url },
    request: {
      headers,
      ...(sent !== undefined &&
        sent !== null && {
          body: typeof sent === 'string' || sent instanceof URLSearchParams ? String(sent) : '[not a text]',
        }),
    },
    ...(response && {
      status: response.status,
      ...(response.redirected && { redirectedTo: response.url }),
      response: {
        headers: captureHeaders(response.headers),
        ...(content !== '' && { body: content ?? '[left out, as it is too large or could not be read]' }),
      },
    }),
    ...(failure !== undefined && { failure: allMessagesOf(failure).join(': ') }),
  }
}

function describeReceived(received: Received, at: number, redactor: Redactor): LogStep {
  if ('protocol' in received) {
    const { protocol, data, origin } = received
    return {
      type: 'received',
      at,
      protocol: String(identifier(protocol, redactor)),
      origin: String(party(origin, redactor)),
      data: describeData(data, redactor),
    }
  }
  const { address, query } = splitUrl(received.input, redactor)
  return { type: 'received', at, address, data: query }
}

const describeError = (error: unknown, redactor: Redactor) => ({
  type: 'error' as const,
  code: error instanceof WalletError ? error.code : undefined,
  messages: messagesOf(error, redactor),
})

/** The message of an error, and those of its causes. */
function messagesOf(error: unknown, redactor: Redactor): string[] {
  const messages: string[] = []
  let current = error
  for (let count = 0; count < MAX_CAUSES && current !== undefined && current !== null; count++) {
    const message = String(text(messageOf(current), redactor))
    // Often the message of an error ends with that of its cause
    if (message && !messages.at(-1)?.endsWith(message)) messages.push(message)
    const invalid = invalidResponseOf(current)
    if (invalid) messages.push(String(text(invalid, redactor)))
    current = current instanceof Error ? current.cause : undefined
  }
  return messages
}

/** The same with all that is in them. But a failed query of the storage has what was to be saved, such as a new key. */
function allMessagesOf(error: unknown): string[] {
  const messages: string[] = []
  let current = error
  for (let count = 0; count < MAX_CAUSES && current !== undefined && current !== null; count++) {
    const isQuery = current instanceof Error && 'query' in current && 'params' in current
    messages.push(
      isQuery
        ? 'A query of the database failed'
        : current instanceof Error
          ? current.message || current.name
          : String(current)
    )
    const invalid = invalidResponseOf(current)
    if (invalid) messages.push(invalid)
    current = current instanceof Error ? current.cause : undefined
  }
  return messages
}

/** What is wrong with a credential response. The library only has it next to the response, and not as a cause. */
function invalidResponseOf(error: unknown): string | undefined {
  const { response } = error as { response?: Record<string, { issues?: ValidationIssue[] } | undefined> }
  const { issues } = response?.credentialResponseResult ?? response?.deferredCredentialResponseResult ?? {}
  return issues?.length ? validationErrorMessage('The credential response is not valid', issues) : undefined
}

/** The first line. What is below it can be all of the data that was wrong, unless it is a list of what is wrong with it. */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const [first = '', ...lines] = error.message.split('\n')
  const { issues } = error as { issues?: unknown }
  if (!Array.isArray(issues) || issues.length === 0) return first
  return [first, ...lines.filter((line) => /^\s*- /.test(line))].join('\n')
}

/** Whom the request is from, or else whom the wallet asked first. */
function partyOf(steps: LogStep[]): string | undefined {
  for (const step of steps) {
    if (step.type === 'received') {
      const data = isObject(step.data) ? step.data : {}
      const offer = isObject(data.credential_offer) ? data.credential_offer : data
      const name = offer.credential_issuer ?? data.client_id ?? (step.origin && `origin:${step.origin}`)
      if (typeof name === 'string') return name
    }
    if (step.type === 'exchange' && URL.canParse(step.url)) return new URL(step.url).origin
  }
  return undefined
}

/** The first and the last steps say the most. */
function limit(all: LogStep[]): LogStep[] {
  const steps = all.length > MAX_STEPS ? [...all.slice(0, MAX_STEPS / 2), ...all.slice(-MAX_STEPS / 2)] : all
  const budget = Math.min(MAX_STEP, MAX_PART / steps.length)
  return steps.map((step) => {
    if (step.type === 'exchange') {
      const { query, request, response } = step
      const fitted = (message: LogMessage): LogMessage => ({
        headers: fit(message.headers, budget / 8) as LogMessage['headers'],
        ...(message.body !== undefined && { body: fit(message.body, (budget * 5) / 16) }),
      })
      return {
        ...step,
        ...(query !== undefined && { query: fit(query, budget / 8) }),
        request: fitted(request),
        ...(response && { response: fitted(response) }),
      }
    }
    return 'data' in step && step.data !== undefined ? { ...step, data: fit(step.data, budget) } : step
  })
}

export interface RecordOptions<T> {
  /** Of the request or the history entry, which can depend on how it went. */
  id: string | ((result: T | undefined) => string)
  flow: LogFlow
  action: LogAction
  received?: Received
  /** Whether it is worth to keep something that worked. */
  keep?: (result: T) => boolean
  /** For actions that say what went wrong instead of throwing it. */
  errorOf?: (result: T) => unknown
  returned?: (result: T) => Returned | undefined
  /** The mistake that was made on purpose. When it fails, the error has it. */
  mistakeOf?: (result: T) => MistakeResult | undefined
  /** Keep only the last time that this was done for the id. */
  replace?: boolean
}

/** What an action talks to others with. */
export interface Parties {
  fetch: WalletFetch
  crypto: WalletCrypto
  onEncrypted?: (response: string, content: string) => void
}

/** Writes the log of a wallet, if it has one. Whatever goes wrong with that, the wallet goes on. */
export class FlowLog {
  private readonly log: ProtocolLog | undefined
  private readonly setup: string[] | undefined

  constructor(log: ProtocolLog | undefined, setup?: string[]) {
    this.log = log
    this.setup = setup
  }

  /** Runs one action. When it fails, the error gets the id of the log, so that the client can show it. */
  async record<T>(options: RecordOptions<T>, parties: Parties, action: (parties: Parties) => Promise<T>): Promise<T> {
    if (!this.log) return action(parties)
    const createdAt = Date.now()
    const recorder = new Recorder(parties)
    const save = async (result: T | undefined, error: unknown): Promise<string | undefined> => {
      const id = typeof options.id === 'string' ? options.id : options.id(result)
      const saved = await this.quietly(async (log) => {
        const returned = result === undefined ? undefined : options.returned?.(result)
        const happened = { received: options.received, returned, error }
        const { steps, party } = await recorder.describe(happened)
        // The other one is still worth to have without it
        const full = log.keepsAll ? await recorder.capture(happened).catch(() => undefined) : undefined
        const { flow, action, mistakeOf } = options
        const mistake = error instanceof WalletError ? error.mistake : result && mistakeOf?.(result)
        const part = { createdAt, flow, action, party, setup: this.setup, ...(mistake && { mistake }), steps }
        await log.add(id, part, { replace: options.replace, ...(full && { full }) })
      })
      return saved ? id : undefined
    }

    let result: T
    try {
      result = await action(recorder)
    } catch (error) {
      const id = await save(undefined, error)
      if (error instanceof WalletError) error.logId = id
      throw error
    }
    if (options.keep?.(result) ?? true) await save(result, options.errorOf?.(result))
    return result
  }

  async copy(from: string, to: string): Promise<void> {
    await this.quietly((log) => log.copy(from, to))
  }

  async delete(id: string): Promise<void> {
    await this.quietly((log) => log.delete(id))
  }

  private async quietly(action: (log: ProtocolLog) => Promise<void>): Promise<boolean> {
    if (!this.log) return false
    try {
      await action(this.log)
      return true
    } catch (error) {
      // Without the message, as that of a failed query has what was to be saved
      console.warn(`The protocol log could not be changed: ${error instanceof Error ? error.name : 'unknown error'}`)
      return false
    }
  }
}
