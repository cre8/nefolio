import type { CredentialView, PresentationView } from '@wallet/core'
import { expect, test } from 'vitest'
import { selectPicked, toDcApiCredential } from './dc-api-credential.ts'

const credential: CredentialView = {
  id: '1',
  name: 'PID',
  format: 'dc+sd-jwt',
  type: 'urn:eudi:pid:1',
  credentialIssuer: 'https://issuer.example/pid',
  trust: { trusted: false, reason: '' },
  claims: { birthdate: '1984-08-12', address: { locality: 'Köln' }, picture: 'x'.repeat(1000), nationalities: ['DE'] },
  claimLabels: [{ path: ['address', 'locality'], names: [{ name: 'City' }] }],
  unusedCopies: 1,
  renewable: false,
  createdAt: 0,
}

test('describes a credential for the picker of Android', () => {
  expect(toDcApiCredential(credential)).toEqual({
    id: '1',
    display: {
      title: 'PID',
      subtitle: 'issuer.example',
      claims: [
        { path: ['birthdate'], displayName: 'Birthdate', displayValue: '12 August 1984' },
        { path: ['address', 'locality'], displayName: 'City', displayValue: 'Köln' },
        { path: ['picture'], displayName: 'Picture', displayValue: '' },
        { path: ['nationalities'], displayName: 'Nationalities', displayValue: 'DE' },
      ],
    },
    credential: {
      format: 'dc+sd-jwt',
      vct: 'urn:eudi:pid:1',
      claims: { birthdate: '1984-08-12', address: { locality: 'Köln' }, picture: null, nationalities: ['DE'] },
    },
  })
})

test('starts with what the user picked', () => {
  const option = (credentialId: string) => ({
    credentialId,
    name: '',
    format: 'dc+sd-jwt' as const,
    disclosedClaims: {},
  })
  const request = {
    queries: [
      { queryId: 'pid', options: [option('1'), option('2')] },
      { queryId: 'mdl', multiple: true, options: [option('3'), option('4')] },
    ],
    choices: [[['mdl'], ['pid']]],
  } as unknown as PresentationView
  expect(selectPicked(request, ['2'])).toEqual({ selection: { pid: '2' }, choices: [1] })
  // One, also when the verifier accepts several
  expect(selectPicked(request, ['4'])).toEqual({ selection: { mdl: '4' }, choices: [0] })
  expect(selectPicked(request, [])).toEqual({ selection: {}, choices: [0] })
})
