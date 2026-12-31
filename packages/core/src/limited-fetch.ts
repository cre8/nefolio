import { createFetcher } from '@openid4vc/utils'
import { IdentityCommonError } from '@owf/identity-common'
import type { WalletFetch } from './callbacks.ts'
import { checkIntegrity } from './integrity.ts'
import type { WalletCrypto } from './types.ts'

/** For metadata, keys and web pages. The libraries have limits of their own for what they load, by default 10 MB. */
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024
/** For the logo or background of a card. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/** For one with a hash, as that is in memory until it is checked. */
const MAX_CHECKED_IMAGE_BYTES = 512 * 1024

/**
 * Loads what someone else publishes, and gives up when it is larger than `maxBytes`. That is counted while it is read, as
 * the server doesn't have to say how large it is. The response is in memory, so it can still be read afterwards.
 */
export async function limitedFetch(
  fetch: WalletFetch,
  url: string,
  init: Parameters<ReturnType<typeof createFetcher>>[1],
  maxBytes = MAX_DOCUMENT_BYTES
): Promise<Response> {
  try {
    const load = createFetcher({ fetch, fetchLimits: { maxResponseBytes: maxBytes } }, 'jwks')
    return (await load(url, init)) as unknown as Response
  } catch (error) {
    // The error of the library is about a 'jwks', whatever was loaded
    if (error instanceof Error && error.cause instanceof Error) throw error.cause
    if (error instanceof IdentityCommonError) throw new Error(`The response is larger than ${maxBytes / 1024} KB`)
    throw error
  }
}

/**
 * An image of a credential, or `undefined` when it can't be loaded. Then the card is shown without it. Only passed on and not
 * kept in memory, as a user can ask for many at once. So one that turns out to be too large on the way is cut off.
 */
export async function fetchImage(
  fetch: WalletFetch,
  url: string,
  maxBytes = MAX_IMAGE_BYTES
): Promise<Response | undefined> {
  try {
    const init = { headers: { Accept: 'image/*' } }
    const response = (await fetch(url, init, { type: 'jwks' })) as unknown as Response
    const { ok, headers, body } = response
    if (!ok || !body || Number(headers.get('content-length')) > maxBytes) {
      body?.cancel().catch(() => {})
      return undefined
    }
    const type = headers.get('content-type')
    return new Response(body.pipeThrough(atMost(maxBytes)), { headers: type ? { 'Content-Type': type } : {} })
  } catch (error) {
    console.warn(`Could not load the image ${url}: ${error instanceof Error ? error.message : error}`)
    return undefined
  }
}

/** The same for an image with a hash. So all of it is read before any of it is passed on. */
export async function fetchCheckedImage(
  fetch: WalletFetch,
  url: string,
  integrity: string,
  crypto: WalletCrypto
): Promise<Response | undefined> {
  const image = await fetchImage(fetch, url, MAX_CHECKED_IMAGE_BYTES)
  const bytes = await image?.arrayBuffer().catch(() => undefined)
  if (!image || !bytes) return undefined
  if (await checkIntegrity(new Uint8Array(bytes), integrity, crypto)) return new Response(bytes, image)
  console.warn(`The image ${url} is not what the issuer signed the hash of`)
  return undefined
}

function atMost(maxBytes: number) {
  let bytes = 0
  return new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      bytes += chunk.length
      if (bytes > maxBytes) controller.error(new Error(`The image is larger than ${maxBytes / 1024} KB`))
      else controller.enqueue(chunk)
    },
  })
}
