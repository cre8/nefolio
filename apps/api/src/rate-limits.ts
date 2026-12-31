/** How often something can be done: `burst` times at once, and `perMinute` in the long run. */
interface Limit {
  burst: number
  perMinute: number
}

/** The least recently used ones are forgotten above it, which only gives them their full burst again. */
const MAX_KEYS = 10_000

/** Per user, unless noted otherwise. Far above what several open clients cause, but a script in a loop gets there. */
export const LIMITS = {
  /**
   * Everything. A client asks about every two seconds while it waits for a credential, and else once a minute. A new one
   * also loads two images for each credential, or for each of up to 200 in a catalog.
   */
  api: { burst: 1000, perMinute: 600 },
  /** The images of credentials. The server has to keep those with a hash in memory until it checked them. */
  images: { burst: 200, perMinute: 200 },
  /** What the user starts and what makes the wallet send requests to others. A credential takes two or three of these. */
  requests: { burst: 60, perMinute: 60 },
  /** What clients do by themselves for each credential, or once a minute, and what also asks the issuers. */
  background: { burst: 300, perMinute: 120 },
  /** Showing or exporting a protocol log with everything, which can be large and has to be decrypted and decoded. */
  fullLogs: { burst: 10, perMinute: 20 },
  /** Per network of the client. Many can share one, for example at an event. */
  newWallets: { burst: 60, perMinute: 1 },
  /** Per network of an issuer, which can look at the status lists for each wallet. They are kept once signed. */
  statusList: { burst: 300, perMinute: 120 },
} satisfies Record<string, Limit>

/** Returns after how many seconds to try again, or `undefined` when it is allowed now. */
export type RateLimiter = (key: string) => number | undefined
export type RateLimits = Record<keyof typeof LIMITS, RateLimiter>

export class TooManyRequestsError extends Error {
  readonly retryAfter: number

  constructor(retryAfter: number) {
    const time = retryAfter < 120 ? `${retryAfter} s` : `${Math.ceil(retryAfter / 60)} min`
    super(`Too many requests. Try again in ${time}`)
    this.retryAfter = retryAfter
  }
}

export function createRateLimiter({ burst, perMinute }: Limit, maxKeys = MAX_KEYS): RateLimiter {
  const buckets = new Map<string, { left: number; at: number }>()

  return (key) => {
    const now = Date.now()
    const bucket = buckets.get(key) ?? { left: burst, at: now }
    const left = Math.min(burst, bucket.left + (Math.max(0, now - bucket.at) / 60_000) * perMinute)
    const allowed = left >= 1
    // Behind the others, so that the first one is the least recently used
    buckets.delete(key)
    const [oldest] = buckets.keys()
    if (oldest !== undefined && buckets.size >= maxKeys) buckets.delete(oldest)
    buckets.set(key, { left: allowed ? left - 1 : left, at: now })
    return allowed ? undefined : Math.ceil(((1 - left) * 60) / perMinute)
  }
}

/** In memory, so each server and each isolate of Cloudflare counts for itself, and a restart forgets it. */
export const createRateLimits = (): RateLimits => ({
  api: createRateLimiter(LIMITS.api),
  images: createRateLimiter(LIMITS.images),
  requests: createRateLimiter(LIMITS.requests),
  background: createRateLimiter(LIMITS.background),
  fullLogs: createRateLimiter(LIMITS.fullLogs),
  newWallets: createRateLimiter(LIMITS.newWallets),
  statusList: createRateLimiter(LIMITS.statusList),
})
