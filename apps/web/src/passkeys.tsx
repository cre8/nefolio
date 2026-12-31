import {
  type AuthenticationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { unwrap } from '@wallet/client'
import type { InferResponseType } from 'hono/client'
import { Fingerprint, KeyRound, Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { api } from './api.ts'
import { Button, ErrorMessage, Field, IconButton, INPUT, OpenRow, Panel, Sheet } from './ui.tsx'

type Passkey = InferResponseType<typeof api.passkeys.$get, 200>[number]
type AddOptions = InferResponseType<typeof api.passkeys.registration.$post, 200>

const usePasskeys = () => useQuery({ queryKey: ['passkeys'], queryFn: () => unwrap(api.passkeys.$get()) })

export function Passkeys() {
  const [open, setOpen] = useState(false)
  const { data, error } = usePasskeys()

  return (
    <Panel>
      <h3 className="font-semibold">Passkeys</h3>
      <ErrorMessage error={error} />
      {data && (
        <OpenRow
          title={data.length === 1 ? 'One passkey' : `${data.length} passkeys`}
          detail={data.length === 1 ? 'Add another, in case you lose it' : 'Any of them opens this wallet'}
          onClick={() => setOpen(true)}
        />
      )}
      {open && <PasskeysSheet onClose={() => setOpen(false)} />}
    </Panel>
  )
}

const nameOf = ({ name, provider }: Passkey) => name ?? provider ?? 'Passkey'

function describe({ name, provider, createdAt }: Passkey): string {
  const added = createdAt && `added ${new Date(createdAt).toLocaleDateString('en-GB', { dateStyle: 'medium' })}`
  return [name && provider, added].filter(Boolean).join(' · ')
}

function PasskeysSheet({ onClose }: { onClose: () => void }) {
  const { data = [] } = usePasskeys()
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Passkey>()

  if (adding) return <AddSheet onClose={() => setAdding(false)} />
  if (removing) return <RemoveSheet passkey={removing} onClose={() => setRemoving(undefined)} />

  return (
    <Sheet title="Passkeys" onClose={onClose}>
      <Panel>
        <ul className="divide-y divide-line">
          {data.map((passkey) => (
            <li key={passkey.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
              <KeyRound size={20} className="shrink-0 text-muted" />
              <div className="min-w-0 flex-1">
                <p className="break-words font-medium">{nameOf(passkey)}</p>
                <p className="text-muted text-sm">{describe(passkey)}</p>
              </div>
              {data.length > 1 && (
                <IconButton label={`Remove ${nameOf(passkey)}`} onClick={() => setRemoving(passkey)}>
                  <Trash2 size={18} />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      </Panel>
      <Button variant="secondary" onClick={() => setAdding(true)}>
        <Plus size={18} />
        Add a passkey
      </Button>
      <p className="text-center text-muted text-sm">
        {data.length === 1
          ? 'Without its only passkey, nobody can open this wallet again.'
          : 'Each of them can open this wallet and confirm what you share.'}
      </p>
    </Sheet>
  )
}

/** In two steps, as a browser can refuse a second prompt that the user didn't click for. */
function AddSheet({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [confirmed, setConfirmed] = useState<{
    registration: AddOptions['registration']
    confirmation: AuthenticationResponseJSON
  }>()

  const confirmAdding = useMutation({
    mutationFn: async () => {
      const { registration, confirmation } = await unwrap(api.passkeys.registration.$post({ json: { name } }))
      return { registration, confirmation: await confirm(confirmation) }
    },
    onSuccess: setConfirmed,
  })
  const create = useMutation({
    mutationFn: async ({ registration: optionsJSON, confirmation }: NonNullable<typeof confirmed>) => {
      const registration = await startRegistration({ optionsJSON }).catch((cause) => {
        throw new Error(
          cause.name === 'InvalidStateError'
            ? 'This device or password manager already has a passkey of this wallet. Use another one.'
            : 'No passkey was created. Try it again.',
          { cause }
        )
      })
      try {
        await unwrap<unknown>(api.passkeys.$post({ json: { name, registration, confirmation } }))
      } catch (error) {
        // The confirmation is used up
        setConfirmed(undefined)
        throw error
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['passkeys'] })
      onClose()
    },
  })
  const pending = confirmAdding.isPending || create.isPending

  const submit = (event: FormEvent) => {
    event.preventDefault()
    create.reset()
    if (confirmed) create.mutate(confirmed)
    else confirmAdding.mutate()
  }

  return (
    <Sheet title="Add a passkey" onClose={onClose} busy={pending}>
      <form onSubmit={submit} className="space-y-4">
        {confirmed ? (
          <Panel>
            <h3 className="font-semibold">Now create “{name.trim()}”</h3>
            <p className="mt-1 text-muted text-sm">
              Save it somewhere else than the passkey you have, such as on a security key, your phone or in another
              password manager.
            </p>
          </Panel>
        ) : (
          <>
            <Field label="Name of the passkey">
              <input
                className={INPUT}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={64}
                placeholder="My security key"
                required
              />
            </Field>
            <p className="text-muted text-sm">First confirm with a passkey that this wallet already has.</p>
          </>
        )}
        <ErrorMessage error={confirmAdding.error ?? create.error} />
        <Button type="submit" disabled={pending}>
          <Fingerprint size={20} />
          {pending ? 'One moment…' : confirmed ? 'Create the passkey' : 'Confirm'}
        </Button>
      </form>
    </Sheet>
  )
}

function RemoveSheet({ passkey, onClose }: { passkey: Passkey; onClose: () => void }) {
  const queryClient = useQueryClient()
  const param = { id: passkey.id }
  const remove = useMutation({
    mutationFn: async () => {
      const confirmation = await confirm(await unwrap(api.passkeys[':id'].removal.$post({ param })))
      await unwrap<unknown>(api.passkeys[':id'].remove.$post({ param, json: { confirmation } }))
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['passkeys'] })
      onClose()
    },
  })

  return (
    <Sheet title="Remove this passkey?" onClose={onClose} busy={remove.isPending}>
      <Panel>
        <h3 className="break-words font-semibold">{nameOf(passkey)}</h3>
        <p className="mt-1 text-muted text-sm">
          It will no longer open this wallet. Confirm with another passkey of this wallet, which shows that you can
          still get in without this one.
        </p>
      </Panel>
      <p className="text-muted text-sm">
        Devices that are signed in stay signed in. You can sign them out in the settings. Your device or password
        manager also keeps the passkey until you delete it there.
      </p>
      <ErrorMessage error={remove.error} />
      <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
        <Fingerprint size={20} />
        {remove.isPending ? 'One moment…' : 'Confirm and remove'}
      </Button>
    </Sheet>
  )
}

/** Asks for a passkey of the wallet. What it signs is only valid for this one change. */
export async function confirm(optionsJSON: PublicKeyCredentialRequestOptionsJSON) {
  try {
    return await startAuthentication({ optionsJSON })
  } catch (error) {
    throw new Error('Nothing was changed, as you did not confirm it with a passkey of this wallet.', { cause: error })
  }
}
