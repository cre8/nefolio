import { useMutation } from '@tanstack/react-query'
import { passkeyHint, SIGN_UP_CLOSED, WALLET_DELETED } from '@wallet/client'
import { Fingerprint } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { auth } from './api.ts'
import { ChooseServer } from './choose-server.tsx'
import { lastDeletion } from './delete-wallet.tsx'
import { useSignUpAllowed } from './sign-up.ts'
import { Button, ErrorMessage, Field, INPUT, Panel } from './ui.tsx'

export function SignIn() {
  const [name, setName] = useState('')
  const signUpAllowed = useSignUpAllowed()

  const signIn = useMutation({
    mutationFn: async (action: 'sign-in' | 'sign-up') => {
      const { error } =
        action === 'sign-in'
          ? await auth.signIn.passkey()
          : await auth.passkey.addPasskey({ name, context: name, createSession: true })
      if (error) throw new Error(error.message ?? 'The passkey could not be used')
      lastDeletion.done = false
      auth.$store.notify('$sessionSignal')
    },
  })

  const signUp = (event: FormEvent) => {
    event.preventDefault()
    signIn.mutate('sign-up')
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-end gap-8 px-5 pt-10 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:justify-center">
      <div className="space-y-2 text-center">
        <img src="/icon-192.png" alt="" width={96} height={96} className="mx-auto mb-6 rounded-3xl" />
        <h1 className="text-balance font-semibold text-4xl leading-tight tracking-tight">Nefolio</h1>
        <p className="text-lg text-muted">Your credentials. Wherever you are.</p>
      </div>

      <div className="space-y-4">
        {lastDeletion.done && (
          <Panel>
            <div role="status">
              <p className="font-semibold">{WALLET_DELETED}</p>
              <p className="mt-1 text-muted text-sm">{passkeyHint(window.location.hostname)}</p>
            </div>
          </Panel>
        )}
        {signUpAllowed && (
          <form onSubmit={signUp} className="space-y-4">
            <Field label="Name of the wallet">
              <input
                className={INPUT}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={64}
                placeholder="My test wallet"
                required
              />
            </Field>
            <Button type="submit" disabled={signIn.isPending}>
              <Fingerprint size={20} />
              Create with a passkey
            </Button>
          </form>
        )}
        {signUpAllowed === false && <p className="text-center">{SIGN_UP_CLOSED}</p>}
        <Button
          variant={signUpAllowed === false ? 'primary' : 'secondary'}
          disabled={signIn.isPending}
          onClick={() => signIn.mutate('sign-in')}
        >
          I already have a wallet
        </Button>
        <ErrorMessage error={signIn.error} />
        <p className="text-center text-muted text-sm">
          For testing issuers and verifiers only. The server keeps the keys and can use them without you, so don't add
          real credentials.
        </p>
        <p className="text-center text-sm">
          <a href="/get" className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">
            What it can do, and the app and extension
          </a>
        </p>
        <ChooseServer disabled={signIn.isPending} />
      </div>
    </main>
  )
}
