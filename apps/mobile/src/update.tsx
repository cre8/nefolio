import { useQuery } from '@tanstack/react-query'
import { findNewerBuild } from '@wallet/client'
import Constants from 'expo-constants'
import { BUILD_WALLET_URL, PUBLISHED_WALLET_URL, WALLET_URL } from './server.ts'
import { Link, Panel, Text } from './ui.tsx'

// An app that was built for another server has the build numbers of another repository
const build = BUILD_WALLET_URL === PUBLISHED_WALLET_URL ? Constants.expoConfig?.android?.versionCode : undefined

/** The number of a newer build that can be downloaded. When the check fails there is none, and nobody has to know. */
export function useNewerBuild() {
  const { data } = useQuery({
    queryKey: ['newer-build'],
    queryFn: () => findNewerBuild(build),
    // GitHub allows 60 requests per hour for everyone with the same IP address
    staleTime: 60 * 60_000,
  })
  return data
}

export function UpdateNotice() {
  const newerBuild = useNewerBuild()
  if (!newerBuild) return null
  return (
    <Panel style={{ marginBottom: 16 }}>
      <Text weight="600">Build {newerBuild} is available</Text>
      <Link url={`${WALLET_URL}/get`}>Open the download page</Link>
    </Panel>
  )
}
