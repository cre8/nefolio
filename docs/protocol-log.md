# Protocol log

The wallet keeps what it exchanged with an issuer or a verifier, so that you can see which check failed and what was sent
before that. Open it with **Protocol log**, in an entry of the activity or below the error of a request. A request that the
wallet could not even show is in the activity as well, with its log.

A log has the steps of a request, also when they are far apart, such as before and after signing in at the issuer:

- **What the wallet received**: the link, or the request of a website
- **Each HTTP exchange**: method, address, status, duration, and the headers and bodies that say something about the protocol
- **What goes back to a website** with the Digital Credentials API
- **The mistake** that you chose to [test the other side](testing.md#deliberate-mistakes), and what came of it
- **The error**, with what caused it. The step that failed is marked
- **Your settings**, when you changed those of the server for your wallet. Without the addresses of your trust lists, as these
  can have secrets

JWTs, SD-JWT VCs, mdocs, attestations, DPoP proofs and DCQL are decoded, and so is what was encrypted. `$type` says what it
was. **Export as JSON** downloads it for a bug report, in the Android app **Share as JSON** passes it to another app.

## What is not in it

Everything is hidden before it is stored, unless the wallet knows that it can be shown:

- **Secrets**: tokens, codes, transaction codes, `state`, PKCE, cookies and private keys are `[hidden]`, also in addresses,
  headers and the texts of errors.
- **Your data**: the names of claims are there, but never the values. This includes the values that a verifier asks for.
- **Signatures**, and the salts and digests of an SD-JWT VC. So nobody can use a token or a credential from a log, or find
  out a value by trying.
- **Fields that the wallet doesn't know**: their names are there, their values are not. When you miss one, add it to
  `packages/core/src/protocol-fields.ts`.

Pages and other texts are only there with their type and length. Large bodies are cut, the largest parts first.

It does say with whom you used the wallet and when, which data they asked for, and the public keys and nonces. **Look through
an export before you publish it**: a party can put anything into the name of a field, or a text that the wallet can't
recognize as yours into an error.

## How long it is kept

The server deletes a log after seven days, and with its entry in the activity. Each user has up to 4 MB, then the oldest go
first. Expired logs are deleted once an hour, on Cloudflare when any wallet writes the next one. Nothing of a log goes to [Sentry](monitoring.md).

Not logged are:

- Input that is not a link, or a request that expired or was already handled. But the return from a sign-in that the wallet
  doesn't expect is logged, as an issuer can have changed the `state`
- An issuer whose address was entered, unless it could not be read, and catalogs
- Trust lists, the status of credentials in the overview, and images
- Asking again for a credential that is not ready yet
- Renewals that failed, except for the last one of a credential

A log that can't be written doesn't stop the request.
