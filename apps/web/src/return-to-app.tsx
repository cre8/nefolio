import { Button, LinkButton } from './ui.tsx'

/** Where an issuer returns the user to when Android doesn't open the app by itself. */
export const ReturnToApp = ({ onStay }: { onStay: () => void }) => (
  <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-end gap-6 px-5 pt-10 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
    <div className="space-y-2">
      <h1 className="font-semibold text-2xl leading-tight">Back to your wallet</h1>
      <p className="text-muted">You signed in at the issuer. Continue where you started, to receive the credential.</p>
    </div>
    <div className="space-y-3">
      {/* `readLink` in the app reads it. Only the app where the user is signed in can use the code in it */}
      <LinkButton href={`nefolio://callback${window.location.search}`}>Continue in the app</LinkButton>
      <Button variant="secondary" onClick={onStay}>
        Continue in this browser
      </Button>
    </div>
  </main>
)
