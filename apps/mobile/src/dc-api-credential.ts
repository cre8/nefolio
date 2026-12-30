import type { DcApiClaimValue, DcApiCredential, SdJwtClaims } from '@animo-id/expo-digital-credentials-api'
import {
  type CredentialView,
  claimLabel,
  claimText,
  displayOf,
  issuerLabel,
  type PresentationView,
  partyName,
} from '@wallet/client'

/** Those the server can answer. */
const OPENID4VP = ['openid4vp-v1-signed', 'openid4vp-v1-unsigned'] as const
export const PROTOCOLS = [...OPENID4VP, 'org-iso-mdoc'] as const

/**
 * The requests of a website to send to the server until it supports one. First those that match what the user picked, and
 * of those with OpenID4VP first. An older server only knows that, so the others with OpenID4VP come last.
 */
export function requestsToTry<Request extends { protocol: string }>(
  requests: Request[],
  pickedIndexes = [...requests.keys()]
): Request[] {
  const picked = requests.filter((_, index) => pickedIndexes.includes(index))
  const isOpenId4Vp = ({ protocol }: Request) => OPENID4VP.some((name) => name === protocol)
  const isIsoMdoc = ({ protocol }: Request) => protocol === 'org-iso-mdoc'
  return [...new Set([...picked.filter(isOpenId4Vp), ...picked.filter(isIsoMdoc), ...requests.filter(isOpenId4Vp)])]
}

/** Portraits would only fill the storage of Android. A claim without a value still matches a request for it. */
function shorten(value: unknown): unknown {
  if (typeof value === 'string') return value.length > 500 ? null : value
  if (Array.isArray(value)) return value.map(shorten)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, shorten(entry)]))
}

/** Every claim that has a value of its own, with where it is. */
function leaves(value: unknown, path: string[] = []): { path: string[]; value: unknown }[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [{ path, value }]
  return Object.entries(value).flatMap(([name, entry]) => leaves(entry, [...path, name]))
}

/** A credential, as the picker of Android needs it. */
export function toDcApiCredential(credential: CredentialView): DcApiCredential {
  const { id, format, type, claims, claimLabels, issuerName, credentialIssuer } = credential
  const values = shorten(claims) as SdJwtClaims
  return {
    id,
    display: {
      title: displayOf(credential).name,
      subtitle: partyName({ name: issuerName, identifier: credentialIssuer }),
      claims: leaves(values).map(({ path, value }) => ({
        path,
        displayName: issuerLabel(claimLabels, path) ?? claimLabel(path.at(-1) ?? ''),
        displayValue: Array.isArray(value)
          ? value
              .filter((entry) => typeof entry !== 'object')
              .map(claimText)
              .join(', ')
          : value === null
            ? ''
            : claimText(value),
      })),
    },
    credential:
      format === 'mso_mdoc'
        ? { format, doctype: type, namespaces: values as Record<string, Record<string, DcApiClaimValue>> }
        : { format, vct: type, claims: values },
  }
}

/** What the user picked in the picker of Android, as the selection for the request. They can still change it. */
export function selectPicked(request: PresentationView, credentialIds: string[]) {
  const picked = new Map(
    request.queries.flatMap(({ queryId, options }) => {
      const option = options.find(({ credentialId }) => credentialIds.includes(credentialId))
      return option ? [[queryId, option.credentialId] as const] : []
    })
  )
  return {
    selection: Object.fromEntries(picked),
    choices: request.choices.map((alternatives) =>
      Math.max(
        0,
        alternatives.findIndex((queryIds) => queryIds.length > 0 && queryIds.every((id) => picked.has(id)))
      )
    ),
  }
}
