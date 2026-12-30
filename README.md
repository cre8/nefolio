# EUDI Test Wallet

A cloud wallet to test EUDI issuers and verifiers with. It is built on the packages of
[identity-common-ts](https://github.com/openwallet-foundation-labs/identity-common-ts).

> **For testing only.** Private keys are stored unprotected in the database, and anyone who can open the app can create a
> wallet. Don't put real credentials in it.

## What works

- Receive SD-JWT VCs and ISO mdocs with OpenID4VCI 1.0: pre-authorized code with transaction code, or by signing in at
  the issuer, see [Signing in at an issuer](#signing-in-at-an-issuer). With DPoP, and batches of up to 5 copies
- Identify itself to issuers with a wallet attestation, and attest its keys, see [Attestations](#attestations)
- Present them with OpenID4VP 1.0: DCQL, `direct_post` and `direct_post.jwt`, unsigned (`redirect_uri`) and signed
  (`x509_san_dns`, `x509_hash`) requests
- Present a credential to an issuer that asks for it in place of signing in, such as a PID for a driving licence
- Choose between credentials when a verifier accepts several, and only offer those of the issuers it trusts
  (`trusted_authorities` with `aki` or `etsi_tl`)
- Show credentials as their issuers design them, with names and labels in the language of the browser, and mark expired,
  revoked and suspended ones. An offer shows the card and which data the credential will have
- Check issuers and verifiers against trust lists, and what they registered, see [Trust](#trust)
- Sign in with a passkey, scan or paste a request, and see the exact claims before they are shared
- Confirm each presentation with the passkey. What it signs is bound to the request and to what you selected, so the server
  only signs what you confirmed
- Look up in the history what you received, shared, declined and deleted, and what failed. As the Architecture and Reference
  Framework requires, it has which data was shared but not the values
- On a computer, open wallet links and answer the Digital Credentials API with a Chrome extension, see
  [Browser extension](#browser-extension)
- On an Android phone, do the same with an app, see [Android app](#android-app)

Not yet: proximity, an iPhone app, deferred issuance, encrypted credential
responses, transaction data, getting new copies when they are used up, and telling the issuer that a credential was
deleted. A request that needs one of the protocol features is rejected with a message. Credentials that are not bound to a
key of the wallet are refused.

## Signing in at an issuer

For an offer with the authorization code grant, or without any grant, the wallet opens the page of the issuer after the
user approves the offer. The issuer returns the user to `/callback`, and the wallet receives the credential. The user has
an hour for it, and can sign in to the wallet again when the issuer returns them to another browser.

It uses PKCE, pushed authorization requests, `dpop_jkt`, the wallet attestation and the `iss` check when the issuer
supports them. It asks for credentials by `scope`, or with `authorization_details` when one has no scope.

Many issuers only accept clients they know. Register these there:

- **Client ID**: `eudi-test-wallet`, or what you set as `CLIENT_ID`
- **Redirect URI**: the origin of the wallet with `/callback`, such as `https://wallet.example/callback`

## Browser extension

`apps/extension` lets websites reach the wallet in Chrome, or another browser based on Chromium 120 or later, on a computer.
It has no build step:

1. Open `chrome://extensions`, and turn on **Developer mode**.
2. Choose **Load unpacked**, and select the folder `apps/extension`.
3. Reload the pages that are already open.

It opens the wallet in a small window, where you see and confirm the request as usual:

- **Links**: `openid4vp://`, `openid-credential-offer://`, `haip://`, `haip-vp://`, `haip-vci://` and `eudi-openid4vp://`,
  also when a script opens them. After a presentation, the website continues in its own tab.
- **Digital Credentials API**: presentations with `openid4vp-v1-signed` and `openid4vp-v1-unsigned`. When Chrome has the
  API itself, you first choose between this wallet and Chrome. Anything else, such as `org-iso-mdoc`, credential
  issuance, passkeys and calls from a frame, goes to Chrome.

Click its icon to turn it off, or to use another wallet than `https://wallet.eudi-wallet.dev`, such as
`http://localhost:5173`. While it is on, it runs on every website. The website of a request comes from Chrome, so a page can't
claim to be another one, and a presentation is bound to it. An unsigned request has no certificate, so a wallet with
`REQUIRE_TRUSTED_VERIFIERS=true` refuses it.

It tests a website and the protocol, but not how a browser or phone finds and selects a wallet.

## Android app

`apps/mobile` is an Expo app for the same wallet: the same server, passkey and credentials as in the browser. It adds what
a website can't do on a phone:

- **Links**: it opens when you tap `openid4vp://`, `openid-credential-offer://`, `haip://`, `haip-vp://`, `haip-vci://` and
  `eudi-openid4vp://`
- **Digital Credentials API**: Android offers the credentials of the wallet when a website asks for one with
  `openid4vp-v1-signed` or `openid4vp-v1-unsigned`. For this, the names, claims and values of your credentials are also stored
  on the phone, until you sign out. Portraits and other long values are left out

### Install it

Android only gives an app the passkeys of a website that lists the key the app is signed with. So you need a key of your
own, once:

1. Create it on your computer (`keytool` is part of Java), and choose a password when it asks. Keep the file: an update
   of the app has to be signed with the same key.

   ```bash
   keytool -genkeypair -keystore eudi-test-wallet.keystore -alias wallet \
     -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=EUDI Test Wallet"
   ```

2. Add two secrets to the repository on GitHub, under **Settings → Secrets and variables → Actions**:
   `ANDROID_KEYSTORE_BASE64`, with the output of `base64 < eudi-test-wallet.keystore`, and `ANDROID_KEYSTORE_PASSWORD`.
3. Run the workflow **CI** on `main`. It deploys the server with the fingerprint of the key, which is then in
   `https://<your wallet>/.well-known/assetlinks.json`.
4. Run the workflow **Android app** on `main`. Download `eudi-test-wallet` from its page, unzip it, and open the APK on the
   phone. Android asks whether you allow installing apps from there.

The app uses `https://wallet.eudi-wallet.dev`. For another server, set `EXPO_PUBLIC_WALLET_URL` for the build. A server
that isn't deployed by the workflow needs the fingerprint as `ANDROID_CERT_SHA256`.

### Develop it

`pnpm --filter @wallet/mobile exec expo export --platform web` builds the screens for a browser, to look at them without a
phone. They only work on the origin of the server, `EXPO_PUBLIC_WALLET_URL`. `pnpm --filter @wallet/mobile android` builds the app and
runs it on a connected phone, which needs the Android SDK. There is no Expo Go, as the app has native modules.

## Trust

The setting `TRUST_LISTS` has the URLs of Lists of Trusted Entities (ETSI TS 119 602), signed as a compact JWS, with
spaces between them. Without it, the wallet uses the acceptance (test) lists of the European Commission. `none` trusts
nobody. The settings of the wallet show what was loaded.

For parties without a trust list, name the URL of a root certificate (PEM) and what it is for: `access=<url>`,
`registration=<url>`, `pid=<url>` or `attestation=<url>`.

- **Issuers and verifiers** are trusted when they identify themselves with an access certificate from an authority on a
  list of WRPAC providers. For a verifier that is the certificate of a signed request, for an issuer that of its signed
  metadata.
- **Credentials** are trusted when their signer is on the list of PID providers for a PID, and on one of the lists of
  Pub-EAA, EAA or mDL providers for anything else.
- **Registration certificates** (ETSI TS 119 475) in `verifier_info` or `issuer_info` show the registered purpose, and a
  warning when the party asks for or offers more than it registered. The wallet calls the party what it is called there. They have to be from a registrar on a list of WRPRC
  providers, belong to the access certificate, and not be revoked.

None of this blocks a request: the wallet shows the result, and the user decides. With `REQUIRE_TRUSTED_VERIFIERS=true`
the wallet refuses verifiers that are not trusted. The lists are fetched every 6 hours,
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
curl "http://localhost:3100/offer"            # ?tx_code=1234 for a code, ?signin to sign in, ?attested for a key attestation
curl "http://localhost:3100/request"          # ?signed for a signed request, ?signed&overask to ask for more than registered
```

Add `format=mdoc` to either for an mdoc instead of an SD-JWT VC. <http://localhost:3100> is a website with links and the Digital
Credentials API, to try the [browser extension](#browser-extension) with.

The test parties have their own trust lists, which `.env.example` refers to. They are created again with each start.

To test with other parties, set `TRUST_LISTS` to theirs or remove it, and turn off `ALLOW_LOCAL_PARTIES`. The wallet then only connects to public addresses over
https.

See [Test it against others](#test-it-against-others) for the EUDI playground and Wallet QA.

To run it as one server, `pnpm build`, set `WEB_URL` to the public origin, and run `pnpm --filter @wallet/api start`.
Passkeys and the camera need https, except on localhost.

## Deploy it to Cloudflare

The API runs as a Worker with a D1 database, and the PWA is served from the same Worker.

Every push to `main` that passes the checks is deployed by `.github/workflows/ci.yml`, new migrations included. For that,
the repository needs the secret `CLOUDFLARE_API_TOKEN`: a token for the account with the permissions **Workers Scripts:
Edit** and **D1: Edit**. The settings of the deployed wallet, such as `TRUST_LISTS`, are in that file too, and replace
those of a deployment by hand.

To set it up in another account, change the ids of the account and the database in `ci.yml` and the `domains` in
`cloudflare.config.ts`, and run these in `apps/web`:

1. Sign in, and create the database:

   ```bash
   pnpm cf auth login
   pnpm cf d1 create --name eudi-test-wallet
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

- **Anyone with the URL can create a wallet.** To keep others out, put
  [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) in front of it.
  Leave `/api/wallet-provider` open, as issuers may fetch the status list from it.
- It is served at `wallet.eudi-wallet.dev` and on `workers.dev`. Passkeys are bound to the host name, so a wallet made on
  one can't be opened on the other.
- The issuer and verifier must be reachable over public https. The ones in `packages/test-parties` keep their state in
  memory and only run locally.
- To use other trust lists or another client ID, set `TRUST_LISTS`, `REQUIRE_TRUSTED_VERIFIERS` or `CLIENT_ID` in the environment when you run
  `pnpm cf:deploy`.
- The free plan allows 10 ms of CPU time per request. If requests fail with error 1102, that is too little.

To run the Worker locally, with the test issuer and verifier:

```bash
pnpm cf d1 migrations apply 5d736502-47aa-4556-97a4-1102ccb047e3 --local --dir ../api/drizzle
pnpm --filter @wallet/test-parties dev &
TRUST_LISTS="$(printf 'http://localhost:3100/trust/%s.jwt ' pid access registration)" \
  AUTH_SECRET=$(openssl rand -base64 32) ALLOW_LOCAL_PARTIES=true pnpm cf:dev
```

## Test it against others

`packages/conformance` runs the wallet, without its server and UI, against:

- **[Wallet QA](https://github.com/EUDIPLO/wallet-qa)**, the conformance suite of EUDIPLO. The answers for its checklists
  come from what the wallet did.

  ```bash
  SANDBOX=https://trustlists-sandbox.eudihub.de
  QA_URL=https://conformance.eudiplo.com TRUST_LISTS="$SANDBOX/wrpac-provider.jwt" \
    pnpm --filter @wallet/conformance wallet-qa   # or with the ids of tests
  ```

  EUDIPLO caches status lists, so the tests for revoked and suspended credentials can fail for as long as that takes. Set
  `STATUS_TTL` to the seconds to wait for it. `--fast` leaves out the tests for expired credentials, which take 5 minutes.

- **[The EUDI playground](https://github.com/cre8/playground)**: receives each credential, and presents them for each use
  case. The university diploma needs a login that gets through without a user.

  ```bash
  PLAYGROUND_URL=http://localhost:8080 pnpm --filter @wallet/conformance playground
  ```

To use the public instances of both by hand, set this for the wallet, on one line. Their verifiers have certificates of the
German EUDI sandbox, and Wallet QA expects that the wallet refuses other verifiers:

```bash
TRUST_LISTS="https://trustlists-sandbox.eudihub.de/wrpac-provider.jwt https://trustlists-sandbox.eudihub.de/wrprc-provider.jwt https://trustlists-sandbox.eudihub.de/pid-provider.jwt access=https://conformance.eudiplo.com/trust/test-root.pem pid=https://conformance.eudiplo.com/trust/test-root.pem attestation=https://conformance.eudiplo.com/trust/test-root.pem"
REQUIRE_TRUSTED_VERIFIERS=true
```

## Structure

|                         |                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `packages/core`         | The wallet, without a framework or Node.js APIs. Storage, keys, crypto and trust are interfaces        |
| `packages/test-parties` | The test issuer and verifier. Doesn't use the libraries of the wallet, so that a mistake in them shows |
| `packages/conformance`  | Runs `core` against EUDIPLO's Wallet QA and the EUDI playground                                        |
| `apps/api`              | Hono server for Node.js or Cloudflare: passkey login, SQLite, `core` over HTTP                         |
| `apps/web`              | React PWA                                                                                              |
| `apps/mobile`           | Expo app for Android                                                                                   |
| `packages/client`       | What the PWA and the app share: texts, dates, claims, the look of a card                               |
| `apps/extension`        | Chrome extension that connects websites to the wallet. Plain JavaScript, checked with TypeScript       |

A client sends a request to `POST /api/requests`, shows what comes back, and then calls `approve` or `decline`. A native
client uses the same API. For the Digital Credentials API, send the request to `POST /api/requests/dc-api` with the origin that
the operating system reports, and return the `response` that `approve` gives.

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
