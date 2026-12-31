import { type ChildProcess, spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const file = (path: string) => new URL(`../../../${path}`, import.meta.url).pathname

/** One that nobody uses, so that several worktrees can run the tests at once. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, () => {
      const address = server.address()
      server.close(() =>
        address && typeof address === 'object' ? resolve(address.port) : reject(new Error('No port'))
      )
    })
  })

async function untilReady(server: ChildProcess, url: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`The server for ${url} stopped`)
    const response = await fetch(url).catch(() => undefined)
    if (response?.ok) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${url} does not respond`)
}

/**
 * Starts the wallet as it is deployed, so one server with the built web app, and the test parties. Both only get the
 * settings that are here, and not those in `apps/api/.env`.
 */
export default async function startServers() {
  if (!existsSync(file('apps/web/dist/index.html'))) throw new Error('Build the web app first, with pnpm build')
  const [walletPort, partiesPort] = [await freePort(), await freePort()]
  const walletUrl = `http://localhost:${walletPort}`
  const partiesUrl = `http://localhost:${partiesPort}`
  const directory = await mkdtemp(join(tmpdir(), 'nefolio-browser-tests-'))

  const servers: ChildProcess[] = []
  const start = (script: string, env: Record<string, string>) => {
    const server = spawn(process.execPath, [file(script)], {
      env: { PATH: process.env.PATH, ...env },
      // Only what goes wrong
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    servers.push(server)
    return server
  }
  const stop = async () => {
    await Promise.all(
      servers.map(async (server) => {
        if (server.exitCode !== null || server.signalCode !== null) return
        const stopped = new Promise((resolve) => server.once('exit', resolve))
        server.kill()
        await stopped
      })
    )
    await rm(directory, { recursive: true, force: true })
  }

  // Playwright only calls `stop` for an interrupt. The servers would else run on when a task is stopped
  process.once('SIGTERM', () => {
    for (const server of servers) server.kill()
    rmSync(directory, { recursive: true, force: true })
    process.exit(143)
  })

  try {
    const parties = start('packages/test-parties/src/main.ts', {
      TEST_PARTIES_PORT: String(partiesPort),
      WALLET_URL: walletUrl,
    })
    const wallet = start('apps/api/src/main.ts', {
      NODE_ENV: 'production',
      PORT: String(walletPort),
      WEB_URL: walletUrl,
      DATABASE_URL: `file:${join(directory, 'wallet.db')}`,
      AUTH_SECRET: randomBytes(32).toString('base64'),
      KEY_ENCRYPTION_SECRET: randomBytes(32).toString('base64'),
      // The tests send the header of a proxy, see `extraHTTPHeaders` in `wallet.ts`
      TRUSTED_PROXIES: '1',
      ALLOW_LOCAL_PARTIES: 'true',
      TRUST_LISTS: ['pid', 'access', 'registration'].map((list) => `${partiesUrl}/trust/${list}.jwt`).join(' '),
      CATALOGS: `${partiesUrl}/catalog.json`,
      VAPID_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'P-256' })
        .privateKey.export({ type: 'pkcs8', format: 'der' })
        .toString('base64'),
    })
    await Promise.all([untilReady(parties, partiesUrl), untilReady(wallet, `${walletUrl}/api/health`)])
  } catch (error) {
    await stop()
    throw error
  }

  // The tests run in other processes, which get these
  process.env.WALLET_URL = walletUrl
  process.env.TEST_PARTIES_URL = partiesUrl
  return stop
}
