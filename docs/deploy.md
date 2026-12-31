# Deploy it to Cloudflare

The API runs as a Worker with a D1 database, and the PWA is served from the same Worker.

<https://nefolio.eudi-wallet.dev> runs [with containers on a server](docker.md) instead, so nothing deploys to Cloudflare by
itself. CI only checks that it would work.

## Set it up

Run these in `apps/web`. To use a domain of your own, add `domains: ['wallet.example']` to the `worker` in
`cloudflare.config.ts`.

1. Sign in, and create the database:

   ```bash
   pnpm cf auth login
   pnpm cf d1 create --name nefolio
   ```

2. Put the `uuid` it prints in `cloudflare.config.ts`, in place of the id there, and create the tables:

   ```bash
   pnpm cf d1 migrations apply <uuid> --dir ../api/drizzle
   ```

3. Deploy, the first time with a new secret:

   ```bash
   echo "AUTH_SECRET=$(openssl rand -base64 32)" > .env.secrets
   pnpm cf:deploy --secrets-file .env.secrets
   ```

Later on, apply the migrations again if there are new ones, and run `pnpm cf:deploy --secrets-file .env.secrets`. Keep
that file: a new secret signs everyone out.

## Encrypt the keys

By default the private keys are in the database in the clear, and so is what gives access to issuers: refresh and access
tokens, pre-authorized codes, PKCE verifiers and [full protocol logs](protocol-log.md#everything-as-it-was). With the secret `KEY_ENCRYPTION_SECRET` the server encrypts them
(AES-256-GCM). Create it, keep a copy in a safe place, and then set it:

```bash
openssl rand -base64 32
pnpm cf workers secrets update KEY_ENCRYPTION_SECRET --worker nefolio --type secret_text --text "<the secret>"
```

Deployments keep it. For a Node.js server, set it in `apps/api/.env`.

- **Without this secret all keys are lost**, and with them all credentials and the certificate of the wallet provider. It
  can't be replaced or removed later on. If it is missing or wrong, the server refuses to use or create keys and tokens and
  says why. Wallets with such tokens then don't open. It works again once the right one is set.
- Don't use the value of `AUTH_SECRET`, as that one can be replaced.
- Keys from before are encrypted when they are next used, and tokens when their wallet is next opened. Those of offers
  that still wait for the user are not, but go with the offer, and full protocol logs go after seven days. Until then, and in older backups of the database such as
  Time Travel of D1, they are still in the clear.
- Once tokens are encrypted, don't go back to a version of the server that can't read them.
- It protects them when someone gets a copy of the database. The server itself can still use them, and so can whoever runs
  it. The rest of the database is not encrypted, such as the claims in the credentials, the sessions of the users, and
  the addresses of their own trust lists and catalogs. So these should have no secrets in them.

## Good to know

- **Anyone with the URL can create a wallet.** Create yours, and then deploy with `ALLOW_SIGN_UP=false` in the environment, each time.
  See [Close the sign-up](docker.md#close-the-sign-up). To also keep others from opening the app, put
  [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) in front of it.
  Leave `/api/wallet-provider` open, as issuers may fetch the status list from it.
- It is served on `workers.dev`, and on your domain if you set one. Passkeys are bound to the host name, so a wallet made on
  one can't be opened on the other.
- The issuer and verifier must be reachable over public https. The ones in `packages/test-parties` keep their state in
  memory and only run locally.
- To use other trust lists or another client ID, set `TRUST_LISTS`, `REQUIRE_TRUSTED_VERIFIERS`, `CLIENT_ID` or `CATALOGS` in the environment each time
  you run `pnpm cf:deploy`. The same goes for `ALLOW_OWN_SETTINGS=false`, which stops users from
  [changing these for their wallet](protocols.md#settings-of-a-wallet) and from keeping
  [full protocol logs](protocol-log.md#everything-as-it-was), and for `ALLOW_MISTAKES=false`, which turns off the
  [deliberate mistakes](testing.md#deliberate-mistakes).
- `/api/health` returns the commit that is deployed, and the settings show it next to that of the web app. For that,
  set `COMMIT=$(git rev-parse HEAD)` when you run `pnpm cf:deploy`.
- The [limits](docker.md#limits) for each user and address are counted by each isolate for itself, so they are higher than there
  and only slow down a single client. For a strict limit, add a
  [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/).
- Nothing happens by itself there: [deferred credentials and renewals](protocols.md#without-a-client) wait until a client is open,
  [abandoned wallets](docker.md#abandoned-wallets) are kept, and there are no notifications of the browser. The Worker only knows
  its own address during a request, and has no scheduled handler.
- The free plan allows 10 ms of CPU time per request. If requests fail with error 1102, that is too little.

## Run the Worker locally

With the test issuer and verifier, in `apps/web`:

```bash
pnpm cf d1 migrations apply f7fe5efc-a954-4adc-b8cc-dcab45ce993f --local --dir ../api/drizzle
pnpm --filter @wallet/test-parties dev &
TRUST_LISTS="$(printf 'http://localhost:3100/trust/%s.jwt ' pid access registration)" \
  AUTH_SECRET=$(openssl rand -base64 32) ALLOW_LOCAL_PARTIES=true pnpm cf:dev
```
