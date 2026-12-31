/**
 * What the server and the clients send to Sentry when something breaks. Requests, tokens and claims must never get there,
 * and errors can have all of them in their text. So this removes them before anything is sent. It has no dependency on
 * Sentry, as the app needs another version of it than the rest.
 */

const REMOVED = '[removed]'

/** Removes what can be personal or secret from a text, such as the message of an error. */
export function scrubText(text: string): string {
  return (
    text
      // Drizzle puts the values of a failed query into the message, and those are whole credentials
      .replace(/^params: [\s\S]*/m, `params: ${REMOVED}`)
      // The parser quotes what it could not read
      .replace(/(?:\.\.\.)?"[\s\S]*(?= is not valid JSON)/, REMOVED)
      .replace(/[?#][\w.~%[\]-]+=[^\s"'<>)]*/g, `?${REMOVED}`)
      .replace(/[^\s@"'<>/]+@[^\s@"'<>/]+\.\w+/g, REMOVED)
      // Quoted text is often a value. Names in the code and the database have no spaces
      .replace(/"[^"]*"/g, (quoted) => (/[^\w.$/-]/.test(quoted.slice(1, -1)) ? `"${REMOVED}"` : quoted))
      // JWTs and SD-JWTs, with their disclosures
      .replace(/\beyJ[\w.~+/=-]*/g, REMOVED)
      // Other tokens, keys, ids and images. They have a digit, unlike long names in the code
      .replace(/(?=[A-Za-z_+=-]*\d)[\w+=-]{24,}/g, REMOVED)
  )
}

/** The part of the address of a file or a page that is safe: `/callback` has the code of the issuer behind it. */
const scrubUrl = (url: string) => url.replace(/[?#][\s\S]*/, '')

interface Breadcrumb {
  type?: string
  category?: string
  level?: unknown
  timestamp?: number
  message?: string
  data?: Record<string, unknown>
}

/** What happened before the error. Only requests and changes of the page, without texts: a click or a log can have claims. */
export function scrubBreadcrumb<T extends Breadcrumb>(breadcrumb: T): T | null {
  const { type, category, level, timestamp, data = {} } = breadcrumb
  if (!/^(fetch|xhr|http|navigation|app\.lifecycle|ui\.lifecycle)$/.test(category ?? '')) return null
  const kept: Record<string, unknown> = {}
  for (const key of ['method', 'status_code', 'state', 'screen']) if (key in data) kept[key] = data[key]
  for (const key of ['url', 'from', 'to']) if (typeof data[key] === 'string') kept[key] = scrubText(scrubUrl(data[key]))
  return { type, category, level, timestamp, data: kept } as T
}

/** The details of a span. The SQL has no values in it. */
function scrubAttributes(attributes: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (/^db\.(query\.text|query\.summary|statement)$/.test(key)) attributes[key] = scrubText(String(value))
    else if (/query|fragment|param|cookie|header|body|user|address|element|selector/i.test(key)) delete attributes[key]
    else if (typeof value === 'string') attributes[key] = scrubText(/url|target/i.test(key) ? scrubUrl(value) : value)
  }
}

/** The fields have other names in version 10, which the app uses, than in version 11. */
interface Span {
  name?: string
  description?: string
  attributes?: Record<string, unknown>
  data?: Record<string, unknown>
}

/** Removes everything from a span but what was slow. */
export function scrubSpan<T extends Span>(span: T): T {
  if (span.name) span.name = scrubText(scrubUrl(span.name))
  if (span.description) span.description = scrubText(scrubUrl(span.description))
  scrubAttributes(span.attributes ?? {})
  // The server only knows the method. Without ids in the path, the same requests are counted together
  const path = span.attributes?.['url.path']
  if (span.attributes && path && /^[A-Z]+$/.test(span.name ?? '')) {
    span.name = `${span.name} ${path}`
    span.attributes['sentry.segment.name'] = span.name
  }
  scrubAttributes(span.data ?? {})
  return span
}

interface Event {
  message?: string
  logentry?: { message?: string; params?: unknown }
  transaction?: string
  user?: unknown
  extra?: unknown
  server_name?: string
  sdk?: { settings?: { infer_ip?: 'auto' | 'never' } }
  request?: { method?: string; url?: string }
  contexts?: Record<string, Record<string, unknown> | undefined>
  breadcrumbs?: Breadcrumb[]
  exception?: { values?: { value?: string; stacktrace?: { frames?: Frame[] } }[] }
}
interface Frame {
  filename?: string
  abs_path?: string
  vars?: unknown
}

const CONTEXTS = [
  'app',
  'browser',
  'cloud_resource',
  'device',
  'os',
  'react',
  'react_native_context',
  'runtime',
  'trace',
]

/** Removes everything from a report that is not needed to find the mistake in the code. */
export function scrubEvent<T extends Event>(event: T): T {
  // They can have anything in them
  delete event.user
  delete event.extra
  delete event.server_name
  // Otherwise Sentry looks up the city of the address that the report comes from
  event.sdk = { ...event.sdk, settings: { ...event.sdk?.settings, infer_ip: 'never' } }
  if (event.message) event.message = scrubText(event.message)
  if (event.logentry) event.logentry = { message: scrubText(event.logentry.message ?? '') }
  if (event.transaction) event.transaction = scrubUrl(event.transaction)
  if (event.request) {
    const { method, url } = event.request
    event.request = { method, url: url && scrubUrl(url) }
  }
  if (event.contexts) {
    event.contexts = Object.fromEntries(Object.entries(event.contexts).filter(([name]) => CONTEXTS.includes(name)))
    // Many people name their phone after themselves
    delete event.contexts.device?.name
    delete event.contexts.device?.id
    scrubAttributes((event.contexts.trace?.data ?? {}) as Record<string, unknown>)
  }
  event.breadcrumbs = event.breadcrumbs?.flatMap((breadcrumb) => scrubBreadcrumb(breadcrumb) ?? [])
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrubText(exception.value)
    for (const frame of exception.stacktrace?.frames ?? []) {
      delete frame.vars
      if (frame.filename) frame.filename = scrubUrl(frame.filename)
      if (frame.abs_path) frame.abs_path = scrubUrl(frame.abs_path)
    }
  }
  return event
}

/**
 * Whether an error is a mistake in the code. TanStack Query catches all errors to show them, also those that are no mistake:
 * without a connection, when the user cancels, or when the server refuses something.
 */
export const isMistake = (error: unknown): error is Error =>
  [TypeError, ReferenceError, RangeError, SyntaxError].some((type) => error instanceof type) &&
  // Browsers and React Native throw a TypeError without a connection
  !/fetch|network|load failed/i.test((error as Error).message)

/** For `init` of every part. Errors and a part of the traces are reported, but no recordings and no logs. */
export const MONITORING_OPTIONS = {
  beforeSend: <T extends Event>(event: T): T => scrubEvent(event),
  beforeSendTransaction: <T extends Event>(event: T): T => scrubEvent(event),
  beforeSendSpan: <T extends Span>(span: T): T => scrubSpan(span),
  /** One of ten, which is enough to see what is slow. */
  tracesSampleRate: 0.1,
  beforeBreadcrumb: <T extends Breadcrumb>(breadcrumb: T): T | null => scrubBreadcrumb(breadcrumb),
  // Otherwise issuers and verifiers get headers of Sentry with every request
  tracePropagationTargets: [] as string[],
  // `beforeSend` removes these too. But Sentry collects most of them by default, so they are off from the start
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    stackFrameVariables: false,
  },
}
