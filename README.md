# EUDI Test Wallet

A cloud wallet to test EUDI issuers and verifiers with. It is built on the packages of
[identity-common-ts](https://github.com/openwallet-foundation-labs/identity-common-ts).

> **For testing only.** Private keys are stored unprotected in the database, and anyone who can open the app can create a
> wallet. Don't put real credentials in it.

## What works

- Receive SD-JWT VCs and ISO mdocs with OpenID4VCI 1.0: pre-authorized code, transaction code, DPoP, and batches of up to 5 copies
- Identify itself to issuers with a wallet attestation, and attest its keys, see [Attestations](#attestations)
- Present them with OpenID4VP 1.0: DCQL, `direct_post` and `direct_post.jwt`, unsigned (`redirect_uri`) and signed
  (`x509_san_dns`, `x509_hash`) requests
- Check issuers and verifiers against trust lists, and what they registered, see [Trust](#trust)
- Sign in with a passkey, scan or paste a request, and see the exact claims before they are shared

Not yet: the authorization code flow, deferred issuance, encrypted credential responses, transaction data, revocation checks,
proximity and the Digital Credentials API. A request that needs one of the protocol features is rejected with a message.

## Trust

The setting `TRUST_LISTS` has the URLs of Lists of Trusted Entities (ETSI TS 119 602), signed as a compact JWS, with
spaces between them. Without it, the wallet uses the acceptance (test) lists of the European Commission. `none` trusts
nobody. The settings of the wallet show what was loaded.

- **Issuers and verifiers** are trusted when they identify themselves with an access certificate from an authority on a
  list of WRPAC providers. For a verifier that is the certificate of a signed request, for an issuer that of its signed
  metadata.
- **Credentials** are trusted when their signer is on the list of PID providers for a PID, and on one of the lists of
  Pub-EAA, EAA or mDL providers for anything else.
- **Registration certificates** (ETSI TS 119 475) in `verifier_info` or `issuer_info` show the registered purpose, and a
  warning when the party asks for or offers more than it registered. They have to be from a registrar on a list of WRPRC
  providers, belong to the access certificate, and not be revoked.

None of this blocks a request: the wallet shows the result, and the user decides. The lists are fetched every 6 hours,
or after a minute when a certificate is not on them, and used until their `NextUpdate`.

What is not checked: who signed a trust list, so whoever serves the configured URL decides who is trusted. Also not
whether access certificates and credential signers are revoked, and whether access certificates follow their ETSI
profile. An authority with certificates that rely on name constraints is not trusted.

## Attestations

The server is also the wallet provider: it attests its own wallets, with the claims of the EUDI technical specification
[TS3](https://github.com/eu-digital-identity-wallet/eudi-doc-standards-and-technical-specifications).

- **Wallet attestation**: sent when the authorization server supports `attest_jwt_client_auth`. Each issuance uses a new
  key, which is also the DPoP key.
- **Key attestation**: sent when the credential requires it, in a `jwt` proof or as an `attestation` proof. It covers the
  whole batch.

An issuer that checks them has to trust the certificate of your server first. Download it in the settings of the wallet,
or from `/api/wallet-provider/certificate.pem`. It is created on first use and kept in the database.

The attestations say what the issuer wants to hear: the first `key_storage` and `user_authentication` level it accepts,
although the keys are unprotected software keys. The status list they refer to never revokes anything. Issuers that only
support `attest_jwt_client_auth_dpop` don't get a wallet attestation, and the wallet doesn't check that an access token is
bound to its DPoP key.

## Run it

Needs Node.js 22.18 or later and pnpm.

```bash
pnpm install
sed "s|^AUTH_SECRET=.*|AUTH_SECRET=$(openssl rand -base64 32)|" apps/api/.env.example > apps/api/.env
pnpm dev
```

Open <http://localhost:5173> and create a wallet. `pnpm dev` also starts a test issuer and verifier. Paste their links
into the wallet:

```bash
curl "http://localhost:3100/offer"            # ?tx_code=1234 to require a code, ?attested for a key attestation
curl "http://localhost:3100/request"          # ?signed for a signed request, ?signed&overask to ask for more than registered
```

Add `format=mdoc` to either for an mdoc instead of an SD-JWT VC.

The test parties have their own trust lists, which `.env.example` refers to. They are created again with each start.

To test with other parties, set `TRUST_LISTS` to theirs or remove it, and turn off `ALLOW_LOCAL_PARTIES`. The wallet then only connects to public addresses over
https.

To run it as one server, `pnpm build`, set `WEB_URL` to the public origin, and run `pnpm --filter @wallet/api start`.
Passkeys and the camera need https, except on localhost.

## Deploy it to Cloudflare

The API runs as a Worker with a D1 database, and the PWA is served from the same Worker. Run these in `apps/web`.

1. Sign in, and create the database:

   ```bash
   pnpm cf auth login
   pnpm cf d1 create --name eudi-test-wallet
   ```

2. Put the `uuid` it prints in `cloudflare.config.ts`, in place of the placeholder id, and create the tables:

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

- **Anyone with the URL can create a wallet.** To keep others out, put
  [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) in front of it.
  Leave `/api/wallet-provider` open, as issuers may fetch the status list from it.
- Passkeys are bound to the host name. Wallets made on `workers.dev` can't be opened after a move to your own domain.
- The issuer and verifier must be reachable over public https. The ones in `packages/test-parties` keep their state in
  memory and only run locally.
- To use other trust lists, set `TRUST_LISTS` in the environment when you run `pnpm cf:deploy`.
- The free plan allows 10 ms of CPU time per request. If requests fail with error 1102, that is too little.

To run the Worker locally, with the test issuer and verifier:

```bash
pnpm cf d1 migrations apply 11111111-1111-4111-8111-111111111111 --local --dir ../api/drizzle   # or your own id
pnpm --filter @wallet/test-parties dev &
TRUST_LISTS="$(printf 'http://localhost:3100/trust/%s.jwt ' pid access registration)" \
  AUTH_SECRET=$(openssl rand -base64 32) ALLOW_LOCAL_PARTIES=true pnpm cf:dev
```

## Structure

|                         |                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `packages/core`         | The wallet, without a framework or Node.js APIs. Storage, keys, crypto and trust are interfaces        |
| `packages/test-parties` | The test issuer and verifier. Doesn't use the libraries of the wallet, so that a mistake in them shows |
| `apps/api`              | Hono server for Node.js or Cloudflare: passkey login, SQLite, `core` over HTTP                         |
| `apps/web`              | React PWA                                                                                              |

A client sends a request to `POST /api/requests`, shows what comes back, and then calls `approve` or `decline`. A native
client can use the same API.

Node.js runs the TypeScript directly, so there is no build step for the server. Use only syntax that can be stripped, and
`.ts` in imports.

## Develop

```bash
pnpm test
pnpm types:check
pnpm style:fix
pnpm --filter @wallet/api db:generate   # after a change to apps/api/src/schema.ts
```

The versions of the identity packages are pinned in `pnpm-workspace.yaml`. Most are below 1.0 and break in minor
releases, so update them together and run the tests.
