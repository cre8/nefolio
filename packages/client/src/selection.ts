import type { PresentationOption, PresentationSelection, PresentationView } from '@wallet/core'

type Selection = NonNullable<PresentationSelection['selection']>
type Query = PresentationView['queries'][number]

/** What is shared for a query. By default that is one credential, also when the verifier accepts several. */
export function selectedFor({ queryId, options }: Query, selection: Selection): PresentationOption[] {
  const ids = Object.hasOwn(selection, queryId) ? [selection[queryId] ?? []].flat() : []
  const selected = options.filter(({ credentialId }) => ids.includes(credentialId))
  return selected.length > 0 ? selected : options.slice(0, 1)
}

/** Adds a credential to those that are shared for a query, or removes it. The last one stays, as one is needed. */
export function toggleCredential(query: Query, selection: Selection, credentialId: string): Selection {
  const current = selectedFor(query, selection).map((option) => option.credentialId)
  const others = current.filter((id) => id !== credentialId)
  const ids = others.length < current.length ? others : [...current, credentialId]
  return ids.length > 0 ? { ...selection, [query.queryId]: ids } : selection
}
