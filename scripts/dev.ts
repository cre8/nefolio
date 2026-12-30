/**
 * Starts the API, the web app and the test parties on ports that are free, so that several worktrees can run at once.
 *
 * The main checkout uses 5173, 3000 and 3100 if it can. A worktree starts one higher. `PORT` sets the port of the web app.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { parseEnv } from 'node:util'

const root = new URL('..', import.meta.url)

/** Connects instead of listening, as macOS lets a server listen next to one that uses the port on another address. */
const isUsed = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ port, host })
    socket.once('connect', () => resolve(true)).once('error', () => resolve(false))
    socket.once('connect', () => socket.destroy())
  })
const isFree = async (port: number) => !(await isUsed(port, '127.0.0.1')) && !(await isUsed(port, '::1'))

async function findPorts() {
  // In a worktree `.git` is a file
  const first = statSync(new URL('.git', root)).isFile() ? 1 : 0
  for (let offset = first; offset < 100; offset++) {
    const ports = { web: Number(process.env.PORT ?? 5173 + offset), api: 3000 + offset, parties: 3100 + offset }
    const toCheck = process.env.PORT ? [ports.api, ports.parties] : Object.values(ports)
    if ((await Promise.all(toCheck.map(isFree))).every(Boolean)) return ports
  }
  throw new Error('No free ports found')
}

const envFile = new URL('apps/api/.env', root)
if (!existsSync(envFile)) throw new Error('apps/api/.env is missing. Run pnpm setup:worktree, or see README.md')
const settings = parseEnv(readFileSync(envFile, 'utf8'))

const ports = await findPorts()
const webUrl = `http://localhost:${ports.web}`

// Variables that are set here win over those in `.env`. Only the addresses of the default ports are replaced
const withPorts = (value: string) =>
  value.replaceAll('http://localhost:5173', webUrl).replaceAll('localhost:3100', `localhost:${ports.parties}`)
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PORT: String(ports.api),
  WEB_PORT: String(ports.web),
  API_URL: `http://localhost:${ports.api}`,
  TEST_PARTIES_PORT: String(ports.parties),
  WALLET_URL: webUrl,
  WEB_URL: withPorts(process.env.WEB_URL ?? settings.WEB_URL ?? webUrl),
}
const trustLists = process.env.TRUST_LISTS ?? settings.TRUST_LISTS
if (trustLists) env.TRUST_LISTS = withPorts(trustLists)
const catalogs = process.env.CATALOGS ?? settings.CATALOGS
if (catalogs) env.CATALOGS = withPorts(catalogs)

console.log(`Wallet ${webUrl} · API ${env.API_URL} · test parties http://localhost:${ports.parties}`)

const filters = ['@wallet/api', '@wallet/web', '@wallet/test-parties'].flatMap((name) => ['--filter', name])
const child = spawn('pnpm', ['--parallel', ...filters, 'dev'], { cwd: root, env, stdio: 'inherit' })
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
child.on('exit', (code) => process.exit(code ?? 0))
