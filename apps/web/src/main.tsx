// First, so that it also reports what goes wrong while the rest is loaded
import './monitoring.ts'
import { ErrorBoundary } from '@sentry/react'
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app.tsx'
import { Crashed } from './crashed.tsx'
import { reportMistake } from './monitoring.ts'
import './index.css'

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
  queryCache: new QueryCache({ onError: reportMistake }),
  mutationCache: new MutationCache({ onError: reportMistake }),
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
