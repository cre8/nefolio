import { expect, test } from 'vitest'
import { presentationFrame } from './disclosure.ts'

const claims = {
  given_name: 'Erika',
  address: { locality: 'Köln', country: 'DE' },
  nationalities: ['DE', 'FR'],
  degrees: [{ type: 'BSc', year: 2006 }, { year: 2010 }],
}

test.each([
  ['nothing without claims', [], {}],
  ['a claim', [{ path: ['given_name'] }], { given_name: true }],
  ['a nested claim', [{ path: ['address', 'locality'] }], { address: { locality: true } }],
  ['everything in an object', [{ path: ['address'] }], { address: { locality: true, country: true } }],
  ['an array element', [{ path: ['nationalities', 1] }], { nationalities: { 1: true } }],
  ['matching array elements', [{ path: ['nationalities', null], values: ['DE'] }], { nationalities: { 0: true } }],
  ['elements that have the claim', [{ path: ['degrees', null, 'type'] }], { degrees: { 0: { type: true } } }],
  [
    'several claims of an object',
    [{ path: ['address', 'locality'] }, { path: ['address', 'country'] }],
    { address: { locality: true, country: true } },
  ],
  ['nothing for inherited properties', [{ path: ['constructor'] }], {}],
])('selects %s', (_name, queries, frame) => {
  expect(presentationFrame(claims, queries)).toEqual(frame)
})
