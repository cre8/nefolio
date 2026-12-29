import { useMutation } from '@tanstack/react-query'
import type { RequestView } from '@wallet/core'
import { useState } from 'react'
import { api, auth, unwrap } from './api.ts'
import { Credentials } from './credentials.tsx'
import { ReceiveRequest } from './receive-request.tsx'
import { RequestScreen } from './request-screen.tsx'
import { SignIn } from './sign-in.tsx'
import { Button, ErrorMessage } from './ui.tsx'

export function App() {
  const session = auth.useSession()

  return (
    <main className="mx-auto max-w-lg space-y-6 p-4 pb-16">
      <header className="flex items-center justify-between gap-4 pt-2">
        <h1 className="font-bold text-xl">EUDI Test Wallet</h1>
        {session.data && (
          <Button variant="secondary" onClick={() => auth.signOut()}>
            Sign out
          </Button>
        )}
      </header>
      {session.isPending ? <p>Loading…</p> : session.data ? <Home key={session.data.user.id} /> : <SignIn />}
    </main>
  )
}

function Home() {
  const [request, setRequest] = useState<RequestView>()
  const receive = useMutation({
    mutationFn: (input: string) => unwrap(api.requests.$post({ json: { input } })),
    onSuccess: (view) => setRequest(view as RequestView),
  })

  if (request) return <RequestScreen request={request} onClose={() => setRequest(undefined)} />

  return (
    <>
      <ReceiveRequest onInput={(input) => receive.mutate(input)} pending={receive.isPending} />
      <ErrorMessage error={receive.error} />
      <Credentials />
    </>
  )
}
