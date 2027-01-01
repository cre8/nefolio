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

## Deliberate mistakes

To check that your issuer or verifier refuses a wallet that does something wrong, open **Test a mistake** in a request, and pick
one before you confirm. It is only for this request, and the next one is right again. The wallet then says what came of it, also
in the activity and in the [protocol log](protocol-log.md):

- **The mistake was refused**: as it should be. The other side answered with an error (4xx, or an `error` in its answer). The wallet
  can't tell why, so first check that the same request works without a mistake.
- **The mistake was accepted**: this is the finding. For a verifier it means that its endpoint took the response. OpenID4VP
  doesn't say that it has to report there what it thinks of it, so look at its own page before you call it a bug.
- **Sent with a mistake**: the wallet can't tell. With the Digital Credentials API only the website knows. A server that
  failed (5xx), was too busy (429), didn't find the address (404) or didn't answer said nothing about the mistake. A verifier can
  refuse a second answer to a request whatever is in it, so use a new request for each mistake. It is also unclear when an
  authorization server took a wrong DPoP proof or attestation, and only the credential endpoint then refused.
  With a mistake in the wallet attestation it also says this when you cancel at an issuer to which nothing was sent yet.

Only the mistakes that are possible for the request are there. What they do, and why they have to be refused:

### Verifiers

| Mistake                                                               | What is wrong                                                                                          | Has to be refused because of                                                              |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Wrong nonce (`wrong_nonce`)                                           | `nonce` of the key binding JWT is random                                                               | RFC 9901 7.3 step 5f, OpenID4VP 1.0 14.1 and B.3.6                                        |
| Wrong audience (`wrong_audience`)                                     | `aud` is a random address that ends with `.invalid`                                                    | RFC 9901 7.3 step 5f, OpenID4VP 1.0 14.1 and B.3.6                                        |
| Old key binding (`old_key_binding`)                                   | `iat` was a day ago                                                                                    | RFC 9901 7.3 step 5e. How old it can be is up to the verifier                             |
| Expired key binding (`expired_key_binding`)                           | `exp` was an hour ago, `iat` is right                                                                  | RFC 9901 7.3 step 5h with RFC 7519 4.1.4                                                  |
| Key binding from the future (`future_key_binding`)                    | `iat` is in a day                                                                                      | RFC 9901 7.3 step 5e                                                                      |
| Wrong key (`wrong_key`), SD-JWT VC                                    | Another key signs than the one in `cnf`                                                                | RFC 9901 7.3 steps 5a and 5c                                                              |
| Wrong key (`wrong_key`), mdoc                                         | Another key signs than the one in the `deviceKeyInfo`                                                  | OpenID4VP 1.0 8.6, ISO 18013-5 (device authentication)                                    |
| No key binding (`no_key_binding`)                                     | There is no key binding JWT                                                                            | RFC 9901 7.3 steps 1 and 2: whether one is needed must not depend on whether there is one |
| Changed data (`changed_claim`), SD-JWT VC                             | One disclosure has another value, so no digest is for it. The key binding is right, also its `sd_hash` | RFC 9901 7.1 step 5                                                                       |
| Changed data (`changed_claim`), SD-JWT VC that discloses everything   | One claim has another value, so the signature of the issuer is wrong                                   | RFC 9901 7.1, OpenID4VP 1.0 8.6                                                           |
| Changed data (`changed_claim`), mdoc                                  | One element has another value, so its digest is wrong                                                  | OpenID4VP 1.0 8.6, ISO 18013-5 (issuer data authentication)                               |
| Wrong session transcript (`wrong_session_transcript`), mdoc           | The device signs for another nonce, or for another `encryptionInfo` with `org-iso-mdoc`                | OpenID4VP 1.0 14.1 and B.2.6, ISO 18013-5 (device authentication)                         |
| Wrong transaction (`wrong_transaction_data`), with `transaction_data` | `transaction_data_hashes` are random                                                                   | OpenID4VP 1.0 B.3.3                                                                       |

A verifier can get the same as with _No key binding_ from any presentation, by leaving the key binding out. When it doesn't ask for
one (`require_cryptographic_holder_binding: false`), only _Changed data_ is possible. When you share several credentials, each that
the mistake is possible for has it.

### Issuers

| Mistake                                                       | What is wrong                                                        | Has to be refused because of                                                                                |
| ------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Wrong nonce in the proof (`wrong_proof_nonce`)                | `nonce` is random                                                    | OpenID4VCI 1.0 F.4, with `invalid_nonce` (8.3.1.2)                                                          |
| No nonce in the proof (`missing_proof_nonce`)                 | There is no `nonce`. Only with a nonce endpoint                      | OpenID4VCI 1.0 F.4, with `invalid_proof` (8.3.1.2)                                                          |
| Old proof (`expired_proof`)                                   | `iat` was a day ago. A proof has no `exp`                            | OpenID4VCI 1.0 F.4 and 13.8. How old it can be is up to the issuer                                          |
| Proof by another key (`wrong_proof_key`)                      | The key in the header didn't sign it                                 | OpenID4VCI 1.0 F.4, with `invalid_proof` (8.3.1.2)                                                          |
| Wrong DPoP proof (`wrong_dpop_proof`)                         | The key in the header didn't sign it, in all requests                | RFC 9449 4.3, with `invalid_dpop_proof` (5 and 7.1)                                                         |
| Expired wallet attestation (`expired_wallet_attestation`)     | `exp` was an hour ago                                                | Attestation-Based Client Authentication (draft 09) 4, TS3 2.2.1.2                                           |
| Revoked wallet attestation (`revoked_wallet_attestation`)     | Its entry on the [status list](protocols.md#attestations) is revoked | TS3 2.3.1 and 2.4.3, **only for issuers of a PID**, and within 24 hours. For others checking it is optional |
| Wrong PKCE verifier (`wrong_pkce_verifier`), after signing in | `code_verifier` is random                                            | RFC 7636 4.6, with `invalid_grant`                                                                          |

With a mistake in the proof the wallet asks for one copy and not for a batch, so that an issuer without batches doesn't refuse it
because of that. A credential that an issuer gives in spite of a mistake is a normal one: its key is right, and it is renewed without
the mistake.

The parts of ISO 18013-5 in the table are not public, so they were not checked against its text.

The test issuer and verifier refuse all of them, with code that shares nothing with the wallet. To see how it looks when a mistake is
accepted, add `careless` to a request of the test verifier, such as `/request?careless`. `packages/core/src/mistakes.test.ts` has a
test for each.

An operator can turn this off with `ALLOW_MISTAKES=false`, see [Docker](docker.md#limits).

## Revoking a wallet

To check that your issuer revokes a credential when the wallet it is in was revoked:

1. Receive the credential. In the [protocol log](protocol-log.md) of the offer, look whether the wallet sent an attestation. Without one
   your issuer can't learn it.
2. Revoke the wallet. That is for good, so use one that is only for this test.
3. Let your issuer look at the [status lists](protocols.md#status-of-attestations) again. It has to read `client_status` of the wallet
   attestation and `key_storage_status` of the key attestation. It can keep a list for 5 minutes.
4. Use **Check the status now** in the technical details of the credential. It should be revoked. For a PID, TS3 allows a day.
5. Share the credential, to see whether your verifier refuses it.

The test issuer does it: with `pnpm dev`, it looks at the wallets each time that someone asks for its own status list. Use
`curl "http://localhost:3100/offer?attested"` for a credential with both attestations. In a test, call `recheckWallets()` of the test
parties.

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

### With the web app

`packages/browser-tests` also has some tests of Wallet QA. It does them like a tester: it chooses **Use this setup** in the
settings, receives, shares and declines in Chrome, and answers the checklist with what was on the screen. It always uses
`https://conformance.eudiplo.com`, as this setup is for that instance.

```bash
pnpm build
pnpm --filter @wallet/browser-tests wallet-qa                  # all of them
pnpm --filter @wallet/browser-tests wallet-qa -g "P-DECLINE"   # only this one
```

The test for a revoked credential shows as skipped when the verifier still had the old status list. By then it was
checked that the wallet shows the credential as revoked, but not what it shows when the verifier refuses it.

### Every night

`.github/workflows/conformance.yml` runs all three every night against the public instances, Wallet QA without the web app with
`--fast`. The results of the first two are in its summary, and those of the web app in the log of its job. When one of
those fails, the report and the traces are attached to the run. Start it by hand with `gh workflow run conformance.yml`. It
is not part of CI, as those services are not ours.

### By hand

To use the public instances of Wallet QA and the playground by hand, open the settings of the wallet, and choose **Use this setup** below **Public test
services**. This only changes your wallet, and **Back to the settings of the server** undoes it, see
[Settings of a wallet](protocols.md#settings-of-a-wallet). Their verifiers have certificates of the German EUDI sandbox, and
Wallet QA expects that the wallet refuses other verifiers.

To have it for all wallets of a server, set the same there, with the lists on one line. It is also in `PRESETS` in
`apps/api/src/own-settings.ts`, so change both together:

```bash
TRUST_LISTS="https://trustlists-sandbox.eudihub.de/wrpac-provider.jwt https://trustlists-sandbox.eudihub.de/wrprc-provider.jwt https://trustlists-sandbox.eudihub.de/pid-provider.jwt access=https://conformance.eudiplo.com/trust/test-root.pem pid=https://conformance.eudiplo.com/trust/test-root.pem attestation=https://conformance.eudiplo.com/trust/test-root.pem"
REQUIRE_TRUSTED_VERIFIERS=true
```
