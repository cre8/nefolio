import type { ClaimLabel, HistoryCredential, OfferView, PresentationOption, StoredCredential } from './types.ts'

/**
 * Which claims these are, without their values: a log must not have the values that were presented
 * (requirement DASH_03a of the Architecture and Reference Framework). A claim with others in it is listed before those.
 */
export function describeClaims(
  claims: Record<string, unknown>,
  labels: ClaimLabel[] = [],
  parent: string[] = []
): ClaimLabel[] {
  return Object.entries(claims).flatMap(([name, value]) => {
    const path = [...parent, name]
    const label = labels.find((label) => label.path.length === path.length && label.path.every((p, i) => p === path[i]))
    const nested = typeof value === 'object' && value !== null && !Array.isArray(value)
    return [
      { path, names: label?.names ?? [] },
      ...(nested ? describeClaims(value as Record<string, unknown>, labels, path) : []),
    ]
  })
}

export const offered = ({ credentials }: OfferView): HistoryCredential[] =>
  credentials.map(({ name, format, claims }) => ({ name, format, claims }))

export const presented = (options: PresentationOption[]): HistoryCredential[] =>
  options.map(({ credentialId, name, format, disclosedClaims, claimLabels }) => ({
    credentialId,
    name,
    format,
    claims: describeClaims(disclosedClaims, claimLabels),
  }))

export const stored = ({ id, name, format }: Pick<StoredCredential, 'id' | 'name' | 'format'>): HistoryCredential => ({
  credentialId: id,
  name,
  format,
  claims: [],
})
