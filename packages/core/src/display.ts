import type { CredentialConfigurationSupported } from '@openid4vc/openid4vci'
import type { ClaimLabel, CredentialDisplay, LocalizedText } from './types.ts'

type Entry = Record<string, unknown>

const entries = (value: unknown): Entry[] =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === 'object' && entry !== null) : []
const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)
/** Issuers choose the colors, and they end up in a style. */
const color = (value: unknown) => (/^#[\da-f]{3,8}$/i.test(String(value)) ? String(value) : undefined)
/** Before OpenID4VCI 1.0 the member was called `url`. */
const image = (value: unknown) => {
  const { uri, url } = (value ?? {}) as Entry
  const link = text(uri) ?? text(url)
  return link && /^(https?:|data:image\/)/i.test(link) ? link : undefined
}

/** The hashes that images have to have, by their URL. Only type metadata has them. */
function integrityOf(...images: unknown[]): Pick<CredentialDisplay, 'integrity'> {
  const hashes = entries(images).flatMap((entry) => {
    const integrity = entry['uri#integrity']
    const link = image(entry)
    return link && integrity !== undefined ? [[link, String(integrity)]] : []
  })
  return hashes.length > 0 ? { integrity: Object.fromEntries(hashes) } : {}
}

/** The display of issuer metadata, or of type metadata, which has the look in `rendering`. */
export function readDisplayEntries(display: unknown, defaultName = ''): CredentialDisplay[] {
  return entries(display).map((entry) => {
    const look = ((entry.rendering as Entry | undefined)?.simple ?? entry) as Entry
    return {
      locale: text(entry.locale) ?? text(entry.lang),
      name: text(entry.name) ?? defaultName,
      description: text(entry.description),
      logo: image(look.logo),
      backgroundImage: image(look.background_image),
      backgroundColor: color(look.background_color),
      textColor: color(look.text_color),
      ...integrityOf(look.logo, look.background_image),
    }
  })
}

// OpenID4VCI 1.0 moved the display metadata into `credential_metadata`
const displayOf = ({ credential_metadata: metadata, display }: CredentialConfigurationSupported) =>
  (metadata as Entry | undefined)?.display ?? display

export const hasDisplay = (configuration: CredentialConfigurationSupported) =>
  entries(displayOf(configuration)).length > 0

/** How the issuer wants a credential to look, in each of its languages. */
export function readDisplay(id: string, configuration: CredentialConfigurationSupported): CredentialDisplay[] {
  const display = readDisplayEntries(displayOf(configuration), id)
  return display.length > 0 ? display : [{ name: id }]
}

/** The claims that the issuer describes. Those without a name have no `names`. */
export function readClaimLabels(configuration: CredentialConfigurationSupported): ClaimLabel[] {
  const metadata = configuration.credential_metadata as Entry | undefined
  return readClaimEntries(metadata?.claims ?? configuration.claims)
}

/** The same for type metadata, where the name of a claim is a `label`. */
export function readClaimEntries(claims: unknown): ClaimLabel[] {
  return entries(claims).flatMap(({ path, display }) => {
    const names = entries(display).flatMap(({ locale, lang, name, label }): LocalizedText[] => {
      const shown = text(name) ?? text(label)
      return shown ? [{ locale: text(locale) ?? text(lang), name: shown }] : []
    })
    return Array.isArray(path) && path.length > 0 ? [{ path, names }] : []
  })
}

/** Adds the names of `others` to the claims that have none, and the claims that are only there. */
export function completeClaimLabels(labels: ClaimLabel[], others: ClaimLabel[]): ClaimLabel[] {
  const keyOf = ({ path }: ClaimLabel) => JSON.stringify(path)
  const missing = new Map(others.map((label) => [keyOf(label), label]))
  const completed = labels.map((label) => {
    const other = missing.get(keyOf(label))
    missing.delete(keyOf(label))
    return label.names.length > 0 ? label : (other ?? label)
  })
  return [...completed, ...missing.values()]
}

/**
 * A text of someone else, to show it next to what the user confirms. So it is short, and without characters that move, hide
 * or cover the text around them, such as a right-to-left override or a pile of accents.
 */
export function plainText(text: string, maxLength: number): string {
  const characters = [
    ...text
      .replaceAll(/\p{Cf}/gu, '')
      .replaceAll(/[\p{C}\s]+/gu, ' ')
      .replaceAll(/(\p{M}{3})\p{M}+/gu, '$1')
      .trim(),
  ]
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join('')}…` : characters.join('')
}

/** The entry in one of the wanted languages, or else in English, or else the first. */
export function inLanguage<T extends { locale?: string }>(entries: T[], languages: readonly string[]): T | undefined {
  const base = (locale = '') => locale.toLowerCase().split('-')[0]
  for (const language of [...languages, 'en']) {
    const match =
      entries.find(({ locale }) => locale?.toLowerCase() === language.toLowerCase()) ??
      entries.find(({ locale }) => base(locale) === base(language))
    if (match) return match
  }
  return entries[0]
}
