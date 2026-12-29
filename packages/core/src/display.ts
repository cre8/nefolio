import type { CredentialConfigurationSupported } from '@openid4vc/openid4vci'
import type { ClaimLabel, CredentialDisplay } from './types.ts'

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

/** How the issuer wants a credential to look, in each of its languages. */
export function readDisplay(id: string, configuration: CredentialConfigurationSupported): CredentialDisplay[] {
  // OpenID4VCI 1.0 moved the display metadata into `credential_metadata`
  const metadata = configuration.credential_metadata as Entry | undefined
  const display = entries(metadata?.display ?? configuration.display).map((entry) => ({
    locale: text(entry.locale),
    name: text(entry.name) ?? id,
    description: text(entry.description),
    logo: image(entry.logo),
    backgroundImage: image(entry.background_image),
    backgroundColor: color(entry.background_color),
    textColor: color(entry.text_color),
  }))
  return display.length > 0 ? display : [{ name: id }]
}

/** The claims that the issuer describes. Those without a name have no `names`. */
export function readClaimLabels(configuration: CredentialConfigurationSupported): ClaimLabel[] {
  const metadata = configuration.credential_metadata as Entry | undefined
  return entries(metadata?.claims ?? configuration.claims).flatMap(({ path, display }) => {
    const names = entries(display).flatMap(({ locale, name }) =>
      text(name) ? [{ locale: text(locale), name: String(name) }] : []
    )
    return Array.isArray(path) && path.length > 0 ? [{ path, names }] : []
  })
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
