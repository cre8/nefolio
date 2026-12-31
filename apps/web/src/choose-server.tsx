import { parseServer, SERVER_PRIVACY, SERVER_WALLETS } from '@wallet/client'
import { type FormEvent, useState } from 'react'
import { useOpenedByExtension } from './extension.ts'
import { Button, ErrorMessage, Field, INPUT, Sheet } from './ui.tsx'

/**
 * Opens the web app of another server. This one can't use it, as passkeys and the session belong to the website, and it may
 * not even ask whether there is a wallet, because of the content security policy.
 */
export function ChooseServer({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const openedByExtension = useOpenedByExtension()
  // Another server would not get the request of the website, which would then wait for nothing
  if (openedByExtension) {
    return (
      <p className="text-center text-muted text-sm">
        Server: {window.location.host}. To use another one, change the address in the browser extension, and start again
        on the website.
      </p>
    )
  }
  return (
    <>
      <div className="text-center text-sm">
        <p className="text-muted">Server: {window.location.host}</p>
        <button
          type="button"
          disabled={disabled}
          onClick={() => setOpen(true)}
          className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4 disabled:opacity-50"
        >
          Use another server
        </button>
      </div>
      {open && <ServerSheet onClose={() => setOpen(false)} />}
    </>
  )
}

function ServerSheet({ onClose }: { onClose: () => void }) {
  const [input, setInput] = useState('')
  const [error, setError] = useState<Error | null>(null)

  const change = (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    try {
      window.location.assign(parseServer(input, { allowLocalhost: true }))
    } catch (cause) {
      setError(cause as Error)
    }
  }

  return (
    <Sheet
      title="Use another server"
      onClose={onClose}
      footer={
        <div className="space-y-3">
          <ErrorMessage error={error} />
          <Button type="submit" form="choose-server" disabled={!input.trim()}>
            Open this server
          </Button>
        </div>
      }
    >
      <form id="choose-server" onSubmit={change} className="space-y-4">
        <p>{SERVER_PRIVACY}</p>
        <Field label="Address of the server">
          <input
            className={INPUT}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="wallet.example"
            // Not `type="url"`, as that refuses an address without https://
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </Field>
        <p className="text-muted text-sm">
          {SERVER_WALLETS} This opens its website, so bookmark it for the next time. The browser extension has its own
          setting for the address.
        </p>
      </form>
    </Sheet>
  )
}
