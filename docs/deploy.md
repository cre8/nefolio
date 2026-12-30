# Deploy it to Cloudflare

The API runs as a Worker with a D1 database, and the PWA is served from the same Worker.

Every push to `main` that passes the checks is deployed by `.github/workflows/ci.yml`, new migrations included. For that,
the repository needs the secret `CLOUDFLARE_API_TOKEN`: a token for the account with the permissions **Workers Scripts:
Edit** and **D1: Edit**. The settings of the deployed wallet, such as `TRUST_LISTS`, are in that file too, and replace
those of a deployment by hand.

## Set it up in another account

Change the ids of the account and the database in `ci.yml` and the `domains` in
`cloudflare.config.ts`, and run these in `apps/web`:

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

By default the private keys are in the database in the clear. With the secret `KEY_ENCRYPTION_SECRET` the server encrypts
them (AES-256-GCM). Create it, keep a copy in a safe place, and then set it:

```bash
openssl rand -base64 32
pnpm cf workers secrets update KEY_ENCRYPTION_SECRET --worker nefolio --type secret_text --text "<the secret>"
```

Deployments keep it, also those of the workflow. For a Node.js server, set it in `apps/api/.env`.

- **Without this secret all keys are lost**, and with them all credentials and the certificate of the wallet provider. It
  can't be replaced or removed later on. If it is missing or wrong, the server refuses to use or create keys and says why.
  It works again once the right one is set.
- Don't use the value of `AUTH_SECRET`, as that one can be replaced.
- Keys from before are encrypted when they are next used. Until then, and in older backups of the database such as Time
  Travel of D1, they are still in the clear.
- It protects the keys when someone gets a copy of the database. The server itself can still use them, and so can whoever
  runs it. The rest of the database is not encrypted, such as the claims in the credentials and the access to issuers.

## Good to know

- **Anyone with the URL can create a wallet.** To keep others out, put
  [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) in front of it.
  Leave `/api/wallet-provider` open, as issuers may fetch the status list from it.
- It is served at `nefolio.eudi-wallet.dev` and on `workers.dev`. Passkeys are bound to the host name, so a wallet made on
  one can't be opened on the other.
- The issuer and verifier must be reachable over public https. The ones in `packages/test-parties` keep their state in
  memory and only run locally.
- To use other trust lists or another client ID, set `TRUST_LISTS`, `REQUIRE_TRUSTED_VERIFIERS` or `CLIENT_ID` in the environment when you run
  `pnpm cf:deploy`.
- `/api/health` returns the commit that is deployed, and the settings show it next to that of the web app. For a deployment
  by hand, set `COMMIT=$(git rev-parse HEAD)` when you run `pnpm cf:deploy`.
- The free plan allows 10 ms of CPU time per request. If requests fail with error 1102, that is too little.

## Run the Worker locally

With the test issuer and verifier, in `apps/web`:

```bash
pnpm cf d1 migrations apply f7fe5efc-a954-4adc-b8cc-dcab45ce993f --local --dir ../api/drizzle
pnpm --filter @wallet/test-parties dev &
TRUST_LISTS="$(printf 'http://localhost:3100/trust/%s.jwt ' pid access registration)" \
  AUTH_SECRET=$(openssl rand -base64 32) ALLOW_LOCAL_PARTIES=true pnpm cf:dev
```
