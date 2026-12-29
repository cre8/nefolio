import { serve } from '@hono/node-server'
import { type ConfigurationId, createTestParties, MDOC_DCQL_QUERY, OVERASKING_DCQL_QUERY } from './index.ts'

const port = Number(process.env.TEST_PARTIES_PORT ?? 3100)
// The wallet that runs next to it, as set up by `pnpm dev`
const walletUrl = process.env.WALLET_URL ?? 'http://localhost:5173'
const parties = await createTestParties({
  baseUrl: `http://localhost:${port}`,
  trustedWalletProviders: async () => {
    const response = await fetch(`${walletUrl}/api/wallet-provider/certificate.pem`)
    if (!response.ok) throw new Error(`Could not get the certificate of the wallet provider: ${response.status}`)
    return [await response.text()]
  },
})

const isMdoc = (format: string | undefined) => format === 'mdoc'
const configurationId = (mdoc: boolean, attested: boolean): ConfigurationId =>
  attested ? (mdoc ? 'pid-attestation-proof' : 'pid-attested') : mdoc ? 'pid-mdoc' : 'pid'

// Returns a fresh link on every request, to paste into the wallet
parties.app
  .get('/offer', (c) =>
    c.text(
      parties.createOffer({
        txCode: c.req.query('tx_code'),
        grant: c.req.query('signin') === undefined ? undefined : 'authorization_code',
        configurationId: configurationId(isMdoc(c.req.query('format')), c.req.query('attested') !== undefined),
      })
    )
  )
  .get('/request', (c) =>
    c.text(
      parties.createPresentationRequest({
        signed: c.req.query('signed') !== undefined,
        dcqlQuery: isMdoc(c.req.query('format'))
          ? MDOC_DCQL_QUERY
          : c.req.query('overask') !== undefined
            ? OVERASKING_DCQL_QUERY
            : undefined,
      }).url
    )
  )

serve({ fetch: parties.app.fetch, port }, () => {
  console.log(
    `Credential offer:      curl http://localhost:${port}/offer   (?tx_code=1234 for a code, ?signin to sign in at the issuer, ?attested to require a key attestation)`
  )
  console.log(
    `Presentation request:  curl http://localhost:${port}/request   (?signed for a signed request, ?signed&overask to ask for more than registered)`
  )
  console.log('Add format=mdoc to either for an mdoc instead of an SD-JWT VC')
})
