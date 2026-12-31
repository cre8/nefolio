import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { type AddressInfo, connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { createTestParties } from '@wallet/test-parties'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openDatabase } from './db.ts'
import { credential, deferredCredential, historyEntry, user } from './schema.ts'
import { createSoftwarePasskey } from './software-passkey.ts'

/** The servers as they really run, as processes of their own. Starting one takes a while on a busy computer. */
const TIMEOUT_MS = 60_000

let folder: string
const stopped: (() => unknown)[] = []

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'nefolio-'))
  stopped.push(() => rmSync(folder, { recursive: true }))
})
afterEach(async () => {
  for (const stop of stopped.splice(0).reverse()) await stop()
})

async function freePort(): Promise<number> {
  const server = createServer().listen(0)
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function start(args: string[], env: Record<string, string> = {}) {
  const port = await freePort()
  const origin = `http://localhost:${port}`
  const child: ChildProcess = spawn(process.execPath, args, {
    // Not what is set here, such as NODE_ENV
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      WEB_URL: origin,
      DATABASE_URL: `file:${folder}/${port}.db`,
      NODE_ENV: 'production',
      ...env,
    },
  })
  let output = ''
  child.stdout?.on('data', (data) => {
    output += data
  })
  child.stderr?.on('data', (data) => {
    output += data
  })
  const exited = once(child, 'exit')
  stopped.push(async () => {
    child.kill('SIGKILL')
    await exited
  })
  // They print it once they listen
  await vi.waitFor(() => expect(output).toContain(String(port)), { timeout: TIMEOUT_MS, interval: 50 })
  return {
    port,
    origin,
    child,
    output: () => output,
    /** The exit code and signal. */
    exited,
    database: `file:${folder}/${port}.db`,
  }
}

const main = new URL('main.ts', import.meta.url).pathname
const startWallet = (env: Record<string, string> = {}) =>
  start([main], {
    AUTH_SECRET: 'a'.repeat(32),
    ALLOW_LOCAL_PARTIES: 'true',
    TRUST_LISTS: 'none',
    CATALOGS: 'none',
    ...env,
  })

async function signUp(origin: string) {
  const passkey = await createSoftwarePasskey('alice')
  const options = await fetch(`${origin}/api/auth/passkey/generate-register-options?name=alice&context=alice`)
  const cookies = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ')
  const response = await fetch(`${origin}/api/auth/passkey/verify-registration`, {
    method: 'POST',
    headers: { origin, cookie: cookies(options), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      response: await passkey.register((await options.json()) as never, { origin }),
      name: 'alice',
      createSession: true,
    }),
  })
  expect(response.status).toBe(200)
  const cookie = cookies(response)
  return (path: string, body: unknown, signal?: AbortSignal) =>
    fetch(`${origin}/api${path}`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
}

function signal() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** An issuer that only answers with the credential once it is told to. */
async function startSlowIssuer(walletOrigin: string, path = '/issuer/credential') {
  const port = await freePort()
  const parties = await createTestParties({
    baseUrl: `http://localhost:${port}`,
    trustedWalletProviders: async () => [
      await (await fetch(`${walletOrigin}/api/wallet-provider/certificate.pem`)).text(),
    ],
  })
  const asked = signal()
  const answer = signal()
  const server = serve({
    port,
    fetch: async (request) => {
      if (new URL(request.url).pathname === path) {
        asked.resolve()
        await answer.promise
      }
      return parties.app.fetch(request)
    },
  })
  stopped.push(() => {
    answer.resolve()
    return new Promise((resolve) => server.close(resolve))
  })
  return { parties, asked: asked.promise, answer: answer.resolve }
}

test.each([
  ['the client waits', false],
  ['the client is gone', true],
])(
  'finishes an issuance before it stops, when %s',
  async (_name, leaves) => {
    const wallet = await startWallet()
    const issuer = await startSlowIssuer(wallet.origin)
    const post = await signUp(wallet.origin)
    const offer = (await (await post('/requests', { input: issuer.parties.createOffer() })).json()) as { id: string }
    const client = new AbortController()
    const approval = post(`/requests/${offer.id}/approve`, {}, client.signal).then(
      ({ status }) => status,
      () => 'gone'
    )
    await issuer.asked

    if (leaves) client.abort()
    wallet.child.kill('SIGTERM')
    await vi.waitFor(() => expect(wallet.output()).toContain('SIGTERM: stopping'), { timeout: 10_000 })
    await expect(fetch(`${wallet.origin}/api/health`)).rejects.toThrow()
    expect(wallet.child.exitCode).toBeNull()

    issuer.answer()
    expect(await approval).toBe(leaves ? 'gone' : 200)
    expect(await wallet.exited).toEqual([0, null])
    const db = await openDatabase(wallet.database)
    expect(await db.select().from(credential)).toHaveLength(1)
    db.$client.close()
  },
  TIMEOUT_MS
)

test(
  'asks for a deferred credential by itself, and finishes that before it stops',
  async () => {
    const wallet = await startWallet()
    const issuer = await startSlowIssuer(wallet.origin, '/issuer/deferred')
    const post = await signUp(wallet.origin)
    const input = issuer.parties.createOffer({ deferSeconds: 1 })
    const offer = (await (await post('/requests', { input })).json()) as { id: string }
    expect((await post(`/requests/${offer.id}/approve`, {})).status).toBe(200)
    const db = await openDatabase(wallet.database)
    await db.update(deferredCredential).set({ nextCheckAt: 0 })
    await issuer.asked

    wallet.child.kill('SIGTERM')
    await vi.waitFor(() => expect(wallet.output()).toContain('SIGTERM: stopping'), { timeout: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(wallet.child.exitCode).toBeNull()
    issuer.answer()
    expect(await wallet.exited).toEqual([0, null])
    expect(await db.select().from(credential)).toHaveLength(1)
    expect(await db.select().from(historyEntry)).toMatchObject([{ data: { status: 'completed', unseen: true } }])
    db.$client.close()
  },
  TIMEOUT_MS
)

test(
  'deletes abandoned wallets when the operator set it, and says how many',
  async () => {
    const wallet = await startWallet({ ABANDONED_WALLET_DAYS: '90' })
    expect(wallet.output()).toContain('Wallets that nobody used for 90 days are deleted for good')
    const db = await openDatabase(wallet.database)
    const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000)
    const row = (id: string) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: old, updatedAt: old })
    await db.insert(user).values([{ ...row('abandoned'), lastUsedAt: old }, row('used')])
    const line = 'Wallets deleted for good, as nobody used them any more: 1'
    await vi.waitFor(() => expect(wallet.output()).toContain(line), { timeout: 20_000, interval: 50 })
    expect(await db.select().from(user)).toMatchObject([{ id: 'used' }])
    db.$client.close()
  },
  TIMEOUT_MS
)

const signer = { SIGNER_URL: 'http://localhost:1', SIGNER_TOKEN: 't'.repeat(32) }
test.each([
  ['ABANDONED_WALLET_DAYS', '30', {}],
  ['ABANDONED_EMPTY_WALLET_DAYS', '1', {}],
  // The signer would refuse it
  ['ABANDONED_EMPTY_WALLET_DAYS', '30', signer],
  ['VAPID_PRIVATE_KEY', 'nothing', {}],
])(
  'does not start with a wrong %s',
  async (name, value, more) => {
    const settings = { AUTH_SECRET: 'a'.repeat(32), DATABASE_URL: ':memory:', PORT: String(await freePort()), ...more }
    const env = { PATH: process.env.PATH, ...settings, [name]: value }
    const child = spawn(process.execPath, [main], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let output = ''
    child.stderr.on('data', (data) => {
      output += data
    })
    const [code] = await once(child, 'exit')
    expect(code).not.toBe(0)
    expect(output).toContain(name)
  },
  TIMEOUT_MS
)

test(
  'the signer stops at once when nothing is in progress, also with a connection that is open',
  async () => {
    const signer = await start([new URL('signer-main.ts', import.meta.url).pathname], {
      SIGNER_TOKEN: 't'.repeat(32),
      KEY_ENCRYPTION_SECRET: 'k'.repeat(32),
    })
    expect(await (await fetch(`${signer.origin}/health`)).json()).toEqual({ status: 'ok' })
    const socket = connect(signer.port, 'localhost').on('error', () => {})
    await once(socket, 'connect')
    const started = Date.now()
    signer.child.kill('SIGINT')
    expect(await signer.exited).toEqual([0, null])
    // Far less than the 10 seconds that it would wait for a request
    expect(Date.now() - started).toBeLessThan(5000)
  },
  TIMEOUT_MS
)

test(
  'gives up on a request that takes too long, and still closes the database',
  async () => {
    const script = `
      const { serve } = await import(${JSON.stringify(new URL('serve.ts', import.meta.url).href)})
      serve({
        port: Number(process.env.PORT),
        stopWithinMs: 300,
        fetch: () => { console.log('received'); return new Promise(() => {}) },
        onListen: () => console.log(process.env.PORT),
        onStop: () => console.log('closed'),
      })`
    const server = await start(['--input-type=module', '-e', script])
    const request = fetch(server.origin).catch(() => 'cut off')
    await vi.waitFor(() => expect(server.output()).toContain('received'), { timeout: 10_000 })
    server.child.kill('SIGTERM')
    expect(await server.exited).toEqual([1, null])
    expect(await request).toBe('cut off')
    expect(server.output()).toContain('not finished after 0.3 seconds')
    expect(server.output()).toContain('closed')
  },
  TIMEOUT_MS
)

test(
  'sends a response to the end when the client is slow, and closes what is idle',
  async () => {
    const size = 20_000_000
    const script = `
      const { serve } = await import(${JSON.stringify(new URL('serve.ts', import.meta.url).href)})
      serve({
        port: Number(process.env.PORT),
        stopWithinMs: 30_000,
        fetch: () => new Response(new Uint8Array(${size})),
        onListen: () => console.log(process.env.PORT),
        onStop: () => {},
      })`
    const server = await start(['--input-type=module', '-e', script])
    const idle = connect(server.port, 'localhost').on('error', () => {})
    await once(idle, 'connect')
    const slow = connect(server.port, 'localhost')
    slow.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
    await once(slow, 'readable')
    server.child.kill('SIGTERM')
    await once(idle.resume(), 'close')
    expect(server.child.exitCode).toBeNull()

    let received = 0
    slow.on('data', (data) => {
      received += data.length
    })
    await once(slow, 'close')
    expect(received).toBeGreaterThan(size)
    expect(await server.exited).toEqual([0, null])
  },
  TIMEOUT_MS
)

test(
  'limits each client behind the proxy by itself, whatever address it claims to have',
  async () => {
    const { origin } = await startWallet({ TRUSTED_PROXIES: '1' })
    const send = (path: string, address: string, attempt: number) =>
      fetch(`${origin}/api/auth${path}`, {
        headers: { 'X-Forwarded-For': `9.9.9.${attempt}, ${address}`, 'X-Nefolio-Client-Address': `8.8.8.${attempt}` },
      })
    const statuses = async (path: string, address: string, count: number) => {
      const responses = []
      for (let attempt = 0; attempt < count; attempt++) responses.push((await send(path, address, attempt)).status)
      return responses
    }

    const register = '/passkey/generate-register-options'
    expect(await statuses(register, '1.1.1.1', 61)).toEqual([...Array(60).fill(200), 429])
    const refused = await send(register, '1.1.1.1', 1)
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(30)
    expect(await refused.json()).toEqual({
      error: 'too_many_requests',
      message: expect.stringMatching(/^Too many requests. Try again in \d+ s$/),
    })
    expect((await send(register, '1.1.1.2', 1)).status).toBe(200)

    // The limits of Better Auth itself: 100 in ten seconds
    expect((await statuses('/get-session', '1.1.1.1', 130)).at(-1)).toBe(429)
    const limited = await send('/get-session', '1.1.1.1', 1)
    expect(limited.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect(await limited.json()).toMatchObject({ error: 'too_many_requests' })
    expect((await send('/get-session', '1.1.1.2', 1)).status).toBe(200)
  },
  TIMEOUT_MS
)

test(
  'keeps the connection after it refused a body, as a proxy sends the requests of others on it',
  async () => {
    const { origin } = await startWallet()
    // Has only one connection, as long as the server doesn't close it
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    stopped.push(() => agent.destroy())
    const send = (headers: Record<string, string | number>, body: Buffer) =>
      new Promise((resolve, reject) => {
        const sent = request(`${origin}/api/requests`, { method: 'POST', agent, headers }, (response) => {
          response.resume()
          response.on('end', () => resolve({ status: response.statusCode, reused: sent.reusedSocket }))
        })
        sent.on('error', reject)
        sent.end(body)
      })
    const large = Buffer.alloc(1.25 * 1024 * 1024, ' ')
    expect(await send({ 'Content-Length': large.length }, large)).toEqual({ status: 413, reused: false })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(await send({ 'Transfer-Encoding': 'chunked' }, large)).toEqual({ status: 413, reused: true })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(await send({ 'Content-Length': 2 }, Buffer.from('{}'))).toEqual({ status: 401, reused: true })
  },
  TIMEOUT_MS
)

test(
  'refuses a body that is too large, also when its size is not known in advance',
  async () => {
    const { origin } = await startWallet()
    const large = new ReadableStream({
      start(controller) {
        for (let index = 0; index < 20; index++) controller.enqueue(new Uint8Array(64 * 1024).fill(32))
        controller.close()
      },
    })
    const send = (body: BodyInit) =>
      fetch(`${origin}/api/auth/passkey/verify-registration`, {
        method: 'POST',
        headers: { origin, 'Content-Type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit)
    for (const body of [large, ' '.repeat(2 * 1024 * 1024)]) {
      const response = await send(body)
      expect(response.status).toBe(413)
      expect(await response.json()).toEqual({ error: 'too_large', message: 'The request is too large' })
    }
    // One of unknown size that is small enough gets to Better Auth
    const small = await send(new Blob([JSON.stringify({ response: {} })]).stream())
    expect(small.status).toBe(400)
  },
  TIMEOUT_MS
)
