import { useMutation } from '@tanstack/react-query'
import { Fingerprint } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { auth } from './api.ts'
import { CredentialCard } from './credential-card.tsx'
import { Button, ErrorMessage, Field, INPUT } from './ui.tsx'

/** Only for the look of this screen. */
const SAMPLE_CARDS = [
  { name: 'Residence permit', className: '-rotate-12 -translate-x-[16%] translate-y-2' },
  { name: 'Health card', className: '-rotate-3 -translate-x-[2%] -translate-y-1' },
  { name: 'Person ID', className: 'rotate-6 translate-x-[12%] translate-y-5' },
]

export function SignIn() {
  const [name, setName] = useState('')

  const signIn = useMutation({
    mutationFn: async (action: 'sign-in' | 'sign-up') => {
      const { error } =
        action === 'sign-in'
          ? await auth.signIn.passkey()
          : await auth.passkey.addPasskey({ name, context: name, createSession: true })
      if (error) throw new Error(error.message ?? 'The passkey could not be used')
      auth.$store.notify('$sessionSignal')
    },
  })

  const signUp = (event: FormEvent) => {
    event.preventDefault()
    signIn.mutate('sign-up')
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-end gap-8 overflow-x-clip px-5 pt-10 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:justify-center">
      <div aria-hidden="true" className="relative mx-auto my-6 aspect-[1.586] w-[68%]">
        {SAMPLE_CARDS.map(({ className, ...card }) => (
          <div key={card.name} className={`absolute inset-0 ${className}`}>
            <CredentialCard {...card} format="dc+sd-jwt" issuer="Sample" />
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <h1 className="text-balance font-semibold text-4xl leading-tight tracking-tight">EUDI Test Wallet</h1>
        <p className="text-lg text-muted">Receive and present credentials to test issuers and verifiers.</p>
      </div>

      <div className="space-y-4">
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
        <Button variant="secondary" disabled={signIn.isPending} onClick={() => signIn.mutate('sign-in')}>
          I already have a wallet
        </Button>
        <ErrorMessage error={signIn.error} />
        <p className="text-center text-muted text-sm">
          For testing only. Keys are kept on the server without protection, so don't add real credentials.
        </p>
      </div>
    </main>
  )
}
