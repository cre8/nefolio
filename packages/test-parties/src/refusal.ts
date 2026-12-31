import type { Context } from 'hono'

/** What an endpoint of the issuer answers when a proof of the wallet is wrong. */
export class Refusal extends Error {
  readonly code: string
  readonly status: 400 | 401

  constructor(code: string, status: 400 | 401, message: string) {
    super(message)
    this.code = code
    this.status = status
  }

  respond(c: Context) {
    const header = this.status === 401 ? { 'WWW-Authenticate': `DPoP error="${this.code}"` } : undefined
    return c.json({ error: this.code, error_description: this.message }, this.status, header)
  }
}

/** Runs a check, and refuses the request with this code when it fails. */
export async function refuseWith<T>(code: string, status: 400 | 401, check: () => Promise<T>): Promise<T> {
  try {
    return await check()
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal(code, status, error instanceof Error ? error.message : String(error))
  }
}
