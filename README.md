# Nefolio

**Your credentials. Wherever you are.**

A cloud wallet to test EUDI issuers and verifiers with. It is built on the packages of
[identity-common-ts](https://github.com/openwallet-foundation-labs/identity-common-ts).

> **For testing only.** Private keys are stored unprotected in the database, and anyone who can open the app can create a
> wallet. Don't put real credentials in it.

## What works

- Receive SD-JWT VCs and ISO mdocs with OpenID4VCI 1.0: pre-authorized code with transaction code, or by signing in at
  the issuer, see [Signing in at an issuer](docs/protocols.md#signing-in-at-an-issuer). With DPoP, and batches of up to 5 copies
- Identify itself to issuers with a wallet attestation, and attest its keys, see [Attestations](docs/protocols.md#attestations)
- Present them with OpenID4VP 1.0: DCQL, `direct_post` and `direct_post.jwt`, unsigned (`redirect_uri`) and signed
  (`x509_san_dns`, `x509_hash`) requests
- Present a credential to an issuer that asks for it in place of signing in, such as a PID for a driving licence
- Choose between credentials when a verifier accepts several, and only offer those of the issuers it trusts
  (`trusted_authorities` with `aki` or `etsi_tl`)
- Show credentials as their issuers design them, with names and labels in the language of the browser, and mark expired,
  revoked and suspended ones. An offer shows the card and which data the credential will have
- Check issuers and verifiers against trust lists, and what they registered, see [Trust](docs/protocols.md#trust)
- Sign in with a passkey, scan or paste a request, and see the exact claims before they are shared
- Confirm each presentation with the passkey. What it signs is bound to the request and to what you selected, so the server
  only signs what you confirmed
- Look up in the history what you received, shared, declined and deleted, and what failed. As the Architecture and Reference
  Framework requires, it has which data was shared but not the values
- On a computer, open wallet links and answer the Digital Credentials API with a Chrome extension, see
  [Browser extension](docs/browser-extension.md)
- On an Android phone, do the same with an app, see [Android app](docs/android.md)

## What doesn't work yet

Proximity, an iPhone app, deferred issuance, encrypted credential
responses, transaction data, getting new copies when they are used up, and telling the issuer that a credential was
deleted. A request that needs one of the protocol features is rejected with a message. Credentials that are not bound to a
key of the wallet are refused.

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
Credentials API, to try the [browser extension](docs/browser-extension.md) with.

The test parties have their own trust lists, which `.env.example` refers to. They are created again with each start.

To test with other parties, set `TRUST_LISTS` to theirs or remove it, and turn off `ALLOW_LOCAL_PARTIES`. The wallet then only connects to public addresses over
https.

See [Test it against others](docs/testing.md) for the EUDI playground and Wallet QA.

To run it as one server, `pnpm build`, set `WEB_URL` to the public origin, and run `pnpm --filter @wallet/api start`.
Passkeys and the camera need https, except on localhost.

## Documentation

- [Deploy it to Cloudflare](docs/deploy.md): GitHub Actions, settings, another account
- [Android app](docs/android.md): signing key, installation
- [Browser extension](docs/browser-extension.md): installation, what it opens, limits
- [Protocols and trust](docs/protocols.md): signing in at an issuer, trust lists, attestations
- [Test it against others](docs/testing.md): the EUDI playground and Wallet QA
- [Architecture](docs/architecture.md): structure, API for clients, development

## Why Nefolio?

**Nefolio** combines the Greek word _néfos_ (νέφος), meaning "cloud", with _folio_, representing a collection of documents.

The name reflects the core idea of a cloud-based digital credential wallet that makes credentials accessible across multiple
devices and platforms. It also continues the Greek-inspired naming tradition of EUDIPLO while establishing its own independent
identity.

Technical names are still `eudi-test-wallet`: the client ID that issuers know, the Worker and its database, and the scheme and
package of the Android app. A change to them would break registrations and installed apps.
