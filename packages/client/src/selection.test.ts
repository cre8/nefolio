import type { PresentationView } from '@wallet/core'
import { expect, test } from 'vitest'
import { selectedFor, toggleCredential } from './selection.ts'

const option = (credentialId: string) => ({ credentialId, name: '', format: 'dc+sd-jwt' as const, disclosedClaims: {} })
const query: PresentationView['queries'][number] = {
  queryId: 'pid',
  multiple: true,
  options: ['1', '2', '3'].map(option),
}
const ids = (selection: Parameters<typeof selectedFor>[1]) =>
  selectedFor(query, selection).map(({ credentialId }) => credentialId)

test('starts with one credential, and keeps what was picked before', () => {
  expect(ids({})).toEqual(['1'])
  expect(ids({ pid: '2' })).toEqual(['2'])
  expect(ids({ pid: ['3', '2'] })).toEqual(['2', '3'])
  // An id that every object has something for
  expect(selectedFor({ ...query, queryId: 'constructor' }, {})).toEqual([option('1')])
})

test('adds and removes credentials, but not the last one', () => {
  const both = toggleCredential(query, { other: '9' }, '3')
  expect(both).toEqual({ other: '9', pid: ['1', '3'] })
  const last = toggleCredential(query, both, '1')
  expect(last).toEqual({ other: '9', pid: ['3'] })
  expect(toggleCredential(query, last, '3')).toEqual(last)
})
