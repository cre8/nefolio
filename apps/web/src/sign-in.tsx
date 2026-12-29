import { useMutation } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { auth } from './api.ts'
import { Button, Card, ErrorMessage, INPUT } from './ui.tsx'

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
    <div className="space-y-4">
      <p className="rounded-lg bg-amber-50 p-3 text-amber-900 text-sm">
        For testing only. Keys are kept on the server without protection, so don't add real credentials.
      </p>
      <Card>
        <h2 className="font-semibold">Open your wallet</h2>
        <Button disabled={signIn.isPending} onClick={() => signIn.mutate('sign-in')}>
          Sign in with a passkey
        </Button>
      </Card>
      <Card>
        <form onSubmit={signUp} className="space-y-3">
          <h2 className="font-semibold">Create a wallet</h2>
          <label className="block space-y-1 text-sm">
            <span>Name of the wallet</span>
            <input
              className={INPUT}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={64}
              required
            />
          </label>
          <Button type="submit" variant="secondary" disabled={signIn.isPending}>
            Create with a passkey
          </Button>
        </form>
      </Card>
      <ErrorMessage error={signIn.error} />
    </div>
  )
}
