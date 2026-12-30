import { Button } from './ui.tsx'

/** Instead of an empty page, when the web app itself breaks. */
export const Crashed = () => (
  <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-6 px-5 text-center">
    <h1 className="font-semibold text-2xl tracking-tight">Something went wrong</h1>
    <p className="text-muted">Your credentials are safe on the server. Load the wallet again to continue.</p>
    <Button onClick={() => window.location.assign('/')}>Load again</Button>
  </main>
)
