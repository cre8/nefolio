import { expect, test } from 'vitest'
import { withErrorCode } from './error.ts'

test('leaves out the values of a failed query, as the issuer and the history get the message', async () => {
  // As that of Drizzle, which this package doesn't know
  const query = 'insert into "credential" ("data") values (?)'
  const params = ['{"given_name":"Erika"}']
  const error = Object.assign(new Error(`Failed query: ${query}\nparams: ${params}`), { query, params })
  const failed = withErrorCode('issuer_error', 'The credential could not be received', () => Promise.reject(error))
  await expect(failed).rejects.toMatchObject({
    message: 'The credential could not be received: The storage could not be used',
    cause: error,
  })
})

test('shows what else went wrong', async () => {
  const failed = withErrorCode('issuer_error', 'It failed', () => Promise.reject(new Error('No connection')))
  await expect(failed).rejects.toThrow('It failed: No connection')
})
