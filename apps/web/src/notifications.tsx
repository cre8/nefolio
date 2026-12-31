import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { unwrap } from '@wallet/client'
import { Bell, BellOff } from 'lucide-react'
import { api, auth } from './api.ts'
import { reportMistake } from './monitoring.ts'
import { Button, ErrorMessage, Panel } from './ui.tsx'

/** Nothing when the browser can't show them. Without a service worker there is none in development either. */
async function pushManager() {
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) return undefined
  return (await navigator.serviceWorker.getRegistration())?.pushManager
}

const currentSubscription = async () => (await pushManager())?.getSubscription()

/** The server only tells hashes of the addresses, as whoever has one can try to send to it. */
const idOf = async ({ endpoint }: PushSubscription) =>
  toBase64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)))

const toBase64Url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

async function save(subscription: PushSubscription) {
  const { endpoint = '', keys: { p256dh = '', auth = '' } = {} } = subscription.toJSON()
  await unwrap<unknown>(api.push.subscriptions.$post({ json: { endpoint, keys: { p256dh, auth } } }))
}

async function load() {
  const { publicKey, subscriptions } = await unwrap(api.push.$get())
  if (!publicKey) return { publicKey, supported: false, on: false }
  const subscription = await currentSubscription()
  const id = subscription && (await idOf(subscription))
  const key = subscription?.options.applicationServerKey
  // With another key of the server nothing arrives, so the user has to turn it on again
  const known = key && toBase64Url(key) === publicKey ? subscriptions.find((other) => other.id === id) : undefined
  // The user signed in again. It has to belong to this session, so that it ends with it
  if (subscription && known && !known.current) await save(subscription)
  return { publicKey, supported: (await pushManager()) !== undefined, on: known !== undefined }
}

const QUERY = { queryKey: ['push'], queryFn: load }

/** Also when the user doesn't open the settings. */
export const useSyncedNotifications = () => void useQuery({ ...QUERY, staleTime: Number.POSITIVE_INFINITY })

async function turnOn(publicKey: string) {
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new Error('The browser does not allow notifications of Nefolio. You can change that in its settings.')
  }
  // One of another user, or for an earlier key of the server
  await turnOff()
  const manager = await pushManager()
  const subscription = await manager?.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
  if (subscription) await save(subscription)
}

async function turnOff() {
  const subscription = await currentSubscription()
  if (!subscription) return
  const id = await idOf(subscription)
  // Each of them is enough, so one that fails must not prevent the other
  await Promise.all([
    subscription.unsubscribe(),
    unwrap<unknown>(api.push.subscriptions[':id'].$delete({ param: { id } })),
  ])
}

/** The next user of this browser must not get the notifications of this one. */
export async function signOut() {
  await turnOff().catch(reportMistake)
  return auth.signOut()
}

export function Notifications() {
  const queryClient = useQueryClient()
  const { data, error } = useQuery(QUERY)
  const publicKey = data?.publicKey
  const change = useMutation({
    mutationFn: (on: boolean) => (on ? turnOn(publicKey ?? '') : turnOff()),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['push'] }),
  })
  if (!data && error) {
    return (
      <Panel>
        <h3 className="mb-3 font-semibold">Notifications</h3>
        <ErrorMessage error={error} />
      </Panel>
    )
  }
  // The server doesn't send any
  if (!data || !publicKey) return null

  const Icon = data.on ? BellOff : Bell
  return (
    <Panel>
      <h3 className="font-semibold">Notifications</h3>
      <p className="mt-1 text-muted text-sm">
        Get told on this device when a credential that you wait for arrives, or when one can't be added or renewed. The
        notification doesn't say which one.
      </p>
      <ErrorMessage error={change.error} />
      {data.supported ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={() => change.mutate(!data.on)} disabled={change.isPending}>
            <Icon size={18} />
            {data.on ? 'Turn off notifications' : 'Turn on notifications'}
          </Button>
        </div>
      ) : (
        <p className="mt-3 text-sm">
          This browser can't show them. On an iPhone or iPad, add Nefolio to the Home Screen and open it from there.
        </p>
      )}
    </Panel>
  )
}
