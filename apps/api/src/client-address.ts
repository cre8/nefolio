import { isIP } from 'node:net'

/** How `app.ts` tells `auth.ts` the address. It is always replaced, so what a client sends in it is never used. */
export const CLIENT_ADDRESS_HEADER = 'x-nefolio-client-address'

/**
 * The address of the client. `socketAddress` is who connected, which is the last proxy if there is one. Each proxy adds
 * who connected to it at the end of `X-Forwarded-For`, so only as many entries as there are proxies can be believed. What
 * is before them comes from the client.
 */
export function clientAddress(headers: Headers, socketAddress: string | undefined, trustedProxies: number) {
  const forwarded = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)
  const address = trustedProxies > 0 ? (forwarded.at(-trustedProxies) ?? forwarded[0]) : undefined
  return address && isIP(address) ? address : socketAddress
}

/** Who to count requests for. With IPv6 that is a /64, as a single client has all of its addresses. */
export function networkOf(address: string): string {
  const mapped = /^::ffff:([\d.]+)$/i.exec(address)?.[1]
  if (mapped) return mapped
  if (!address.includes(':')) return address
  const [start = '', end] = address.split('::')
  const groups = start.split(':').filter(Boolean)
  const last = end?.split(':').filter(Boolean) ?? []
  const missing = Array(Math.max(0, 8 - groups.length - last.length)).fill('0')
  const all = [...groups, ...missing, ...last]
  return `${all
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(':')}::/64`
}
