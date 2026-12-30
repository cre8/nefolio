import type { IncomingMessage, ServerResponse } from 'node:http'
import { serve as listen } from '@hono/node-server'

/** What is passed to `fetch` with a request. */
export interface NodeEnv {
  incoming: IncomingMessage
}

/**
 * Serves `fetch` until the process is told to stop. Then it accepts nothing new and finishes what it started, as an
 * issuance has already used up its one-time code, and a presentation may already be sent. That can take up to `stopWithinMs`.
 */
export function serve(options: {
  fetch: (request: Request, env: NodeEnv) => Response | Promise<Response>
  port: number
  stopWithinMs: number
  /** Called at the end, for example to close the database. */
  onStop: () => unknown
  onListen: () => void
}): void {
  const { fetch, port, stopWithinMs, onStop, onListen } = options
  /** The requests that are handled, also those whose client is gone, and the responses that are sent. */
  const active = new Set<unknown>()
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
          done(handling)
        }
      },
    },
    onListen
  )
  server.on('request', (_request: IncomingMessage, response: ServerResponse) => {
    active.add(response)
    response.once('close', () => done(response))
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
    // Connections without a request, such as those that a browser opens in advance
    if ('closeAllConnections' in server) server.closeAllConnections()
    try {
      await onStop()
    } catch (error) {
      console.error(error)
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
    server.close()
    if (active.size === 0) return void exit(0)
    setTimeout(() => {
      console.error(`Stopped with requests that were not finished after ${stopWithinMs / 1000} seconds`)
      exit(1)
    }, stopWithinMs)
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, stop)
}
