import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const wasm = readFileSync(new URL('../android/src/main/assets/receive-matcher.wasm', import.meta.url))
const ICON = '\x89PNG\0\x01'

/** Runs the matcher as Google Play services does, and returns the entries that it adds to the picker. */
function match(request: string, options = `Nefolio\0Add it to your wallet\0${ICON}`) {
  const entries: object[] = []
  const requestBytes = Buffer.from(request)
  const optionBytes = Buffer.from(options, 'latin1')
  const view = () => Buffer.from((instance.exports.memory as WebAssembly.Memory).buffer)
  const text = (at: number) => (at ? view().toString('utf8', at, view().indexOf(0, at)) : undefined)
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {
    credman: {
      GetRequestSize: (at: number) => view().writeUInt32LE(requestBytes.length, at),
      GetRequestBuffer: (at: number) => requestBytes.copy(view(), at),
      GetCredentialsSize: (at: number) => view().writeUInt32LE(optionBytes.length, at),
      ReadCredentialsBuffer: (at: number, offset: number, length: number) =>
        optionBytes.copy(view(), at, offset, offset + length),
      AddStringIdEntry: (...[id, icon, length, title, subtitle, disclaimer, warning]: number[]) =>
        entries.push({
          id: text(id ?? 0),
          icon: view().toString('latin1', icon, (icon ?? 0) + (length ?? 0)),
          title: text(title ?? 0),
          subtitle: text(subtitle ?? 0),
          rest: [text(disclaimer ?? 0), text(warning ?? 0)],
        }),
    },
  })
  ;(instance.exports._start as () => void)()
  return entries
}

const offer = { credential_issuer: 'https://issuer.example', credential_configuration_ids: ['pid'] }
const receive = { protocol: 'openid4vci-v1', data: offer }
const matches = (request: unknown) => match(JSON.stringify(request)).length

test('offers the wallet for a credential offer', () => {
  expect(match(JSON.stringify({ requests: [receive] }))).toEqual([
    { id: 'receive', icon: ICON, title: 'Nefolio', subtitle: 'Add it to your wallet', rest: [undefined, undefined] },
  ])
  // Once, however many there are, and wherever it is
  expect(matches({ requests: [{ protocol: 'other', data: {} }, receive, receive] })).toBe(1)
  expect(
    matches({ a: [1, { b: null }], requests: [{ data: { x: '"}]\\' }, protocol: 'openid4vci-v1' }], c: true })
  ).toBe(1)
  expect(match(JSON.stringify({ requests: [receive] }, null, 2)).length).toBe(1)
  // The request can be larger than the memory that the matcher starts with
  expect(matches({ requests: [{ ...receive, data: { ...offer, extra: 'ü'.repeat(500_000) } }] })).toBe(1)
})

test('does not offer the wallet for anything else', () => {
  for (const request of [
    {},
    [],
    null,
    { requests: [] },
    { requests: {} },
    { requests: receive },
    { requests: ['openid4vci-v1', ['openid4vci-v1']] },
    { requests: [{ protocol: 'openid4vci-v2', data: offer }] },
    { requests: [{ protocol: 'openid4vci-v1.1', data: offer }] },
    { requests: [{ protocol: 'openid4vci', data: offer }] },
    { requests: [{ protocol: ['openid4vci-v1'], data: offer }] },
    // Only in the data of another protocol
    { requests: [{ protocol: 'other', data: receive }] },
    { other: [receive] },
  ]) {
    expect(matches(request), JSON.stringify(request)).toBe(0)
  }
})

test('survives what is not valid', () => {
  const valid = JSON.stringify({ requests: [receive] })
  for (let length = 0; length < valid.length; length++) expect(match(valid.slice(0, length))).toEqual([])
  expect(match(`${valid}x`)).toEqual([])
  expect(match(`{"requests":[{"protocol":"openid4vci-v1","data":${'['.repeat(100_000)}`)).toEqual([])
  expect(match(valid, '')).toEqual([])
  expect(match(valid, 'Only a title')).toEqual([])
})
