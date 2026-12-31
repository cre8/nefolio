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
Android can't share a log of more than 300,000 characters. Export that one in the web version.

## Everything as it was

What is hidden can be what you are looking for, such as a wrong signature, a field that the wallet doesn't know, or a cookie. So
the wallet can also keep each request and response as it was. Turn it on in **Settings → Setup for your tests → Protocol log →
Everything**. It is off at first, and only for requests from then on. A request says that it is on.

Such a log has **Show secrets and my data**, with:

- **Every header and body** as text, also of fields and types that the wallet doesn't know, pages and cookies
- **What is in them**, in a section of its own: JWTs, SD-JWT VCs with their disclosures, mdocs, certificates and what was encrypted
- **The whole link or request** that the wallet received, and what goes back to a website
- **Complete messages** of errors and what caused them

**Export without secrets and my data** gives the same as without this setting, so that you can record everything and still pass on
a log. **Export with secrets and my data** has tokens, codes, credentials and the values of your data. Someone who gets it soon enough could use
some of them, so only give it to someone who may see them. In the Android app both start with **Share**. For scripts, that is
`GET /api/protocol-logs/:id/export`, and the same with `?full=true`.

- The full log is encrypted like the tokens when the server has a
  [secret for that](deploy.md#encrypt-the-keys), and otherwise in the clear. Whoever runs the server can read it.
- It is kept as long as the other one, also when you turn this off. To delete it before that, delete the entry in the activity. A
  request that you closed without an answer has no entry, and goes after the seven days.
- Each user has up to 16 MB. When there is more, the oldest logs only keep what is not secret. Above 800 KB for one step of the
  user, such as approving, the longest texts are cut. A body of more than 512 KB is left out.
- What is decoded has a limit too, for all steps of a log together. A log that is above it says so where it ends. What was exchanged
  is still there as text.
- You can show or export logs with everything ten times at once, and then 20 times per minute, see [Limits](docker.md#limits).
- An encrypted response is there as it was sent. What is in it is shown without the signatures of your keys, as the
  [signer](docker.md#encrypted-responses) doesn't give them to the wallet. Private keys are never in a log.
- When a server redirects, only the last answer is there, with the address it is from.
- Headers that Node.js adds by itself, such as `Host` and `User-Agent`, are missing.
- An operator can turn it off with `ALLOW_OWN_SETTINGS=false`, together with the other settings of users.

## What is not in it

This is about the log without secrets, which is always there. Everything is hidden before it is stored, unless the wallet knows that it can be shown:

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
first, and what was kept [as it was](#everything-as-it-was) counts on its own. Expired logs are deleted once an hour, on Cloudflare when any wallet writes the next one. Nothing of a log goes to [Sentry](monitoring.md).

Not logged, also not with everything, are:

- Input that is not a link, or a request that expired or was already handled. But the return from a sign-in that the wallet
  doesn't expect is logged, as an issuer can have changed the `state`
- An issuer whose address was entered, unless it could not be read, and catalogs
- Trust lists, the status of credentials in the overview, and images
- Asking again for a credential that is not ready yet
- Renewals that failed, except for the last one of a credential

A log that can't be written doesn't stop the request.
