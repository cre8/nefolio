import { type QueryClient, useQuery } from '@tanstack/react-query'
import { displayOf, unwrap } from '@wallet/client'
import type { CredentialView } from '@wallet/core'
import { api } from './api.ts'

export const useCredentialList = () =>
  useQuery({ queryKey: ['credentials'], queryFn: () => unwrap(api.credentials.$get()) as Promise<CredentialView[]> })

/** After anything that changes the credentials, as that is also in the activity. */
export const refreshWallet = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: ['credentials'] }),
    queryClient.invalidateQueries({ queryKey: ['history'] }),
  ])

/** The names of the credentials in the wallet, by their id, in the language of the user. */
export function useCredentialNames(): (id: string) => string | undefined {
  const { data: credentials = [] } = useCredentialList()
  return (id) => {
    const credential = credentials.find((credential) => credential.id === id)
    return credential && displayOf(credential).name
  }
}
