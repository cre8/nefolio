import type { CredentialFormatId } from '@wallet/core'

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
