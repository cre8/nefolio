// First, so that it also reports what goes wrong while the rest is loaded
import './monitoring.ts'
import { ErrorBoundary } from '@sentry/react'
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { isWalletRevoked } from '@wallet/client'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app.tsx'
import { Crashed } from './crashed.tsx'
import { reportMistake } from './monitoring.ts'
import './index.css'

function onError(error: unknown): void {
  reportMistake(error)
  // It was revoked in another tab or on another device, and this one doesn't show it yet
  if (isWalletRevoked(error)) queryClient.invalidateQueries({ queryKey: ['settings'] })
}

const queryClient: QueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
})

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary fallback={<Crashed />}>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </ErrorBoundary>
    </StrictMode>
  )
}
