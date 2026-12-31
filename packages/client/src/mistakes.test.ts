import { ISSUANCE_MISTAKES, PRESENTATION_MISTAKES } from '@wallet/core'
import { describe, expect, test } from 'vitest'
import type { HistoryEntry, OfferView, PresentationOption, PresentationView } from './index.ts'
import { describeMistake, isProblem, mistakeDetail, mistakeName, mistakeNote, possibleMistakes } from './mistakes.ts'

test.each([...PRESENTATION_MISTAKES, ...ISSUANCE_MISTAKES])('explains %s', (mistake) => {
  expect(mistakeName(mistake)).not.toBe(mistake)
  expect(mistakeDetail(mistake)).toMatch(/\.$/)
})

describe('offers the mistakes', () => {
  const option = (credentialId: string, mistakes?: PresentationOption['mistakes']) => ({ credentialId, mistakes })
  const request = {
    type: 'presentation',
    satisfiable: true,
    choices: [[['pid'], ['mdoc']]],
    queries: [
      {
        queryId: 'pid',
        multiple: true,
        options: [option('bound', ['wrong_nonce', 'changed_claim']), option('unbound', ['changed_claim'])],
      },
      { queryId: 'mdoc', options: [option('mdoc', ['wrong_session_transcript', 'changed_claim'])] },
    ],
  } as unknown as PresentationView

  test('of what is selected', () => {
    expect(possibleMistakes(request)).toEqual(['wrong_nonce', 'changed_claim'])
    expect(possibleMistakes(request, { selection: { pid: 'unbound' } })).toEqual(['changed_claim'])
    expect(possibleMistakes(request, { selection: { pid: ['bound', 'unbound'] } })).toEqual([
      'wrong_nonce',
      'changed_claim',
    ])
    expect(possibleMistakes(request, { choices: [1] })).toEqual(['wrong_session_transcript', 'changed_claim'])
  })

  test('only when there is something to share, and the server allows them', () => {
    expect(possibleMistakes({ ...request, satisfiable: false })).toEqual([])
    expect(possibleMistakes({ type: 'offer' } as OfferView)).toEqual([])
    expect(possibleMistakes({ type: 'offer', mistakes: ['expired_proof'] } as OfferView)).toEqual(['expired_proof'])
  })
})

test('shows a mistake that was accepted as the problem, and not one that was refused', () => {
  const entry = (status: HistoryEntry['status'], outcome?: 'accepted' | 'refused' | 'unknown') =>
    ({ status, mistake: outcome && { type: 'wrong_nonce', outcome } }) as HistoryEntry
  expect(isProblem(entry('completed', 'accepted'))).toBe(true)
  expect(isProblem(entry('failed', 'refused'))).toBe(false)
  expect(isProblem(entry('failed', 'unknown'))).toBe(true)
  expect(isProblem(entry('completed', 'unknown'))).toBe(false)
  expect(isProblem(entry('failed'))).toBe(true)
  expect(isProblem(entry('completed'))).toBe(false)

  expect(mistakeNote(entry('failed', 'refused'))).toBe('Test: Wrong nonce, refused as expected')
  expect(mistakeNote(entry('failed'))).toBeUndefined()
  expect(describeMistake({ type: 'wrong_nonce', outcome: 'accepted' }, 'Shop')).toEqual({
    kind: 'finding',
    title: 'The mistake was accepted',
    detail: 'You tested: Wrong nonce. Shop should have refused it.',
  })
})
