# Testing

`pnpm test` runs the unit tests, and the wallet and its server against the test parties. Neither opens the web app.

## In a browser

`packages/browser-tests` uses the web app like a user: it creates a wallet with a passkey, receives credentials and shares
them. It starts the wallet as it is deployed, so one server with the built web app, and the test issuer and verifier. Each
run has its own ports and a new database, and ignores `apps/api/.env`.

```bash
pnpm test:browser                  # builds the web app first
pnpm test:browser -g "declines"    # only the tests with this in their name
```

It uses the Google Chrome that is installed, without a window. CI installs Chromium instead, and publishes no images when a
test fails. The report and the traces are then attached to the run.

A test also fails when the page has an uncaught error or breaks the content security policy, or when the server answers
with status 500. The files end with `.browser.ts`, as Vitest would run a `.test.ts`.

## Against others

`packages/conformance` runs the wallet, without its server and UI, against:

- **[Wallet QA](https://github.com/EUDIPLO/wallet-qa)**, the conformance suite of EUDIPLO. The answers for its checklists
  come from what the wallet did.

  ```bash
  SANDBOX=https://trustlists-sandbox.eudihub.de
  QA_URL=https://conformance.eudiplo.com TRUST_LISTS="$SANDBOX/wrpac-provider.jwt" \
    pnpm --filter @wallet/conformance wallet-qa   # or with the ids of tests
  ```

  EUDIPLO caches status lists, so the tests for revoked and suspended credentials can fail for as long as that takes. Set
  `STATUS_TTL` to the seconds to wait for it. On the public instance that didn't help: 60 seconds were too short, and after
  300 the request had expired. `--fast` leaves out the tests for expired credentials, which take 5 minutes.

- **[The EUDI playground](https://github.com/cre8/playground)**: receives each credential, and presents them for each use
  case. The university diploma needs a login that gets through without a user.

  ```bash
  PLAYGROUND_URL=http://localhost:8080 pnpm --filter @wallet/conformance playground
  ```

  The public instance is `https://playground.eudi-wallet.org`. It needs the same `TRUST_LISTS` as above.

Both end with an error when a test failed, or when none passed. What fails although the wallet is right is in
`KNOWN_FAILURES` with its reason, and shows as `known`. Any other problem of the same test is still a failure.

`.github/workflows/conformance.yml` runs both every night against the public instances, with `--fast`, and has the results in
its summary. Start it by hand with `gh workflow run conformance.yml`. It is not part of CI, as those services are not ours.

### By hand

To use the public instances of both by hand, open the settings of the wallet, and choose **Use this setup** below **Public test
services**. This only changes your wallet, and **Back to the settings of the server** undoes it, see
[Settings of a wallet](protocols.md#settings-of-a-wallet). Their verifiers have certificates of the German EUDI sandbox, and
Wallet QA expects that the wallet refuses other verifiers.

To have it for all wallets of a server, set the same there, with the lists on one line. It is also in `PRESETS` in
`apps/api/src/own-settings.ts`, so change both together:

```bash
TRUST_LISTS="https://trustlists-sandbox.eudihub.de/wrpac-provider.jwt https://trustlists-sandbox.eudihub.de/wrprc-provider.jwt https://trustlists-sandbox.eudihub.de/pid-provider.jwt access=https://conformance.eudiplo.com/trust/test-root.pem pid=https://conformance.eudiplo.com/trust/test-root.pem attestation=https://conformance.eudiplo.com/trust/test-root.pem"
REQUIRE_TRUSTED_VERIFIERS=true
```
