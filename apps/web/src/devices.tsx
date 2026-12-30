import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { describeDevice, unwrap } from '@wallet/client'
import { LogOut, Monitor, Smartphone } from 'lucide-react'
import { useState } from 'react'
import { api } from './api.ts'
import { Button, ErrorMessage, IconButton, OpenRow, Panel, Sheet } from './ui.tsx'

const useSessions = () => useQuery({ queryKey: ['sessions'], queryFn: () => unwrap(api.sessions.$get()) })

export function Devices() {
  const [open, setOpen] = useState(false)
  const { data, error } = useSessions()
  const others = data?.filter(({ current }) => !current).length

  return (
    <Panel>
      <h3 className="font-semibold">Signed-in devices</h3>
      <ErrorMessage error={error} />
      {others !== undefined && (
        <OpenRow
          title={others === 0 ? 'Only this device' : `This device and ${others} more`}
          detail="See where this wallet is open"
          onClick={() => setOpen(true)}
        />
      )}
      {open && <DevicesSheet onClose={() => setOpen(false)} />}
    </Panel>
  )
}

const dayOf = (time: number) => new Date(time).toLocaleDateString('en-GB', { dateStyle: 'medium' })

function DevicesSheet({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient()
  const { data = [] } = useSessions()
  /** Without an id, all others. */
  const signOut = useMutation({
    mutationFn: (id?: string) =>
      unwrap<unknown>(id ? api.sessions[':id'].$delete({ param: { id } }) : api.sessions.others.$delete()),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
  })
  const sessions = data.toSorted((a, b) => Number(b.current) - Number(a.current))

  return (
    <Sheet title="Signed-in devices" onClose={onClose}>
      <ErrorMessage error={signOut.error} />
      <Panel>
        <ul className="divide-y divide-line">
          {sessions.map(({ id, userAgent, createdAt, lastActiveAt, current }) => {
            const { name, mobile } = describeDevice(userAgent)
            const Icon = mobile ? Smartphone : Monitor
            return (
              <li key={id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                <Icon size={20} className="shrink-0 text-muted" />
                <div className="min-w-0 flex-1">
                  <p className="break-words font-medium">{name}</p>
                  <p className="text-muted text-sm">
                    {current ? 'This device' : `Last active ${dayOf(lastActiveAt)}`} · signed in {dayOf(createdAt)}
                  </p>
                </div>
                {!current && (
                  <IconButton
                    label={`Sign out ${name}`}
                    onClick={() => signOut.mutate(id)}
                    disabled={signOut.isPending}
                  >
                    <LogOut size={18} />
                  </IconButton>
                )}
              </li>
            )
          })}
        </ul>
      </Panel>
      {sessions.some(({ current }) => !current) && (
        <Button variant="secondary" onClick={() => signOut.mutate(undefined)} disabled={signOut.isPending}>
          <LogOut size={18} />
          Sign out all other devices
        </Button>
      )}
      <p className="text-center text-muted text-sm">A device that you sign out needs the passkey to get back in.</p>
    </Sheet>
  )
}
