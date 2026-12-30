import { decodeJades, verifyJades } from '@owf/eudi-jades'
import { getNotifiedTrustedEntities, LOTE_TYPES, LoteProfile, validateLoteProfile } from '@owf/eudi-lote'
import { base64, bytesToString } from '@owf/identity-common'
import { type Certificate, parseCertificate } from '@owf/x509'
import { createVerifyJws, type WalletFetch } from './callbacks.ts'
import { findTrustAnchor } from './certificate-chain.ts'
import type { TrustPolicy, TrustResult, TrustRole, WalletCrypto } from './types.ts'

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

const MINUTE_MS = 60 * 1000
const REFRESH_MS = 6 * 60 * MINUTE_MS
const RETRY_MS = 5 * MINUTE_MS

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
}

/** Keeps the trust lists, as they are too large and too slow to fetch with every request. */
export interface TrustListCache {
  get(url: string): Promise<TrustListState | undefined>
  put(state: TrustListState): Promise<void>
}

/** The role and URL of a source, which has no role when it is a trust list. */
export function parseTrustSource(source: string): { role?: TrustRole; url: string } {
  const [, role, url] = CERTIFICATE_SOURCE.exec(source) ?? []
  return role && url ? { role: role as TrustRole, url } : { url: source }
}

/**
 * Trusts the parties on Lists of Trusted Entities (ETSI TS 119 602). The signature of a list is verified, but not whose
 * it is: whoever serves the configured URL decides who is trusted. Parties for testing are often on no list, so a source
 * can also be the certificate of an authority, see `parseTrustSource`.
 */
export class TrustLists implements TrustPolicy {
  private readonly options: { urls: string[]; cache: TrustListCache; fetch: WalletFetch; crypto: WalletCrypto }

  constructor(options: TrustLists['options']) {
    this.options = options
  }

  async evaluate({ role, x5c }: Parameters<TrustPolicy['evaluate']>[0]): Promise<TrustResult> {
    if (!x5c?.length) return { trusted: false, reason: 'It does not identify itself with a certificate' }

    const result = await this.find(role, x5c, await this.states())
    // It may have been added since the lists were fetched
    return result.trusted ? result : this.find(role, x5c, await this.states(MINUTE_MS))
  }

  async isListed({ url, x5c }: { url: string; x5c: string[] }): Promise<boolean> {
    try {
      const { anchors } = await this.load(url)
      return (await findTrustAnchor({ x5c, anchors, crypto: this.options.crypto })) !== undefined
    } catch (error) {
      console.warn(
        `Could not load the trust list ${url} of a verifier: ${error instanceof Error ? error.message : error}`
      )
      return false
    }
  }

  private async find(role: TrustRole, x5c: string[], states: TrustListState[]): Promise<TrustResult> {
    const lists = states.flatMap(({ list }) => (list?.role === role ? [list] : []))
    for (const list of lists) {
      const anchor = await findTrustAnchor({ x5c, anchors: list.anchors, crypto: this.options.crypto }).catch(
        () => undefined
      )
      if (!anchor) continue
      const { organizationName, commonName } = parseCertificate(x5c[0] as string).subject
      return {
        trusted: true,
        reason: `On the trust list of ${ROLE_NAMES[role]} by ${list.operator}, through ${anchor.name}`,
        name: organizationName ?? commonName,
      }
    }

    if (states.some(({ list }) => !list)) {
      return { trusted: false, reason: 'Not all trust lists could be loaded, see the settings' }
    }
    if (lists.length === 0) return { trusted: false, reason: `There is no trust list of ${ROLE_NAMES[role]}` }
    return { trusted: false, reason: `Its certificate is not from the trust list of ${ROLE_NAMES[role]}` }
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
      console.warn(`Could not load the trust list ${url}: ${state.error}`)
    }
    await cache.put(state)
    return state
  }

  private async load(source: string): Promise<TrustList> {
    const { role, url } = parseTrustSource(source)
    const headers = { Accept: 'application/jwt, */*;q=0.5' }
    const response = await this.options.fetch(url, { headers }, { type: 'jwks' })
    if (!response.ok) throw new Error(`The server returned status ${response.status}`)
    const text = (await response.text()).trim()
    return role ? readAuthorities(text, role, new URL(url).host) : readTrustList(text, this.options.crypto)
  }
}

function readAuthorities(pem: string, role: TrustRole, operator: string): TrustList {
  const certificates: Certificate[] = (
    pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []
  ).map((certificate) => parseCertificate(certificate))
  if (certificates.length === 0) throw new Error('There is no PEM certificate')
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

export async function readTrustList(jws: string, crypto: WalletCrypto): Promise<TrustList> {
  // Lists stay in use after the certificate that signed them expires, and have their own date for when they are outdated
  const { iat } = decodeJades({ jws }).protectedHeader
  const signedAt = typeof iat === 'number' ? new Date(Math.min(iat * 1000, Date.now())) : undefined
  const { payload } = await verifyJades({
    jws,
    verifyJwsCallback: createVerifyJws(crypto, signedAt),
    allowedSignerMethods: ['x5c'],
  })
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
          name: localized(entity.TrustedEntityInformation.TEName) ?? 'an unnamed entity',
          certificate: val,
        }))
    ),
  }
}

/** The English text, or else the first. */
export const localized = (texts: { lang: string; value: string }[] | undefined): string | undefined =>
  (texts?.find(({ lang }) => lang.toLowerCase().startsWith('en')) ?? texts?.[0])?.value.replace(/^[A-Z]{2}:\s*/, '')
