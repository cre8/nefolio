import { Link } from 'lucide-react'
import QrScanner from 'qr-scanner'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { RequestError } from './protocol-log.tsx'
import { Button, ErrorMessage, Field, INPUT, Sheet } from './ui.tsx'

export function PasteLink(props: {
  /** The wallet then only takes requests of verifiers. */
  revoked: boolean
  onInput: (input: string) => void
  onClose: () => void
  pending: boolean
  error: Error | null
}) {
  const { revoked, onInput, onClose, pending, error } = props
  const [input, setInput] = useState('')

  const submit = (event: FormEvent) => {
    event.preventDefault()
    onInput(input)
  }

  return (
    <Sheet title="Paste a link" onClose={onClose} busy={pending}>
      <form onSubmit={submit} className="space-y-4">
        <Field
          label={revoked ? 'Link from a verifier' : 'Link from an issuer or verifier, or the address of an issuer'}
        >
          <textarea
            className={`${INPUT} break-all`}
            rows={5}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={
              revoked ? 'openid4vp://… or https://…' : 'openid4vp://…, openid-credential-offer://… or https://…'
            }
            required
          />
        </Field>
        <RequestError error={error} />
        <Button type="submit" disabled={pending}>
          {pending ? 'Opening…' : 'Open link'}
        </Button>
      </form>
    </Sheet>
  )
}

export function Scanner(props: {
  /** The wallet then only takes requests of verifiers. */
  revoked: boolean
  onResult: (result: string) => void
  onPaste: () => void
  onClose: () => void
}) {
  const { revoked, onResult, onPaste, onClose } = props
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
    scanner
      .start()
      .catch(() => setError(new Error('The camera is not available. Allow access to it, or paste the link instead.')))
    return () => scanner.destroy()
  }, [])

  return (
    <Sheet
      title="Scan QR code"
      onClose={onClose}
      footer={
        <Button variant="secondary" onClick={onPaste}>
          <Link size={18} />
          Paste a link
        </Button>
      }
    >
      {error ? (
        <ErrorMessage error={error} />
      ) : (
        <p className="text-muted">Point the camera at the code of {revoked ? 'a' : 'an issuer or'} verifier.</p>
      )}
      <div className={`relative overflow-hidden rounded-2xl bg-black ${error ? 'hidden' : ''}`}>
        {/* biome-ignore lint/a11y/useMediaCaption: the picture of the camera */}
        <video ref={video} className="aspect-square w-full object-cover" />
        <div className="absolute inset-[16%] rounded-3xl border-4 border-white/90 shadow-[0_0_0_100vmax_rgb(0_0_0/0.4)]" />
      </div>
    </Sheet>
  )
}
