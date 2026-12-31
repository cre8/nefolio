import { expect, test, vi } from 'vitest'
import { queryClient } from './query-client.ts'

vi.mock('./monitoring.ts', () => ({ reportMistake: vi.fn() }))

const failWith = (cause: string) => async () => {
  throw new Error('Refused', { cause })
}
const isOutdated = () => queryClient.getQueryState(['settings'])?.isInvalidated

test('loads the settings again once the server says that the wallet is revoked', async () => {
  // An offer that a website passed on is a query, and a link or a renewal a mutation
  const attempts = [
    (cause: string) => queryClient.fetchQuery({ queryKey: ['dc-api-offer', cause], queryFn: failWith(cause) }),
    (cause: string) =>
      queryClient
        .getMutationCache()
        .build(queryClient, { mutationFn: failWith(cause) })
        .execute({}),
  ]
  for (const attempt of attempts) {
    queryClient.setQueryData(['settings'], { revokedAt: null })
    await expect(attempt('issuer_error')).rejects.toThrow('Refused')
    expect(isOutdated()).toBe(false)
    await expect(attempt('wallet_revoked')).rejects.toThrow('Refused')
    expect(isOutdated()).toBe(true)
  }
})
