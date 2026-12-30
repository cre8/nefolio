import { useQuery } from '@tanstack/react-query'
import { type CredentialView, displayOf, unwrap } from '@wallet/client'
import { api } from './api.ts'

export const useCredentialList = () =>
  useQuery({ queryKey: ['credentials'], queryFn: () => unwrap(api.credentials.$get()) as Promise<CredentialView[]> })

/** The names of the credentials in the wallet, by their id, in the language of the user. */
export function useCredentialNames(): (id: string) => string | undefined {
  const { data: credentials = [] } = useCredentialList()
  return (id) => {
    const credential = credentials.find((credential) => credential.id === id)
    return credential && displayOf(credential).name
  }
}
