import type { MistakeResult } from '@wallet/core'

/**
 * The body of a successful response. Otherwise throws with the message of the API, and its error code as the `cause`. The
 * `logId` is for `logIdOf`, and the `mistake` for `mistakeOf`.
 */
export async function unwrap<T>(request: Promise<{ ok: boolean; status: number; json(): Promise<T> }>): Promise<T> {
  const response = await request
  if (response.ok) return response.status === 204 ? (undefined as T) : response.json()
  const body = (await response.json().catch(() => undefined)) as
    | { message?: string; error?: string; log?: string; mistake?: MistakeResult }
    | undefined
  const message = body?.message ?? `The wallet server returned status ${response.status}`
  throw Object.assign(new Error(message, { cause: body?.error }), { logId: body?.log, mistake: body?.mistake })
}
