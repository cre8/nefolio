import { useQuery } from '@tanstack/react-query'
import { unwrap } from '@wallet/client'
import { api } from './api.ts'
import { Panel, Text } from './ui.tsx'

export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: () => unwrap(api.settings.$get()) })

/** For a request, so that nobody wonders why a party is trusted, or misses that someone else changed something. */
export function OwnSetup() {
  const { data } = useSettings()
  if (!data || data.changes.length === 0) return null
  return (
    <Panel>
      <Text weight="600">Your own settings are used</Text>
      {data.changes.map((change) => (
        <Text key={change} size="sm" color="muted">
          {change}
        </Text>
      ))}
    </Panel>
  )
}
