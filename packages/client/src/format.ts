import type {
  ClaimLabel,
  CredentialDisplay,
  CredentialFormatId,
  CredentialStatus,
  LocalizedText,
  PartyView,
} from '@wallet/core'
import { inLanguage } from '@wallet/core/display'

/** React Native has no `navigator.languages`. */
const languages = (): readonly string[] =>
  (globalThis as { navigator?: { languages?: readonly string[] } }).navigator?.languages ?? [
    Intl.DateTimeFormat().resolvedOptions().locale,
  ]

export const FORMAT_NAMES: Record<CredentialFormatId, string> = { 'dc+sd-jwt': 'SD-JWT VC', mso_mdoc: 'mdoc' }

export const isImage = (value: unknown): value is string => typeof value === 'string' && value.startsWith('data:image/')

/** `given_name` as `Given name`. */
export function claimLabel(name: string): string {
  const words = name.replaceAll(/[_-]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function claimText(value: unknown): string {
  if (value === null || value === undefined || value === '') return '–'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`)
    if (!Number.isNaN(date.getTime())) return date.toLocaleDateString('en-GB', { dateStyle: 'long', timeZone: 'UTC' })
  }
  return String(value)
}

/** The claims without the namespaces of an mdoc. */
export function flatClaims(format: CredentialFormatId, claims: Record<string, unknown>): Record<string, unknown> {
  return format === 'mso_mdoc' ? Object.assign({}, ...Object.values(claims)) : claims
}

/** What to call a party. Its identifier says little to a user, so only the host in it is used when it has no name. */
export function partyName({ name, identifier }: Pick<PartyView, 'name' | 'identifier'>): string {
  if (name) return name
  const address = identifier.replace(/^(redirect_uri|x509_san_dns|origin):/, '')
  if (URL.canParse(address) && new URL(address).host) return new URL(address).host
  return identifier.startsWith('x509_san_dns:') ? address : 'Unknown'
}

/** How the issuer wants the credential to look, in the language of the user. */
export const displayOf = ({ name, display = [] }: { name: string; display?: CredentialDisplay[] }): CredentialDisplay =>
  inLanguage(display, languages()) ?? { name }

/** What the issuer wrote, in the language of the user. */
export const issuerText = (texts: LocalizedText[]): string | undefined => inLanguage(texts, languages())?.name

/** The name the issuer has for a claim, in the language of the user. `null` in a path stands for any array index. */
export function issuerLabel(labels: ClaimLabel[] | undefined, path: (string | number)[]): string | undefined {
  const label = labels?.find(
    (label) =>
      label.path.length === path.length && label.path.every((part, index) => part === null || part === path[index])
  )
  return label && issuerText(label.names)
}

/** Where to load an image of the issuer from. The server fetches it, so that the issuer doesn't see the browser. */
export const imageUrl = (
  source: { type: 'credentials' | 'requests'; id: string } | { type: 'catalogs' },
  url: string
) =>
  url.startsWith('data:')
    ? url
    : `/api/${'id' in source ? `${source.type}/${source.id}` : source.type}/image?${new URLSearchParams({ url })}`

/** Which claims there are, when their values are not known: each with the parts of it, such as those of an address. */
export function groupClaims(format: CredentialFormatId, claims: ClaimLabel[]): { name: string; parts: string[] }[] {
  const groups = new Map<string, { name?: string; parts: Set<string> }>()
  for (const { path } of claims) {
    // Without the namespace of an mdoc, and what stands for the entries of an array
    const names = path.filter((part) => typeof part === 'string').slice(format === 'mso_mdoc' ? 1 : 0)
    const [first, last] = [names[0], names.at(-1)]
    if (first === undefined || last === undefined) continue
    const group = groups.get(first) ?? { parts: new Set() }
    groups.set(first, group)
    const label = issuerLabel(claims, path as (string | number)[]) ?? claimLabel(last)
    if (names.length > 1) group.parts.add(label)
    else group.name ??= label
  }
  return [...groups].map(([key, { name, parts }]) => ({ name: name ?? claimLabel(key), parts: [...parts] }))
}

/** For a list, where there is no space for the reason. */
export const UNBOUND_HINT = 'Not tied to this wallet'

/** The warning for a credential that is not bound to a key of the wallet. `sharing` is before a verifier gets it. */
export const unboundText = ({ sharing = false } = {}) =>
  sharing
    ? "This credential isn't tied to your wallet. The verifier gets a copy, and could use it in your place. So could anyone else who gets that copy."
    : "This credential isn't tied to your wallet. Anyone who gets a copy could use it, also a verifier that you share it with."

const VALIDITY = {
  expired: { label: 'Expired', text: 'This credential is expired. A verifier will probably not accept it.' },
  revoked: { label: 'Revoked', text: 'The issuer revoked this credential. A verifier will probably not accept it.' },
  suspended: { label: 'Suspended', text: 'The issuer suspended this credential for now.' },
}
export type Problem = keyof typeof VALIDITY

/** What is wrong with a credential, if anything. */
export const problemOf = (validUntil?: number, status?: CredentialStatus): Problem | undefined => {
  if (status === 'revoked' || status === 'suspended') return status
  return validUntil !== undefined && validUntil < Date.now() ? 'expired' : undefined
}

/** What the issuer says about a credential now. */
export const STATUS_NAMES: Record<CredentialStatus, string> = {
  valid: 'Valid',
  revoked: 'Revoked',
  suspended: 'Suspended',
  unknown: "The issuer's list could not be read",
}
/** The answer to a user who checked it, as nothing else changes when it is the same as before. */
export const checkedStatus = (checked?: { status: CredentialStatus | null; at: number }) =>
  checked?.status && `${STATUS_NAMES[checked.status]}, checked at ${new Date(checked.at).toLocaleTimeString('en-GB')}`

export const problemLabel = (problem: Problem) => VALIDITY[problem].label
export const problemText = (problem: Problem) => VALIDITY[problem].text
