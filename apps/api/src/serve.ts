import type { IncomingMessage, ServerResponse } from 'node:http'
import { Server, type Socket } from 'node:net'
import { serve as listen } from '@hono/node-server'
import { loggable } from './loggable.ts'

/** What is passed to `fetch` with a request. */
export interface NodeEnv {
  incoming: IncomingMessage
}

/**
 * Lets the rest of a body be read that nobody wants, as when a request is refused. The stream of the `Request` would pause it.
 * Then `@hono/node-server` closes the connection after half a second, which fails the next request that a client or a proxy
 * sends on it.
 */
function skipBody(incoming: IncomingMessage) {
  if (!incoming.readableEnded) incoming.removeAllListeners('data')
}

/**
 * Serves `fetch` until the process is told to stop. Then it accepts nothing new and finishes what it started, as an
 * issuance has already used up its one-time code, and a presentation may already be sent. That can take up to `stopWithinMs`.
 */
export function serve(options: {
  fetch: (request: Request, env: NodeEnv) => Response | Promise<Response>
  port: number
  stopWithinMs: number
  /** Called when it has to stop, for what else has to be finished before that. */
  finish?: () => Promise<unknown>
  /** Called at the end, for example to close the database. */
  onStop: () => unknown
  onListen: () => void
}): void {
  const { fetch, port, stopWithinMs, finish, onStop, onListen } = options
  /** The requests that are handled, also those whose client is gone, and the responses that are sent. */
  const active = new Set<unknown>()
  /** The connections without a request. Browsers keep them for later, or open them in advance. */
  const idle = new Set<Socket>()
  let stoppingSince: number | undefined
  let exiting = false

  const server = listen(
    {
      port,
      fetch: async (request, env) => {
        const handling = {}
        active.add(handling)
        try {
          return await fetch(request, env as NodeEnv)
        } finally {
          skipBody((env as NodeEnv).incoming)
          done(handling)
        }
      },
    },
    onListen
  )
  server.on('connection', (socket: Socket) => {
    idle.add(socket)
    socket.once('close', () => idle.delete(socket))
  })
  server.on('request', ({ socket }: IncomingMessage, response: ServerResponse) => {
    active.add(response)
    idle.delete(socket)
    response.once('close', () => {
      if (!socket.destroyed) idle.add(socket)
      done(response)
    })
    // Otherwise the client would send its next request on the same connection
    if (stoppingSince) response.setHeader('Connection', 'close')
  })

  function done(task: unknown) {
    active.delete(task)
    if (stoppingSince && active.size === 0) exit(0)
  }

  async function exit(code: number) {
    if (exiting) return
    exiting = true
    if ('closeAllConnections' in server) server.closeAllConnections()
    try {
      await onStop()
    } catch (error) {
      console.error(loggable(error))
    }
    process.exit(code)
  }

  function stop(signal: string) {
    if (stoppingSince) {
      // The second time someone is in a hurry. But Ctrl+C can arrive twice at once, from the terminal and from pnpm
      if (Date.now() - stoppingSince > 500) process.exit(1)
      return
    }
    stoppingSince = Date.now()
    console.log(`${signal}: stopping, with ${active.size > 0 ? 'requests' : 'no request'} in progress`)
    if (finish) {
      active.add(finish)
      finish()
        .catch((error) => console.error(loggable(error)))
        .finally(() => done(finish))
    }
    // Not `server.close()`, which also cuts off a response that is complete but not sent yet, as with a slow client
    Server.prototype.close.call(server)
    for (const socket of idle) socket.destroy()
    if (active.size === 0) return void exit(0)
    setTimeout(() => {
      console.error(`Stopped with something that was not finished after ${stopWithinMs / 1000} seconds`)
      exit(1)
    }, stopWithinMs)
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, stop)
}
