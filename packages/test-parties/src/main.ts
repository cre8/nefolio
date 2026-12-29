import { serve } from '@hono/node-server'
import { createTestParties, MDOC_DCQL_QUERY } from './index.ts'

const port = Number(process.env.TEST_PARTIES_PORT ?? 3100)
const parties = await createTestParties({ baseUrl: `http://localhost:${port}` })

const isMdoc = (format: string | undefined) => format === 'mdoc'

// Returns a fresh link on every request, to paste into the wallet
parties.app
  .get('/offer', (c) =>
    c.text(
      parties.createOffer({
        txCode: c.req.query('tx_code'),
        configurationId: isMdoc(c.req.query('format')) ? 'pid-mdoc' : 'pid',
      })
    )
  )
  .get('/request', (c) =>
    c.text(
      parties.createPresentationRequest({
        signed: c.req.query('signed') !== undefined,
        dcqlQuery: isMdoc(c.req.query('format')) ? MDOC_DCQL_QUERY : undefined,
      }).url
    )
  )

serve({ fetch: parties.app.fetch, port }, () => {
  console.log(`Credential offer:      curl http://localhost:${port}/offer   (?tx_code=1234 to require a code)`)
  console.log(`Presentation request:  curl http://localhost:${port}/request   (?signed for a signed request)`)
  console.log('Add format=mdoc to either for an mdoc instead of an SD-JWT VC')
})
