import { passkeyClient } from '@better-auth/passkey/client'
import type { AppType } from '@wallet/api'
import { createAuthClient } from 'better-auth/react'
import { hc } from 'hono/client'

export const api = hc<AppType>(window.location.origin).api
export const auth = createAuthClient({ plugins: [passkeyClient()] })

/** The body of a successful response. Otherwise throws with the message of the API. */
export async function unwrap<T>(request: Promise<{ ok: boolean; status: number; json(): Promise<T> }>): Promise<T> {
  const response = await request
  if (response.ok) return response.status === 204 ? (undefined as T) : response.json()
  const body = (await response.json().catch(() => undefined)) as { message?: string } | undefined
  throw new Error(body?.message ?? `The wallet server returned status ${response.status}`)
}
