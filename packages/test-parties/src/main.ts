import { serve } from '@hono/node-server'
import { html } from 'hono/html'
import {
  type ConfigurationId,
  createTestParties,
  DEFAULT_DCQL_QUERY,
  LOGIN,
  MDOC_DCQL_QUERY,
  OVERASKING_DCQL_QUERY,
  PAYMENT,
  withCard,
  withMultiple,
  withoutHolderBinding,
} from './index.ts'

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
  loadStatusList: async (uri) => {
    // The address comes from the attestation, which was verified before
    const response = await fetch(uri)
    if (!response.ok) throw new Error(`Could not get the status list of the wallet provider: ${response.status}`)
    return response.text()
  },
})
parties.settings.refreshTokens = true
// So that a revoked wallet shows once its credentials are looked at
parties.settings.recheckWallets = true
parties.settings.encryption = 'supported'

const isMdoc = (format: string | undefined) => format === 'mdoc'
const configurationId = (mdoc: boolean, attested: boolean): ConfigurationId =>
  attested ? (mdoc ? 'pid-attestation-proof' : 'pid-attested') : mdoc ? 'pid-mdoc' : 'pid'

// Returns a fresh link on every request, to paste into the wallet
parties.app
  .get('/offer', (c) =>
    c.text(
      parties.createOffer({
        txCode: c.req.query('tx_code'),
        deferSeconds: c.req.query('deferred') === undefined ? undefined : Number(c.req.query('deferred')) || 15,
        grant: c.req.query('signin') === undefined ? undefined : 'authorization_code',
        configurationId:
          c.req.query('unbound') !== undefined
            ? 'pid-unbound'
            : c.req.query('card') !== undefined
              ? 'card'
              : configurationId(isMdoc(c.req.query('format')), c.req.query('attested') !== undefined),
      })
    )
  )
  .get('/request', (c) => {
    const card = c.req.query('card') !== undefined
    const dcqlQuery = card
      ? parties.card.dcqlQuery
      : isMdoc(c.req.query('format'))
        ? MDOC_DCQL_QUERY
        : c.req.query('overask') !== undefined
          ? OVERASKING_DCQL_QUERY
          : DEFAULT_DCQL_QUERY
    const transactions = [
      ...(c.req.query('payment') !== undefined ? [PAYMENT] : []),
      ...(c.req.query('login') !== undefined ? [LOGIN] : []),
    ].map((transaction) => (card ? withCard(transaction) : transaction))
    const accepted = c.req.query('unbound') !== undefined ? withoutHolderBinding(dcqlQuery) : dcqlQuery
    return c.text(
      parties.createPresentationRequest({
        signed: c.req.query('signed') !== undefined || c.req.query('post') !== undefined,
        post: c.req.query('post') !== undefined,
        dcqlQuery: c.req.query('multiple') !== undefined ? withMultiple(accepted) : accepted,
        transactionData: transactions.length > 0 ? transactions : undefined,
        careless: c.req.query('careless') !== undefined,
      }).url
    )
  })

// A website that offers and asks for credentials, to try the browser extension with. The links are created when they are used
parties.app
  .post('/dc-api/start', async (c) => {
    const { signed, mdoc, iso } = await c.req.json<{ signed: boolean; mdoc: boolean; iso: boolean }>()
    if (iso) return c.json(await parties.createIsoMdocDcApiRequest({ signed: signed ? 'each' : undefined }))
    return c.json(await parties.createDcApiRequest({ signed, dcqlQuery: mdoc ? MDOC_DCQL_QUERY : undefined }))
  })
  .post('/dc-api/offer', async (c) => {
    const { signin, mdoc } = await c.req.json<{ signin: boolean; mdoc: boolean }>()
    const grant = signin ? 'authorization_code' : undefined
    return c.json(parties.createDcApiOffer({ grant, configurationId: configurationId(mdoc, false) }))
  })
  .post('/dc-api/complete/:id', async (c) => c.json(await parties.completeDcApi(c.req.param('id'), await c.req.json())))
  .get('/', (c) =>
    c.html(html`<!doctype html>
      <html lang="en">
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Test parties</title>
        <style>
          body { font: 1rem/1.6 system-ui; max-width: 40rem; margin: 2rem auto; padding: 0 1rem }
          button { font: inherit; padding: .4rem .8rem }
          output { display: block; white-space: pre-wrap; overflow-wrap: anywhere }
        </style>
        <h1>Test issuer and verifier</h1>
        <h2>With a link</h2>
        <p>
          <a href="${parties.createOffer()}">Get a PID</a> ·
          <a href="${parties.createPresentationRequest({ signed: true }).url}">Show a PID</a> ·
          <a href="${parties.createOffer({ configurationId: 'pid-unbound' })}">Get a PID without a key</a> ·
          <a href="${parties.createPresentationRequest({ signed: true, dcqlQuery: withoutHolderBinding(DEFAULT_DCQL_QUERY) }).url}">Show a PID, also without a key</a> ·
          <a href="${parties.createPresentationRequest({ signed: true, dcqlQuery: withMultiple(DEFAULT_DCQL_QUERY) }).url}">Show several PIDs</a> ·
          <a href="${parties.createPresentationRequest({ signed: true, transactionData: [PAYMENT] }).url}">Confirm a payment</a> ·
          <a href="${parties.createOffer({ configurationId: 'card' })}">Get a payment card</a> ·
          <a href="${parties.createPresentationRequest({ signed: true, dcqlQuery: parties.card.dcqlQuery, transactionData: [withCard(PAYMENT)] }).url}">Confirm a payment with it</a>
        </p>
        <h2>With the Digital Credentials API</h2>
        <p>
          Get a PID:
          <button data-offer>SD-JWT VC</button> <button data-offer data-mdoc>mdoc</button>
          <button data-offer data-signin>Sign in at the issuer</button>
        </p>
        <p>
          Show a PID:
          <button data-signed>Signed</button> <button>Unsigned</button>
          <button data-signed data-mdoc>Signed, mdoc</button>
          <button data-signed data-iso>Signed, org-iso-mdoc</button> <button data-iso>Unsigned, org-iso-mdoc</button>
        </p>
        <output></output>
        <script>
          const output = document.querySelector('output')
          const post = async (path, body) =>
            (await fetch(path, { method: 'POST', body: JSON.stringify(body) })).json()
          for (const button of document.querySelectorAll('button')) {
            button.onclick = async () => {
              output.textContent = 'Waiting for the wallet…'
              try {
                const { offer, signin, signed, mdoc, iso } = button.dataset
                if (offer === '') {
                  const request = await post('/dc-api/offer', { signin: signin === '', mdoc: mdoc === '' })
                  const { protocol, data } = await navigator.credentials.create({ digital: { requests: [request] } })
                  output.textContent = 'The wallet is done: ' + JSON.stringify({ protocol, data })
                  return
                }
                const { id, request } = await post('/dc-api/start', {
                  signed: signed === '', mdoc: mdoc === '', iso: iso === '',
                })
                const credential = await navigator.credentials.get({ digital: { requests: [request] } })
                output.textContent = JSON.stringify(await post('/dc-api/complete/' + id, credential.data), null, 2)
              } catch (error) {
                output.textContent = error.name + ': ' + error.message
              }
            }
          }
        </script>
      </html>`)
  )

serve({ fetch: parties.app.fetch, port }, () => {
  console.log(
    `Credential offer:      curl http://localhost:${port}/offer   (?tx_code=1234 for a code, ?signin to sign in at the issuer, ?attested to require a key attestation, ?unbound for a credential without a key, ?card for a payment card, ?deferred=60 to issue it a minute later)`
  )
  console.log(
    `Presentation request:  curl http://localhost:${port}/request   (?signed for a signed request, ?post for one that the wallet asks for with POST, ?signed&overask to ask for more than registered, ?signed&payment to confirm a payment, ?signed&payment&card to do it with the payment card, ?signed&login&card for a login that the card is not for, ?multiple to allow several credentials, ?unbound to accept credentials without a key, ?careless for a verifier that accepts everything)`
  )
  console.log(`Website that uses both:  http://localhost:${port}/`)
  console.log('Add format=mdoc to either for an mdoc instead of an SD-JWT VC')
})
