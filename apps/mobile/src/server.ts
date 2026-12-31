import { reloadAppAsync } from 'expo'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'

export const PUBLISHED_WALLET_URL = 'https://nefolio.eudi-wallet.dev'
/** The server that the app was built for. Android only opens the links of this one in the app. */
export const BUILD_WALLET_URL = process.env.EXPO_PUBLIC_WALLET_URL ?? PUBLISHED_WALLET_URL

const KEY = 'server'
/** Also in `app.config.ts`. */
const PACKAGE_NAME = 'dev.eudiwallet.nefolio'
const TIMEOUT_MS = 15_000

function readServer(): string {
  // The web version is served by its server
  if (Platform.OS === 'web') return BUILD_WALLET_URL
  try {
    return SecureStore.getItem(KEY) || BUILD_WALLET_URL
  } catch {
    // Android lost the key of the storage, and with it the session
    return BUILD_WALLET_URL
  }
}

/** The origin of the server with the wallet. It stays the same while the app runs, as `changeServer` starts it again. */
export const WALLET_URL = readServer()

/** Each server has a session of its own, so that no other one is ever sent its cookies. */
export const STORAGE_PREFIX =
  WALLET_URL === BUILD_WALLET_URL ? 'wallet' : `wallet-${new URL(WALLET_URL).host.replaceAll(/[^\w.-]/g, '_')}`

/** The origin of what the user typed, which can be without `https://`. */
export function parseServer(input: string): string {
  const text = input.trim()
  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    throw new Error('This is not the address of a server.')
  }
  if (url.protocol !== 'https:') throw new Error('The server needs https, as passkeys only work with it.')
  return url.origin
}

/** Finds out whether there is a wallet that this app can sign in to, as Android doesn't say why a passkey fails. */
export async function checkServer(origin: string): Promise<void> {
  const load = async (path: string): Promise<unknown> => {
    const response = await fetch(origin + path, { credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(
      (cause) => {
        throw new Error('The server could not be reached.', { cause })
      }
    )
    return response.json().catch(() => undefined)
  }
  const health = (await load('/api/health')) as { status?: unknown } | undefined
  if (health?.status === 'unavailable') throw new Error('The wallet on this server is not available at the moment.')
  if (health?.status !== 'ok') throw new Error('There is no Nefolio wallet on this server.')

  const apps = await load('/.well-known/assetlinks.json')
  const accepted =
    Array.isArray(apps) && apps.some((app) => (app as AssetLink | null)?.target?.package_name === PACKAGE_NAME)
  if (!accepted) throw new Error('This server does not accept the Android app. Its operator may have to update it.')
}

type AssetLink = { target?: { package_name?: string } }

/** Checks and keeps the server, and starts the app again with it. */
export async function changeServer(origin: string): Promise<void> {
  if (origin === BUILD_WALLET_URL) await SecureStore.deleteItemAsync(KEY)
  else {
    await checkServer(origin)
    await SecureStore.setItemAsync(KEY, origin)
  }
  await reloadAppAsync('The server was changed')
}
