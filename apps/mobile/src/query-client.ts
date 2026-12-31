import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { isWalletRevoked } from '@wallet/client'
import { reportMistake } from './monitoring.ts'

function onError(error: unknown): void {
  reportMistake(error)
  // It was revoked on another device or in a browser, and this app doesn't show it yet
  if (isWalletRevoked(error)) queryClient.invalidateQueries({ queryKey: ['settings'] })
}

export const queryClient: QueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
})
