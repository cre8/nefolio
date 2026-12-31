import type { HistoryEntry, LogPart, LogStep } from '@wallet/core'
import { expect, test } from 'vitest'
import { describeLog, type FailedRequest, hasFullLog, hasLog, logHint, logIdOf, mergeActivity } from './protocol-log.ts'
import { unwrap } from './unwrap.ts'

const exchange = (path: string, status?: number): LogStep => ({
  ...{ type: 'exchange', at: 1, duration: 12, method: 'post', url: `https://a.example/${path}`, status },
  request: { headers: {}, body: { code: '[hidden]' } },
  ...(status ? { response: { headers: { 'content-type': 'text/html' }, body: '[text/html, 3 characters]' } } : {}),
})
const part = (steps: LogStep[]): LogPart => ({ createdAt: 1, flow: 'offer', action: 'approve', steps })
const error: LogStep = { type: 'error', at: 1, code: 'issuer_error', messages: ['Not valid', 'Bad signature'] }

test('marks what went wrong, and not a server that only asked for a nonce', () => {
  const failedIn = (steps: LogStep[]) => describeLog([part(steps)])[0]?.steps.map(({ failed }) => failed)
  expect(failedIn([exchange('token', 400), exchange('token', 200)])).toEqual([false, false])
  expect(failedIn([exchange('token', 400), exchange('token', 500), error])).toEqual([false, true, true])
  expect(failedIn([exchange('token', 200), error])).toEqual([false, true])
  expect(failedIn([exchange('token'), error])).toEqual([true, true])
})

test('describes a step in a line, with the rest to open', () => {
  const [group] = describeLog([part([exchange('users/[hidden]', 200), error])])
  expect(group).toMatchObject({
    title: 'Approved',
    steps: [
      {
        title: 'POST /users/[hidden]',
        detail: 'a.example · 200 · 12 ms',
        sections: [
          { title: 'Address', content: 'https://a.example/users/[hidden]' },
          { title: 'Request body', content: '{\n  "code": "[hidden]"\n}' },
          { title: 'Response headers' },
          { title: 'Response body', content: '[text/html, 3 characters]' },
        ],
      },
      { title: 'Not valid', detail: 'issuer_error', sections: [{ title: 'Caused by', content: 'Bad signature' }] },
    ],
  })
})

test('lists failed requests between the entries of the history', () => {
  const entries = [
    { id: 'new', createdAt: 3 },
    { id: 'old', createdAt: 1 },
  ] as HistoryEntry[]
  const failures = [{ id: 'failed', createdAt: 2 }] as FailedRequest[]
  const ids = mergeActivity(entries, failures).map((item) => (item.type === 'entry' ? item.entry : item.failure).id)
  expect(ids).toEqual(['new', 'failed', 'old'])
})

test('only offers a log that can still be there', () => {
  const entry = { type: 'issuance', createdAt: Date.now() } as HistoryEntry
  expect(hasLog(entry)).toBe(true)
  expect(hasLog({ ...entry, type: 'deletion' })).toBe(false)
  expect(hasLog({ ...entry, createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000 })).toBe(false)
})

test('finds the log of an error', async () => {
  const body = { error: 'issuer_error', message: 'Not valid', log: 'abc' }
  const failed = await unwrap(Promise.resolve(Response.json(body, { status: 502 }))).catch((error) => error)
  expect(failed).toMatchObject({ message: 'Not valid', cause: 'issuer_error' })
  expect(logIdOf(failed)).toBe('abc')
  expect(logIdOf(new Error('x'))).toBeUndefined()
  expect(logIdOf(null)).toBeUndefined()
})

test('says which settings the user had changed', () => {
  const [usual, changed] = describeLog([part([]), { ...part([]), setup: ['No trust lists', 'Client ID mine'] }])
  expect(usual?.setup).toBeUndefined()
  expect(changed?.setup).toBe('Your settings: No trust lists · Client ID mine')
})

test('says whether a log has secrets, and whether there is more to show', () => {
  const [usual, available, included] = [part([]), 'available', 'included'].map((full) =>
    typeof full === 'string' ? { ...part([]), full: full as 'available' | 'included' } : full
  ) as [LogPart, LogPart, LogPart]
  expect([hasFullLog(undefined), hasFullLog([usual]), hasFullLog([usual, available])]).toEqual([false, false, true])
  expect(logHint([])).toContain('nothing in this log')
  expect(logHint([usual])).toContain('are not in here')
  expect(logHint([usual, available])).toContain('are hidden')
  expect(logHint([included])).toMatch(/^This has tokens.*may see them\.$/)
  expect(logHint([usual, included])).toContain('Some steps were not recorded in full')
})

test('shows what was sent next to what is in it, and only the start of a long link', () => {
  const [group] = describeLog([
    part([
      { type: 'received', at: 1, address: 'openid4vp://?request=eyJ', decoded: { request: { $type: 'JWT' } } },
      {
        ...{ type: 'exchange', at: 1, duration: 1, method: 'POST', url: 'https://a.example/token', status: 200 },
        request: { headers: {}, body: 'code=abc', decoded: { body: { code: 'abc' } } },
        response: { headers: {}, body: '{}' },
      },
    ]),
  ])
  expect(group?.steps).toMatchObject([
    { detail: 'openid4vp://', sections: [{ title: 'Address' }, { title: 'Content, decoded' }] },
    {
      sections: [
        { title: 'Address' },
        { title: 'Request body', content: 'code=abc' },
        { title: 'Request, decoded' },
        { title: 'Response body' },
      ],
    },
  ])
})
