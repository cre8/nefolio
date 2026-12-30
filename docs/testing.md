# Test it against others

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

## By hand

To use the public instances of both by hand, set this for the wallet, on one line. Their verifiers have certificates of the
German EUDI sandbox, and Wallet QA expects that the wallet refuses other verifiers:

```bash
TRUST_LISTS="https://trustlists-sandbox.eudihub.de/wrpac-provider.jwt https://trustlists-sandbox.eudihub.de/wrprc-provider.jwt https://trustlists-sandbox.eudihub.de/pid-provider.jwt access=https://conformance.eudiplo.com/trust/test-root.pem pid=https://conformance.eudiplo.com/trust/test-root.pem attestation=https://conformance.eudiplo.com/trust/test-root.pem"
REQUIRE_TRUSTED_VERIFIERS=true
```
