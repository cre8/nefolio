import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { reportMistake } from './monitoring.ts'

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
  queryCache: new QueryCache({ onError: reportMistake }),
  mutationCache: new MutationCache({ onError: reportMistake }),
})
