import { expect, test } from 'vitest'
import {
  describeSetting,
  listProblems,
  SETTINGS,
  type SettingName,
  type SettingsView,
  settingChange,
  settingForm,
  usesPreset,
} from './settings.ts'

const trustLists = {
  mode: 'replace' as const,
  sources: ['https://own.example/a.jwt', 'access=https://own.example/b.pem'],
}
const view = (own: SettingsView['own'] = {}): SettingsView => ({
  allowed: true,
  server: {
    trustLists: ['https://server.example/list.jwt'],
    requireTrustedVerifiers: false,
    clientId: 'nefolio',
    catalogs: [],
  },
  own,
  changes: [],
  presets: [{ name: 'Test', description: '', change: { trustLists, requireTrustedVerifiers: true } }],
})

test('says what is used, and whose it is', () => {
  const details = (own: SettingsView['own']) => SETTINGS.map((name) => describeSetting(view(own), name).detail)
  expect(details({})).toEqual([
    '1 of the server',
    'You decide · as on the server',
    'nefolio · as on the server',
    'None',
    'Without secrets and your data',
  ])
  expect(details({ trustLists, requireTrustedVerifiers: true, clientId: 'mine' })).toEqual([
    'Only 2 of your own',
    'Refused · your setting',
    'mine · your setting',
    'None',
    'Without secrets and your data',
  ])
  expect(describeSetting(view({ trustLists: { ...trustLists, mode: 'add' } }), 'trustLists').detail).toBe(
    '1 of the server, and 2 of your own'
  )
  expect(describeSetting(view({ trustLists: { mode: 'replace', sources: [] } }), 'trustLists').detail).toBe(
    'None, as you chose'
  )
})

test.each<[SettingName, SettingsView['own']]>([
  ['trustLists', { trustLists }],
  ['trustLists', { trustLists: { ...trustLists, mode: 'add' } }],
  ['requireTrustedVerifiers', { requireTrustedVerifiers: true }],
  ['requireTrustedVerifiers', { requireTrustedVerifiers: false }],
  ['clientId', { clientId: 'mine' }],
  ['fullLog', { fullLog: true }],
])('keeps %s when it is saved without a change (%j)', (name, own) => {
  const { choice, text } = settingForm(view(own), name)
  expect(settingChange(name, choice, text)).toEqual(own)
})

test('goes back to the server, and keeps that there are no lists', () => {
  for (const name of SETTINGS) {
    const { choice, text } = settingForm(view(), name)
    expect(settingChange(name, choice, text)).toEqual({ [name]: null })
  }
  const none = settingForm(view({ trustLists: { mode: 'replace', sources: [] } }), 'trustLists')
  expect(settingChange('trustLists', none.choice, none.text)).toEqual({
    trustLists: { mode: 'replace', sources: ['none'] },
  })
})

test('knows when a preset is used', () => {
  const uses = (own: SettingsView['own']) => usesPreset(view(own), view().presets[0] as SettingsView['presets'][0])
  expect(uses({ trustLists, requireTrustedVerifiers: true, clientId: 'mine' })).toBe(true)
  expect(uses({ trustLists })).toBe(false)
  expect(uses({ trustLists: { ...trustLists, mode: 'add' }, requireTrustedVerifiers: true })).toBe(false)
})

test('only reports the lists that the user added', () => {
  const lists = [
    { url: 'a', own: true, error: 'Offline' },
    { url: 'b', own: false, error: 'Offline' },
    { url: 'c', own: true },
  ]
  expect(listProblems(lists)).toEqual([{ url: 'a', error: 'Offline' }])
})
