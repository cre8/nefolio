import type { DcApiRequest } from '@wallet/core'

/**
 * The credential offer in what Android passes on from `navigator.credentials.create`. `json` is made by `ReceiveActivity.kt`,
 * with the website that Android reports.
 */
export function readOffer(json: string | null): DcApiRequest {
  if (!json) throw new Error('The request of the website could not be read.')
  const { origin, request } = JSON.parse(json) as { origin: string | null; request: { requests?: unknown } }
  // An app that asks for itself has no website to show
  if (!origin) throw new Error('This wallet only answers websites, and this request is from an app.')

  const requests = Array.isArray(request.requests) ? request.requests : []
  const offer = requests.find((entry) => entry?.protocol === 'openid4vci-v1')
  if (typeof offer?.data !== 'object' || offer.data === null) {
    throw new Error('This wallet does not support the protocol of this request.')
  }
  return { protocol: offer.protocol, data: offer.data, origin }
}
