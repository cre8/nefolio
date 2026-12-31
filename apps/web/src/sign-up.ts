import { useEffect, useState } from 'react'
import { api } from './api.ts'

/** Whether the server lets people create a wallet. `undefined` until it answered. When it can't tell, it still decides. */
export function useSignUpAllowed(): boolean | undefined {
  const [allowed, setAllowed] = useState<boolean>()
  // Not a query, as signing out clears those just when the start page asks
  useEffect(() => {
    api['sign-up']
      .$get()
      .then(async (response) => setAllowed(!response.ok || (await response.json()).allowed))
      .catch(() => setAllowed(true))
  }, [])
  return allowed
}
