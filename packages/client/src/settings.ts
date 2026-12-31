/** Sources of the user, next to those of the server or in place of them. */
interface OwnSources {
  mode: 'add' | 'replace'
  sources: string[]
}
interface OwnSettings {
  trustLists?: OwnSources
  requireTrustedVerifiers?: boolean
  clientId?: string
  catalogs?: OwnSources
  fullLog?: boolean
}

/** What `GET /api/settings` returns. For what is not in `own`, the settings of the server apply. */
export interface SettingsView {
  allowed: boolean
  server: { trustLists: string[]; requireTrustedVerifiers: boolean; clientId: string; catalogs: string[] }
  own: OwnSettings
  /** What the user changed that matters for a request, in words. */
  changes: string[]
  presets: SettingsPreset[]
  /** When the user revoked the wallet, in milliseconds. It can't receive or renew anything since. An older server doesn't say it. */
  revokedAt?: number | null
}
/** `null` goes back to the setting of the server. */
export type SettingsChange = { [Key in keyof OwnSettings]?: OwnSettings[Key] | null }
export interface SettingsPreset {
  name: string
  description: string
  change: SettingsChange
}

export type SettingName = keyof OwnSettings
export const SETTINGS: SettingName[] = ['trustLists', 'requireTrustedVerifiers', 'clientId', 'catalogs', 'fullLog']
export const RESET_SETTINGS = {
  trustLists: null,
  requireTrustedVerifiers: null,
  clientId: null,
  catalogs: null,
  fullLog: null,
}

export const SETTINGS_HINT =
  'The server decides whom this wallet trusts, what it is called at issuers and what it logs. You can change that for your wallet, without an effect on others.'
export const SETTINGS_FORBIDDEN = 'This server uses the same settings for all wallets.'

const TITLES: Record<SettingName, string> = {
  trustLists: 'Trust lists',
  requireTrustedVerifiers: 'Verifiers that are not trusted',
  clientId: 'Client ID',
  catalogs: 'Catalogs',
  fullLog: 'Protocol log',
}
const HELP: Record<SettingName, string> = {
  trustLists:
    'Issuers and verifiers are trusted when their certificate comes from one of these lists. Only add lists of parties that you want to test with.',
  requireTrustedVerifiers:
    'The wallet can refuse requests of verifiers that are not on a trust list, or show you that they are not and leave it to you.',
  clientId:
    'What the wallet is called at issuers, for those that only accept clients they know. Credentials that you already have are renewed with the one they were received with.',
  catalogs: 'The lists of credentials that you can pick from when you add one.',
  fullLog:
    'To debug an issuer or a verifier, the wallet can keep every request and response as it was, for seven days. That includes tokens, codes, credentials and the values of your data. You can still export a log without them. What was recorded stays when you turn this off, until it is seven days old or you delete its entry in the activity. Requests that you closed without an answer have no entry.',
}

const LOG_REDACTED = 'Without secrets and your data'
const LOG_FULL = 'Everything'

const refusal = (refused: boolean) => (refused ? 'Refused' : 'You decide')

function sourcesText(server: string[], own: OwnSources | undefined): string {
  const ofServer = server.length === 0 ? 'None' : `${server.length} of the server`
  if (!own) return ofServer
  if (own.mode === 'add') return `${ofServer}, and ${own.sources.length} of your own`
  return own.sources.length === 0 ? 'None, as you chose' : `Only ${own.sources.length} of your own`
}

/** What is used now, for a list of all settings. */
export function describeSetting({ server, own }: SettingsView, name: SettingName): { title: string; detail: string } {
  const title = TITLES[name]
  if (name === 'trustLists' || name === 'catalogs') return { title, detail: sourcesText(server[name], own[name]) }
  if (name === 'fullLog') return { title, detail: own.fullLog ? LOG_FULL : LOG_REDACTED }
  const changed = own[name] !== undefined
  const value =
    name === 'clientId'
      ? (own.clientId ?? server.clientId)
      : refusal(own.requireTrustedVerifiers ?? server.requireTrustedVerifiers)
  return { title, detail: `${value} · ${changed ? 'your setting' : 'as on the server'}` }
}

export interface SettingForm {
  title: string
  help: string
  /** What the server uses. */
  server: string[]
  choices: { value: string; label: string }[]
  /** For the choices that need more than a tap. */
  input?: { for: string[]; label: string; hint: string; multiline: boolean }
  /** What the user has now. */
  choice: string
  text: string
}

/** How to change a setting. `server` is always the choice that goes back to that of the server. */
export function settingForm({ server, own }: SettingsView, name: SettingName): SettingForm {
  const base = { title: TITLES[name], help: HELP[name] }
  if (name === 'requireTrustedVerifiers') {
    const refuse = own.requireTrustedVerifiers
    return {
      ...base,
      server: [refusal(server.requireTrustedVerifiers)],
      choices: [
        { value: 'server', label: 'As on the server' },
        { value: 'refuse', label: 'Always refuse them' },
        { value: 'ask', label: 'Leave it to me' },
      ],
      choice: refuse === undefined ? 'server' : refuse ? 'refuse' : 'ask',
      text: '',
    }
  }
  if (name === 'fullLog') {
    return {
      ...base,
      server: [LOG_REDACTED],
      choices: [
        { value: 'server', label: LOG_REDACTED },
        { value: 'full', label: LOG_FULL },
      ],
      choice: own.fullLog ? 'full' : 'server',
      text: '',
    }
  }
  if (name === 'clientId') {
    return {
      ...base,
      server: [server.clientId],
      choices: [
        { value: 'server', label: 'That of the server' },
        { value: 'own', label: 'My own' },
      ],
      input: {
        for: ['own'],
        label: 'Your client ID',
        hint: 'Register it at the issuer, with the address of this wallet and /callback as the redirect URI.',
        multiline: false,
      },
      choice: own.clientId === undefined ? 'server' : 'own',
      text: own.clientId ?? '',
    }
  }
  const isTrust = name === 'trustLists'
  return {
    ...base,
    server: server[name].length > 0 ? server[name] : ['None'],
    choices: [
      { value: 'server', label: 'Those of the server' },
      { value: 'add', label: 'Those of the server and my own' },
      { value: 'replace', label: 'Only my own' },
    ],
    input: {
      for: ['add', 'replace'],
      label: 'Your own addresses, one in each line',
      // The server doesn't encrypt them
      hint: isTrust
        ? "For the certificate of an authority, put access=, registration=, pid= or attestation= in front. With #sha256= and a fingerprint at the end, only that signer is accepted. 'none' in place of all lists trusts nobody. Use no address with a secret in it."
        : "Each is a JSON file with credentials. 'none' in place of all catalogs shows none. Use no address with a secret in it.",
      multiline: true,
    },
    choice: own[name]?.mode ?? 'server',
    text: own[name] ? own[name].sources.join('\n') || 'none' : '',
  }
}

/** What to send for what the user chose. The server checks it. */
export function settingChange(name: SettingName, choice: string, text: string): SettingsChange {
  if (choice === 'server') return { [name]: null }
  if (name === 'requireTrustedVerifiers') return { [name]: choice === 'refuse' }
  if (name === 'fullLog') return { [name]: true }
  if (name === 'clientId') return { [name]: text }
  return { [name]: { mode: choice as OwnSources['mode'], sources: text.split(/\s+/).filter(Boolean) } }
}

export const hasOwnSettings = ({ own }: SettingsView) => Object.keys(own).length > 0

/** Whether everything in a preset is set, whatever else the user changed. */
export const usesPreset = ({ own }: SettingsView, { change }: SettingsPreset) =>
  SETTINGS.every((name) => change[name] === undefined || comparable(change[name]) === comparable(own[name]))

const comparable = (value: OwnSources | string | boolean | null | undefined) =>
  typeof value === 'object' && value ? [value.mode, ...value.sources].join(' ') : (value ?? undefined)

/** Those that the user added and that are not used now, or only in an older version. */
export const listProblems = <List extends { url: string; own: boolean; error?: string }>(lists: List[] = []) =>
  lists.flatMap(({ url, own, error }) => (own && error ? [{ url, error }] : []))
