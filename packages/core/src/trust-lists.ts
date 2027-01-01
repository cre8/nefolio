import { decodeJades, verifyJades } from '@owf/eudi-jades'
import { getNotifiedTrustedEntities, LOTE_TYPES, LoteProfile, validateLoteProfile } from '@owf/eudi-lote'
import { base64, base64url, bytesToString, hex } from '@owf/identity-common'
import { type Certificate, parseCertificate } from '@owf/x509'
import { createVerifyJws, type WalletFetch } from './callbacks.ts'
import { findTrustPath } from './certificate-chain.ts'
import { limitedFetch } from './limited-fetch.ts'
import { createRevocationCheck } from './revocation.ts'
import type { TrustPolicy, TrustResult, TrustRole, WalletCrypto } from './types.ts'
import type { KeptStatusList } from './validity.ts'

const ROLES: Record<string, TrustRole> = {
  [LOTE_TYPES.EuPidProvidersList]: 'pid',
  [LOTE_TYPES.EuPubEaaProvidersList]: 'attestation',
  [LOTE_TYPES.EuEaaProvidersList]: 'attestation',
  [LOTE_TYPES.MdlProvidersList]: 'attestation',
  [LOTE_TYPES.EuWrpacProvidersList]: 'access',
  [LOTE_TYPES.EuWrprcProvidersList]: 'registration',
}
const PROFILES = [
  LoteProfile.EuPidProvidersList,
  LoteProfile.EuPubEaaProvidersList,
  LoteProfile.EuEaaProvidersList,
  LoteProfile.MdlProvidersList,
  LoteProfile.EuWrpacProvidersList,
  LoteProfile.EuWrprcProvidersList,
]
export const ROLE_NAMES: Record<TrustRole, string> = {
  pid: 'PID providers',
  attestation: 'attestation providers',
  access: 'access certificate authorities',
  registration: 'registrars',
}

/** A source that is not a list, but the certificate of an authority: `access=https://ca.example/root.pem`. */
const CERTIFICATE_SOURCE = /^(pid|attestation|access|registration)=(.+)$/

/** The end of a source that says who has to have signed it: `#sha256=<fingerprint>`, or several with commas in between. */
const SIGNER_FRAGMENT = /^sha256=(.+)$/

const MINUTE_MS = 60 * 1000
const REFRESH_MS = 6 * 60 * MINUTE_MS
const RETRY_MS = 5 * MINUTE_MS
/** Those of the European Commission have less than 100 KB, but one can have the authorities of all countries. */
const MAX_LIST_BYTES = 10 * 1024 * 1024
/** Anyone with a wallet can choose these, and the server keeps them. */
const MAX_OWN_LIST_BYTES = 512 * 1024
/** Each of them is read for every party that is checked, and the signature of the party can have to be tried with each. */
const MAX_OWN_ANCHORS = 100
/** A CRL is parsed for every check, which takes about a millisecond per KB, and the user decides what is in it. */
const MAX_OWN_CRL_BYTES = 32 * 1024
/** Of the lists that a verifier names in one request. The user waits for them. */
const MAX_NAMED_LISTS = 5
const NAMED_LISTS_TIMEOUT_MS = 10_000
/** A name is kept with each certificate of an entity. */
const MAX_NAME_LENGTH = 300

export interface TrustList {
  role: TrustRole
  operator: string
  territory?: string
  nextUpdate: string
  anchors: TrustAnchor[]
}

export interface TrustAnchor {
  /** The trusted entity, such as a PID provider or a certificate authority. */
  name: string
  /** Base64 encoded DER. */
  certificate: string
}

/** What is known about a configured trust list. */
export interface TrustListState {
  url: string
  /** When it was last fetched, or tried to. */
  checkedAt: number
  /** The last version that could be fetched. */
  list?: TrustList
  /** Why it could not be fetched. */
  error?: string
  /** Certificate revocation lists are kept in the same place. This is one, as base64 encoded DER, and `url` its key. */
  crl?: string
  /** So are the status lists of credentials. */
  statusList?: KeptStatusList
}

/** Keeps the trust lists, as they are too large and too slow to fetch with every request. */
export interface TrustListCache {
  get(url: string): Promise<TrustListState | undefined>
  put(state: TrustListState): Promise<void>
}

/**
 * The role and URL of a source, which has no role when it is a trust list. `signers` are the SHA-256 fingerprints (hex)
 * of the certificates that can sign the list, or that the certificate of an authority has to be.
 */
export function parseTrustSource(source: string): { role?: TrustRole; url: string; signers?: string[] } {
  const [address = '', ...fragments] = source.split('#')
  const [, role, url] = CERTIFICATE_SOURCE.exec(address) ?? []
  const parsed = role && url ? { role: role as TrustRole, url } : { url: address }
  if (fragments.length === 0) return parsed

  // A typo must not lead to a list that is trusted no matter who signed it
  const [, fingerprints] = SIGNER_FRAGMENT.exec(fragments.join('#')) ?? []
  if (!fingerprints) throw new Error(`Expected '#sha256=<fingerprint>' after the URL: ${source}`)
  return { ...parsed, signers: fingerprints.split(',').map(readFingerprint) }
}

/** Hex, also with the colons that OpenSSL puts in between, or base64url. */
function readFingerprint(fingerprint: string): string {
  const digits = fingerprint.replaceAll(':', '').toLowerCase()
  if (/^[0-9a-f]{64}$/.test(digits)) return digits
  if (/^[\w-]{43}=?$/.test(fingerprint)) return hex.encode(base64url.decode(fingerprint.replace('=', '')))
  throw new Error(`Not a SHA-256 fingerprint: ${fingerprint}`)
}

const fingerprintOf = async ({ der }: Certificate, crypto: WalletCrypto) =>
  hex.encode(await crypto.hash(new Uint8Array(der).buffer, 'sha-256'))

/**
 * Trusts the parties on Lists of Trusted Entities (ETSI TS 119 602), unless their certificate was revoked. The signature
 * of a list is verified, but whose it is only when the source says who to expect. Otherwise whoever serves the URL
 * decides who is trusted. Parties for testing are often on no list, so a source can also be the certificate of an
 * authority, see `parseTrustSource`.
 */
export class TrustLists implements TrustPolicy {
  private readonly options: {
    urls: string[]
    /** Those of `urls` that the user of the wallet chose. The reason for trusting someone says so. */
    own?: string[]
    /** Those of `own` that the operator of the server knows, so their CRLs can be as large as those of the server. */
    known?: string[]
    cache: TrustListCache
    fetch: WalletFetch
    crypto: WalletCrypto
  }

  private readonly checkRevocation: ReturnType<typeof createRevocationCheck>

  constructor(options: TrustLists['options']) {
    this.options = options
    this.checkRevocation = createRevocationCheck(options)
  }

  async evaluate({ role, x5c }: Parameters<TrustPolicy['evaluate']>[0]): Promise<TrustResult> {
    if (!x5c?.length) return { trusted: false, reason: 'It does not identify itself with a certificate' }

    let states = await this.states()
    let found = await this.find(role, x5c, states)
    if (!found) {
      // It may have been added since the lists were fetched
      const before = states
      states = await this.states(MINUTE_MS)
      const isNew = states.some(({ checkedAt }, index) => checkedAt !== before[index]?.checkedAt)
      if (isNew) found = await this.find(role, x5c, states)
    }
    if (!found) return { trusted: false, reason: whyNotFound(role, states) }

    const { url, list, anchor, path } = found
    const isLimited = this.isOwn(url) && !this.options.known?.includes(url)
    const { revoked, unchecked } = await this.checkRevocation(path, isLimited ? MAX_OWN_CRL_BYTES : undefined)
    if (revoked) return { trusted: false, reason: revoked }
    const whose = this.isOwn(url) ? 'your own' : 'the'
    const reason = `On ${whose} trust list of ${ROLE_NAMES[role]} by ${list.operator}, through ${anchor.name}`
    const { organizationName, commonName } = parseCertificate(x5c[0] as string).subject
    return {
      trusted: true,
      reason: unchecked ? `${reason}. ${unchecked}` : reason,
      name: organizationName ?? commonName,
    }
  }

  createListCheck(): ReturnType<NonNullable<TrustPolicy['createListCheck']>> {
    const { crypto } = this.options
    const signal = AbortSignal.timeout(NAMED_LISTS_TIMEOUT_MS)
    /** Each with what is known about the issuers, as a request can ask for the same many times. */
    const lists = new Map<string, { list: Promise<TrustList | undefined>; issuers: Map<string, Promise<boolean>> }>()
    const load = (url: string) =>
      this.load(this.findPinned(url) ?? url, signal).catch((error) => {
        const message = error instanceof Error ? error.message : error
        console.warn(`Could not load the trust list ${url} of a verifier: ${message}`)
        return undefined
      })

    const find = async (list: Promise<TrustList | undefined>, x5c: string[]) => {
      const { anchors = [] } = (await list) ?? {}
      return (await findTrustPath({ x5c, anchors, crypto }).catch(() => undefined)) !== undefined
    }

    return async ({ url, x5c }) => {
      if (!lists.has(url) && lists.size >= MAX_NAMED_LISTS) return false
      const { list, issuers } = lists.get(url) ?? { list: load(url), issuers: new Map() }
      lists.set(url, { list, issuers })
      const issuer = x5c.join()
      const found = issuers.get(issuer) ?? find(list, x5c)
      issuers.set(issuer, found)
      return found
    }
  }

  private isOwn(source: string): boolean {
    return this.options.own?.includes(source) ?? false
  }

  /** The configured source for a list that a verifier names, when it says who has to have signed the list. */
  private findPinned(url: string): string | undefined {
    const [address = ''] = url.split('#')
    if (!URL.canParse(address)) return undefined
    return this.options.urls.find((source) => {
      const { role, url: configured, signers } = parseTrustSource(source)
      return !role && signers && new URL(configured).href === new URL(address).href
    })
  }

  private async find(role: TrustRole, x5c: string[], states: TrustListState[]) {
    for (const { url, list } of states) {
      if (list?.role !== role) continue
      const found = await findTrustPath({ x5c, anchors: list.anchors, crypto: this.options.crypto }).catch(
        () => undefined
      )
      if (found) return { url, list, ...found }
    }
    return undefined
  }

  /** The configured lists, fetched when they are due. A list is no longer used once its next update is overdue. */
  async states(maxAge = REFRESH_MS): Promise<TrustListState[]> {
    return Promise.all(
      this.options.urls.map(async (url) => {
        const { list, ...state } = await this.refresh(url, maxAge)
        return list && Date.parse(list.nextUpdate) < Date.now()
          ? { ...state, error: state.error ?? 'The trust list is expired' }
          : { ...state, list }
      })
    )
  }

  /** Fetches the lists again before they are due, when a user asks for it. At most once a minute, as all users share them. */
  async check(): Promise<TrustListState[]> {
    return this.states(MINUTE_MS)
  }

  private async refresh(url: string, maxAge: number): Promise<TrustListState> {
    const { cache } = this.options
    const cached = await cache.get(url)
    const due = cached?.error ? Math.min(maxAge, RETRY_MS) : maxAge
    if (cached && Date.now() - cached.checkedAt < due) return cached

    const state: TrustListState = { url, checkedAt: Date.now(), list: cached?.list }
    try {
      state.list = await this.load(url)
    } catch (error) {
      state.error = error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)
      // All that `fetch` says
      if (state.error === 'fetch failed') state.error = 'The server could not be reached'
      // The user sees it in the settings. The address is theirs, and can have a secret
      if (!this.isOwn(url)) console.warn(`Could not load the trust list ${url}: ${state.error}`)
    }
    await cache.put(state)
    return state
  }

  private async load(source: string, signal?: AbortSignal): Promise<TrustList> {
    const { role, url, signers } = parseTrustSource(source)
    const headers = { Accept: 'application/jwt, */*;q=0.5' }
    // Those of the operator can be larger than what a user or a verifier chose
    const isLimited = this.isOwn(source) || !this.options.urls.includes(source)
    const maxBytes = isLimited ? MAX_OWN_LIST_BYTES : MAX_LIST_BYTES
    const response = await limitedFetch(this.options.fetch, url, { headers, signal }, maxBytes)
    if (!response.ok) throw new Error(`The server returned status ${response.status}`)
    const text = (await response.text()).trim()
    const { crypto } = this.options
    const list = role
      ? await readAuthorities({ pem: text, role, operator: new URL(url).host, signers, crypto })
      : await readTrustList(text, crypto, signers)
    // It can be larger than what was loaded, as each certificate has the name of its entity
    if (JSON.stringify(list).length > maxBytes) throw new Error(`The trust list has more than ${maxBytes / 1024} KB`)
    if (isLimited && list.anchors.length > MAX_OWN_ANCHORS) {
      throw new Error(`The trust list has more than ${MAX_OWN_ANCHORS} certificates`)
    }
    return list
  }
}

function whyNotFound(role: TrustRole, states: TrustListState[]): string {
  if (states.some(({ list }) => !list)) return 'Not all trust lists could be loaded, see the settings'
  if (!states.some(({ list }) => list?.role === role)) return `There is no trust list of ${ROLE_NAMES[role]}`
  return `Its certificate is not from the trust list of ${ROLE_NAMES[role]}`
}

async function readAuthorities(options: {
  pem: string
  role: TrustRole
  operator: string
  signers?: string[]
  crypto: WalletCrypto
}): Promise<TrustList> {
  const { pem, role, operator, signers, crypto } = options
  const certificates: Certificate[] = (
    pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []
  ).map((certificate) => parseCertificate(certificate))
  if (certificates.length === 0) throw new Error('There is no PEM certificate')
  for (const certificate of signers ? certificates : []) {
    const fingerprint = await fingerprintOf(certificate, crypto)
    if (!signers?.includes(fingerprint)) {
      throw new Error(`The certificate is not the expected one: its SHA-256 fingerprint is ${fingerprint}`)
    }
  }
  return {
    role,
    operator,
    nextUpdate: new Date(Math.min(...certificates.map(({ notAfter }) => notAfter.getTime()))).toISOString(),
    anchors: certificates.map(({ subject, der }) => ({
      name: subject.organizationName ?? subject.commonName ?? 'an unnamed authority',
      certificate: base64.encode(der),
    })),
  }
}

/**
 * Whether one of the expected certificates signed a list: the certificate of the signer, or an authority in its chain,
 * which has to lead to it. That the signer signed the list is already verified.
 */
async function checkSigner(x5c: string[], signers: string[], crypto: WalletCrypto, signedAt?: Date): Promise<void> {
  const chain = await Promise.all(
    x5c.map(async (certificate) => ({
      certificate,
      fingerprint: await fingerprintOf(parseCertificate(certificate), crypto),
    }))
  )
  const anchors = chain.filter(({ fingerprint }) => signers.includes(fingerprint))
  if (await findTrustPath({ x5c, anchors, crypto, now: signedAt })) return
  const { subject } = parseCertificate(x5c[0] as string)
  throw new Error(
    `The trust list is not signed by who is expected, but by '${subject.commonName ?? subject.rfc4514}' with the SHA-256 fingerprint ${chain[0]?.fingerprint}`
  )
}

/** `signers` are the fingerprints of who can sign it, by default anyone. */
export async function readTrustList(jws: string, crypto: WalletCrypto, signers?: string[]): Promise<TrustList> {
  // Lists stay in use after the certificate that signed them expires, and have their own date for when they are outdated
  const { iat } = decodeJades({ jws }).protectedHeader
  const signedAt = typeof iat === 'number' ? new Date(Math.min(iat * 1000, Date.now())) : undefined
  const { payload, signer } = await verifyJades({
    jws,
    verifyJwsCallback: createVerifyJws(crypto, signedAt),
    allowedSignerMethods: ['x5c'],
  })
  if (signers) await checkSigner(signer.method === 'x5c' ? signer.x5c : [], signers, crypto, signedAt)
  const document = JSON.parse(typeof payload === 'string' ? payload : bytesToString(payload as Uint8Array))
  // National lists have their own territory. Which countries to trust is up to who configures the lists
  const territory = document?.LoTE?.ListAndSchemeInformation?.SchemeTerritory
  const result = validateLoteProfile(document, PROFILES, {
    mode: 'compat',
    allowedTerritories: [typeof territory === 'string' ? territory : 'EU'],
  })
  if (!result.valid) {
    const type = document?.LoTE?.ListAndSchemeInformation?.LoTEType
    if (!Object.hasOwn(ROLES, String(type))) throw new Error(`The wallet has no use for a list of the type '${type}'`)
    throw new Error(`The trust list is not valid: ${result.issues[0]?.message}`)
  }

  const { SchemeOperatorName, NextUpdate } = result.lote.LoTE.ListAndSchemeInformation
  return {
    role: ROLES[result.loteType] as TrustRole,
    operator: localized(SchemeOperatorName) ?? 'an unknown operator',
    territory,
    nextUpdate: NextUpdate,
    anchors: getNotifiedTrustedEntities(result.lote).flatMap((entity) =>
      entity.TrustedEntityServices
        // The others sign status lists
        .filter(({ ServiceInformation }) => ServiceInformation.ServiceTypeIdentifier?.endsWith('/Issuance'))
        .flatMap(({ ServiceInformation }) => ServiceInformation.ServiceDigitalIdentity.X509Certificates ?? [])
        .map(({ val }) => ({
          name: (localized(entity.TrustedEntityInformation.TEName) ?? 'an unnamed entity').slice(0, MAX_NAME_LENGTH),
          certificate: val,
        }))
    ),
  }
}

/** The English text, or else the first. */
export const localized = (texts: { lang: string; value: string }[] | undefined): string | undefined =>
  (texts?.find(({ lang }) => lang.toLowerCase().startsWith('en')) ?? texts?.[0])?.value.replace(/^[A-Z]{2}:\s*/, '')
