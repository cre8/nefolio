import { serve } from '@hono/node-server'
import { createTestParties } from './index.ts'

const port = Number(process.env.TEST_PARTIES_PORT ?? 3100)
const parties = await createTestParties({ baseUrl: `http://localhost:${port}` })

// Returns a fresh link on every request, to paste into the wallet
parties.app
  .get('/offer', (c) => c.text(parties.createOffer({ txCode: c.req.query('tx_code') })))
  .get('/request', (c) =>
    c.text(parties.createPresentationRequest({ signed: c.req.query('signed') !== undefined }).url)
  )

serve({ fetch: parties.app.fetch, port }, () => {
  console.log(`Credential offer:      curl http://localhost:${port}/offer   (?tx_code=1234 to require a code)`)
  console.log(`Presentation request:  curl http://localhost:${port}/request   (?signed for a signed request)`)
})
