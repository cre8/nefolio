/**
 * What the protocol log may keep. Everything is hidden unless a rule says that it can be shown, so a field that nobody
 * thought of is hidden too. `protocol-fields.ts` has the rules for the messages of the protocols.
 */

export type LogValue = string | number | boolean | null | LogValue[] | { [name: string]: LogValue }

/** Turns a value into what is kept of it. */
export type Rule = (value: unknown, redactor: Redactor) => LogValue

export const HIDDEN = '[hidden]'

const MAX_TEXT = 500
const MAX_NAME = 200
const MAX_ADDRESS = 1000
const MAX_ENTRIES = 100
const MAX_DEPTH = 12
const MAX_WORDS = 2000
/** How much of a text is looked at. */
const MAX_INPUT = 1000
/** A short secret, such as a transaction code, can be part of a word or a number that has nothing to do with it. */
const MIN_UNIQUE = 8
/**
 * How many comparisons with secrets one action may take, so that a party can't keep the server busy with a message that is
 * made for it. Real ones need less than a tenth. It is counted, as the clock of Cloudflare stands still in a computation.
 */
const MAX_WORK = 20_000_000
/** What a word costs when the pattern for all of them is created again. */
const PATTERN_WORK = 50

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const JWT = /\beyJ[\w.~+/=-]*/g

/**
 * Whether a text has a part that looks like a token, an id or a key instead of words. Those switch between letters, digits
 * and cases much more often than names do.
 */
export function looksRandom(text: string): boolean {
  if (UUID.test(text)) return true
  return text.split(/[^\w.~+=-]+/).some((word) => {
    const pieces = word.split(/[-_.~+=]+/)
    if (pieces.some(isRandomPiece)) return true
    // A token can have these separators in it, so that each piece is short
    const joined = pieces.join('')
    const isMixed = joined.length >= 14 && /[a-z]/.test(joined) && /[A-Z]/.test(joined)
    const hasDigit = /\d/.test(joined)
    if (!isMixed && !(hasDigit && joined.length >= 20)) return false
    return joined.length / runsOf(joined) < (isMixed && hasDigit ? 3.5 : 2.5)
  })
}

/** How often a text switches between words and numbers. `givenName2` has three. */
const runsOf = (text: string) => text.match(/[A-Z]?[a-z]+|[A-Z]+|\d+|[^A-Za-z\d]+/g)?.length ?? 1

function isRandomPiece(piece: string): boolean {
  const { length } = piece
  if (/^\d+$/.test(piece)) return length >= 9
  if (/^[\da-f]+$/i.test(piece) && /\d/.test(piece)) return length >= 16 || (length >= 8 && runsOf(piece) >= 4)
  const runs = runsOf(piece)
  if (/\d/.test(piece)) {
    return length >= 40 || (length / runs < 5 && ((length >= 8 && runs >= 4) || (length >= 16 && runs >= 3)))
  }
  return length >= 16 && (length / runs < 3 || length >= 40)
}

/**
 * Hides the secrets and the values of claims of one action. It also remembers them, as a party can repeat them in the text
 * of an error or in a URL. So everything is redacted twice, and only the second result is used.
 */
export class Redactor {
  /** What was encrypted or decrypted, by the JWE. */
  readonly plaintexts = new Map<string, string>()
  private readonly secrets = new Set<string>()
  private readonly words = new Set<string>()
  private patterns: RegExp[] | undefined
  private depth = 0
  private work = 0
  /** The rule for a parameter of a URL. */
  readonly parameter: (name: string) => Rule

  constructor(parameter: Redactor['parameter']) {
    this.parameter = parameter
  }

  /** Hides a value that must not be known, wherever it comes up. */
  hideSecret(value: unknown): void {
    if (typeof value === 'object' && value !== null) for (const child of Object.values(value)) this.hideSecret(child)
    else if (typeof value === 'string' && value.length >= MIN_UNIQUE) {
      if (this.secrets.size < MAX_WORDS) this.secrets.add(value)
    } else this.hideWord(value)
  }

  /** Hides a value in texts, where it is a word of its own. */
  hideWord(value: unknown): void {
    if (typeof value !== 'string' && typeof value !== 'number') return
    const word = String(value).trim()
    if (word.length < 2 || word.length > 1000 || this.words.size >= MAX_WORDS || this.words.has(word)) return
    this.words.add(word)
    this.patterns = undefined
  }

  /** Runs a rule for a part of a value. A value that is nested too deep is hidden. */
  nested(action: () => LogValue): LogValue {
    if (this.depth >= MAX_DEPTH) return HIDDEN
    this.depth++
    try {
      return action()
    } finally {
      this.depth--
    }
  }

  /** Once it is used up, all texts are hidden. */
  private canSpend(work: number): boolean {
    this.work += work
    return this.work <= MAX_WORK
  }

  withoutSecrets(text: string): string {
    if (!this.canSpend(this.secrets.size)) return HIDDEN
    let result = text
    for (const secret of this.secrets) result = result.replaceAll(secret, HIDDEN)
    return result
  }

  withoutWords(text: string): string {
    if (!this.patterns && !this.canSpend(this.words.size * PATTERN_WORK)) return HIDDEN
    const words = [...this.words]
    // The code of a country can also be a word, such as `IT`
    this.patterns ??= [
      ...anyOf(
        words.filter(({ length }) => length < 4),
        'gu'
      ),
      ...anyOf(
        words.filter(({ length }) => length >= 4),
        'giu'
      ),
    ]
    return this.patterns.reduce((result, pattern) => result.replace(pattern, HIDDEN), text)
  }
}

/** Finds these words, but not as a part of a longer one. */
function anyOf(words: string[], flags: string): RegExp[] {
  if (words.length === 0) return []
  const escaped = words.sort((a, b) => b.length - a.length).map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
  return [new RegExp(`(?<![\\p{L}\\p{N}])(?:${escaped.join('|')})(?![\\p{L}\\p{N}])`, flags)]
}

const shorten = (text: string, length: number) => (text.length > length ? `${text.slice(0, length)}…` : text)

/** Something that is never kept. */
export const secret: Rule = (value, redactor) => {
  redactor.hideSecret(value)
  return value === null || value === undefined ? null : HIDDEN
}

/** The names of what is in a value. All that isn't known gets this. */
export const names: Rule = (value, redactor) => hideValues(value, redactor, () => {})

/** The same for the data of the user, which is then also hidden in texts. */
export const claims: Rule = (value, redactor) => hideValues(value, redactor, (leaf) => redactor.hideWord(leaf))

function hideValues(value: unknown, redactor: Redactor, onLeaf: (value: unknown) => void): LogValue {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object') {
    onLeaf(value)
    return HIDDEN
  }
  return redactor.nested(() => {
    if (!Array.isArray(value)) {
      return mapEntries(value, redactor, (child) => hideValues(child, redactor, onLeaf))
    }
    const entries = value.map((child) => hideValues(child, redactor, onLeaf))
    // How many there are can tell something as well
    return entries.every((entry) => typeof entry !== 'object') ? [HIDDEN] : entries.slice(0, MAX_ENTRIES)
  })
}

function mapEntries(value: object, redactor: Redactor, map: (child: unknown, name: string) => LogValue): LogValue {
  const entries = Object.entries(value).filter(([, child]) => child !== undefined)
  const kept = entries.slice(0, MAX_ENTRIES).map(([name, child]) => [nameOf(name, redactor), map(child, name)])
  if (entries.length > MAX_ENTRIES) kept.push(['…', `${entries.length - MAX_ENTRIES} more`])
  return Object.fromEntries(kept)
}

/** The name of a claim or a field. */
export function nameOf(name: unknown, redactor: Redactor): string {
  const original = String(name)
  if (original.length > MAX_NAME) return HIDDEN
  const text = redactor.withoutSecrets(original)
  return looksRandom(text) ? HIDDEN : text
}

/** Something from a short list of values, such as a format or the code of an error, or the name of something public. */
export const id: Rule = (value, redactor) => {
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  return typeof value === 'string' ? nameOf(value, redactor) : names(value, redactor)
}

/** Something that looks random but is known to everyone, such as a public key or a nonce. */
export const shown: Rule = (value, redactor) => {
  if (typeof value === 'number') return value
  // A nonce can also be an encrypted or signed token, with anything in it
  if (typeof value !== 'string' || value.length > MAX_NAME * 4 || /^eyJ/.test(value)) return names(value, redactor)
  return redactor.withoutSecrets(value)
}

/** A sentence, that whoever wrote it can have put anything into. */
export const text: Rule = (value, redactor) => {
  if (typeof value !== 'string') return id(value, redactor)
  return publicText(redactor.withoutWords(value), redactor)
}

/** The same for what isn't about the user, but can have the same word in it: `DE` is also in the name of an authority. */
export const publicText: Rule = (value, redactor) => {
  if (typeof value !== 'string') return id(value, redactor)
  const complete = redactor.withoutSecrets(value)
  // Without the last word, as it could be a part of something that is no longer recognized
  const start = complete.length > MAX_INPUT ? complete.slice(0, MAX_INPUT).replace(/\S*$/, '') : complete
  const result = start
    // Parsers quote what they could not read
    .replace(/(?:\.\.\.)?"[\s\S]*(?= is not valid JSON)/, HIDDEN)
    .replace(/[a-z][\w+.-]*:\/\/[^\s"'<>)]+/gi, (link) => redactUrl(link, redactor))
    .replace(JWT, HIDDEN)
    .replace(/[^\s@"'<>/]+@[^\s@"'<>/]+\.\w+/g, HIDDEN)
    .replace(/[\w+/=~.-]{8,}/g, (word) => (looksRandom(word) ? HIDDEN : word))
  return shorten(result, MAX_TEXT)
}

/** A URL without what identifies someone in it. */
export const url: Rule = (value, redactor) => {
  if (typeof value !== 'string') return names(value, redactor)
  return redactUrl(value, redactor)
}

/** What a party is called by a protocol: a URL, or a client identifier with a prefix. */
export const party: Rule = (value, redactor) => {
  if (Array.isArray(value)) return list(party)(value, redactor)
  if (typeof value !== 'string') return names(value, redactor)
  // The hash of a certificate
  if (/^x509_hash:[\w-]{43}$/.test(value)) return redactor.withoutSecrets(value)
  const [, prefix = '', rest = ''] = /^((?:redirect_uri|origin|decentralized_identifier):)?([\s\S]*)$/.exec(value) ?? []
  return prefix + redactUrl(rest, redactor)
}

export const queryOf = (params: URLSearchParams, redactor: Redactor): LogValue =>
  mapEntries(Object.fromEntries(params), redactor, (value, name) => redactor.parameter(name)(value, redactor))

function redactUrl(value: string, redactor: Redactor): string {
  if (/^data:/i.test(value)) return '[data URL]'
  if (!URL.canParse(value)) return nameOf(value, redactor)
  // A URL can have another one in a parameter, and so on
  return String(redactor.nested(() => joinUrl(value, redactor)))
}

function joinUrl(value: string, redactor: Redactor): string {
  const { address, query } = splitUrl(value, redactor)
  if (typeof query !== 'object' || query === null) return address
  const params = Object.entries(query).map(
    ([name, value]) => `${name}=${typeof value === 'object' ? HIDDEN : String(value)}`
  )
  return `${address}?${params.join('&')}`
}

/** The address, and what is behind the `?` or `#` of it. */
export function splitUrl(value: string, redactor: Redactor): { address: string; query?: LogValue } {
  const parsed = new URL(value)
  const { protocol, host, pathname, search, hash } = parsed
  const hierarchical = /^[a-z][\w+.-]*:\/\//i.test(value)
  // A slash at the end can be what makes an identifier wrong, so it is kept as it was sent
  const path = pathname === '/' && !/\/$/.test(value.split(/[?#]/)[0] ?? '') ? '' : pathname
  const separator = hierarchical ? '/' : ':'
  const address = `${protocol}${hierarchical ? '//' : ''}${host}${path
    .split(separator)
    .map((segment, index, segments) => (segments[index - 1] === 'request_uri' ? HIDDEN : segmentOf(segment, redactor)))
    .join(separator)}`
  // Some servers answer in the fragment
  const params = new URLSearchParams(search || (hash.includes('=') ? hash.slice(1) : ''))
  const shownAddress = shorten(redactor.withoutSecrets(address), MAX_ADDRESS)
  if (params.size > 0) return { address: shownAddress, query: queryOf(params, redactor) }
  return { address: hash.length > 1 ? `${shownAddress}#${HIDDEN}` : shownAddress }
}

function segmentOf(segment: string, redactor: Redactor): string {
  let decoded = segment
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    // It stays as it is
  }
  const isHidden =
    looksRandom(decoded) ||
    /@|^\d{6,}$/.test(decoded) ||
    redactor.withoutWords(redactor.withoutSecrets(decoded)) !== decoded
  return isHidden ? HIDDEN : shorten(segment, MAX_NAME)
}

export const list =
  (rule: Rule): Rule =>
  (value, redactor) =>
    redactor.nested(() => {
      if (!Array.isArray(value)) return rule(value, redactor)
      const entries = value.slice(0, MAX_ENTRIES).map((entry) => rule(entry, redactor))
      return value.length > MAX_ENTRIES ? [...entries, `… ${value.length - MAX_ENTRIES} more`] : entries
    })

/** An object with names that the party chose. */
export const record =
  (rule: Rule): Rule =>
  (value, redactor) =>
    isObject(value)
      ? redactor.nested(() => mapEntries(value, redactor, (child) => rule(child, redactor)))
      : names(value, redactor)

/** An object with known fields. The rule for all others hides at least their values. */
export const fields =
  (rules: Record<string, Rule>, others: typeof names = names): Rule =>
  (value, redactor) =>
    isObject(value)
      ? redactor.nested(() =>
          mapEntries(value, redactor, (child, name) =>
            (Object.hasOwn(rules, name) ? (rules[name] ?? others) : others)(child, redactor)
          )
        )
      : names(value, redactor)

/** The same rule for several names, with spaces between them. */
export const all = (rule: Rule, fieldNames: string): Record<string, Rule> =>
  Object.fromEntries(fieldNames.split(/\s+/).map((name) => [name, rule]))

/** Parameters of a form or a URL can have JSON in them. */
export const json =
  (rule: Rule): Rule =>
  (value, redactor) => {
    if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return rule(value, redactor)
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      return '[hidden, not valid JSON]'
    }
    return rule(parsed, redactor)
  }

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Cuts a value until it fits into `budget` characters of JSON. The largest parts go first. */
export function fit(value: LogValue, budget: number): LogValue {
  const { length } = JSON.stringify(value)
  if (length <= budget) return value
  const leftOut = `[left out, ${length} characters]`
  if (typeof value !== 'object' || value === null || budget < 200) return leftOut

  const entries: [string, LogValue][] = Object.entries(value)
  const sizes = entries.map(([name, child]) => name.length + 4 + JSON.stringify(child).length)
  const order = entries.map((_, index) => index).sort((a, b) => (sizes[a] ?? 0) - (sizes[b] ?? 0))
  const kept = [...entries]
  let left = budget - 2
  for (const [position, index] of order.entries()) {
    const [name, child] = entries[index] as [string, LogValue]
    const share = left / (order.length - position)
    const fitted = fit(child, Math.max(0, share - name.length - 4))
    kept[index] = [name, fitted]
    left -= name.length + 4 + JSON.stringify(fitted).length
  }
  return Array.isArray(value) ? kept.map(([, child]) => child) : Object.fromEntries(kept)
}
