import { passkeyClient } from '@better-auth/passkey/client'
import type { AppType } from '@wallet/api'
import { createAuthClient } from 'better-auth/react'
import { hc } from 'hono/client'

export const api = hc<AppType>(window.location.origin).api
export const auth = createAuthClient({ plugins: [passkeyClient()] })
