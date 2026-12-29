import QrScanner from 'qr-scanner'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { Button, Card, ErrorMessage, INPUT } from './ui.tsx'

export function ReceiveRequest({ onInput, pending }: { onInput: (input: string) => void; pending: boolean }) {
  const [input, setInput] = useState('')
  const [scanning, setScanning] = useState(false)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    onInput(input)
  }

  return (
    <Card>
      <h2 className="font-semibold">Receive or present</h2>
      {scanning ? (
        <Scanner
          onCancel={() => setScanning(false)}
          onResult={(result) => {
            setScanning(false)
            onInput(result)
          }}
        />
      ) : (
        <Button disabled={pending} onClick={() => setScanning(true)}>
          Scan QR code
        </Button>
      )}
      <form onSubmit={submit} className="space-y-3">
        <label className="block space-y-1 text-sm">
          <span>Or paste a link</span>
          <textarea
            className={INPUT}
            rows={3}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="openid4vp://… or openid-credential-offer://…"
            required
          />
        </label>
        <Button type="submit" variant="secondary" disabled={pending}>
          {pending ? 'Opening…' : 'Open link'}
        </Button>
      </form>
    </Card>
  )
}

function Scanner({ onResult, onCancel }: { onResult: (result: string) => void; onCancel: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const callback = useRef(onResult)
  callback.current = onResult
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!video.current) return
    const scanner = new QrScanner(
      video.current,
      ({ data }) => {
        scanner.stop()
        callback.current(data)
      },
      { returnDetailedScanResult: true }
    )
    scanner.start().catch((cause) => setError(new Error(`The camera can't be used: ${cause}`)))
    return () => scanner.destroy()
  }, [])

  return (
    <div className="space-y-3">
      {/* biome-ignore lint/a11y/useMediaCaption: the picture of the camera */}
      <video ref={video} className="aspect-square w-full rounded-lg bg-slate-900 object-cover" />
      <ErrorMessage error={error} />
      <Button variant="secondary" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  )
}
