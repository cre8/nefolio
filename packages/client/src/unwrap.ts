/** The body of a successful response. Otherwise throws with the message of the API, and its error code as the `cause`. */
export async function unwrap<T>(request: Promise<{ ok: boolean; status: number; json(): Promise<T> }>): Promise<T> {
  const response = await request
  if (response.ok) return response.status === 204 ? (undefined as T) : response.json()
  const body = (await response.json().catch(() => undefined)) as { message?: string; error?: string } | undefined
  throw new Error(body?.message ?? `The wallet server returned status ${response.status}`, { cause: body?.error })
}
