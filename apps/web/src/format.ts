import type { ClaimLabel, CredentialDisplay, CredentialFormatId } from '@wallet/core'
import { inLanguage } from '@wallet/core/display'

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

/** `https://issuer.example/tenant` as `issuer.example/tenant`, and `x509_san_dns:verifier.example` as `verifier.example`. */
export const shortIdentifier = (identifier: string) =>
  identifier.replace(/^(redirect_uri|x509_san_dns):/, '').replace(/^https?:\/\//, '')

/** How the issuer wants the credential to look, in the language of the browser. */
export const displayOf = ({ name, display = [] }: { name: string; display?: CredentialDisplay[] }): CredentialDisplay =>
  inLanguage(display, navigator.languages) ?? { name }

/** The name the issuer has for a claim, in the language of the browser. `null` in a path stands for any array index. */
export function issuerLabel(labels: ClaimLabel[] | undefined, path: (string | number)[]): string | undefined {
  const label = labels?.find(
    (label) =>
      label.path.length === path.length && label.path.every((part, index) => part === null || part === path[index])
  )
  return label && inLanguage(label.names, navigator.languages)?.name
}

/** Where to load an image of a credential from. The server fetches it, so that the issuer doesn't see the browser. */
export const imageUrl = (credentialId: string, url: string) =>
  url.startsWith('data:') ? url : `/api/credentials/${credentialId}/image?${new URLSearchParams({ url })}`
