import { createFetcher } from '@openid4vc/utils'
import { IdentityCommonError } from '@owf/identity-common'
import type { WalletFetch } from './callbacks.ts'

/** For metadata, keys and web pages. The libraries have limits of their own for what they load, by default 10 MB. */
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024
/** For the logo or background of a card. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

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

/** An image of a credential, or `undefined` when it can't be loaded. Then the card is shown without it. */
export async function fetchImage(fetch: WalletFetch, url: string): Promise<Response | undefined> {
  try {
    const response = await limitedFetch(fetch, url, { headers: { Accept: 'image/*' } }, MAX_IMAGE_BYTES)
    return response.ok ? response : undefined
  } catch (error) {
    console.warn(`Could not load the image ${url}: ${error instanceof Error ? error.message : error}`)
    return undefined
  }
}
