import { lookup } from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import type { WalletOptions } from '@wallet/core'
import { Agent, buildConnector, fetch as undiciFetch } from 'undici'

const TIMEOUT_MS = 15_000

/** Everything that is not a public unicast address, from the IANA special-purpose address registries. */
const blocked = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4')
}

/** Of IPv6 only 2000::/3 is public, without the ranges in it that embed an IPv4 address or are for documentation. */
const publicIpv6 = new BlockList()
publicIpv6.addSubnet('2000::', 3, 'ipv6')
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6')
}

export function isPublicAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 4) return !blocked.check(address, 'ipv4')
  return version === 6 && publicIpv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

/** Like `lookup`, but only finds public addresses. */
const lookupPublic: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, [])
    const allowed = addresses.filter(({ address }) => isPublicAddress(address))
    if (!allowed[0]) return callback(new Error('The host has no public address'), [])
    if (options.all) return callback(null, allowed)
    callback(null, allowed[0].address, allowed[0].family)
  })
}

/**
 * A fetch that can't reach internal addresses. The wallet requests URLs from links the user pastes, so without this
 * anyone could make the server request its own network or the metadata service of its cloud.
 *
 * The address is checked when connecting, which also covers redirects and names that resolve differently later on.
 */
export function createSafeFetch(): WalletOptions['fetch'] {
  const connect = buildConnector({ lookup: lookupPublic })
  const dispatcher = new Agent({
    connect: (options, callback) => {
      if (options.protocol !== 'https:') return callback(new Error('Only https is allowed'), null)
      // An IP address in the URL is not looked up
      const host = options.hostname.replace(/^\[|\]$/g, '')
      if (isIP(host)) {
        if (!isPublicAddress(host)) return callback(new Error('The address is not public'), null)
        return connect(options, callback)
      }
      // `connect` looks it up again and checks what it gets. But it first prepares TLS, and with NODE_USE_SYSTEM_CA the first
      // time takes seconds, in which the server does nothing else. A name that is refused must not cause that
      lookupPublic(host, { all: true }, (error) => {
        if (error) return callback(error, null)
        connect(options, callback)
      })
    },
  })

  return (async (url: string | URL, init?: object) =>
    undiciFetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...init,
      dispatcher,
    })) as unknown as WalletOptions['fetch']
}
