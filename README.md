# Nefolio

**Your credentials. Wherever you are.**

A cloud wallet to test EUDI issuers and verifiers with. It is built on the packages of
[identity-common-ts](https://github.com/openwallet-foundation-labs/identity-common-ts).

> **For testing only.** The server keeps the private keys in software and can use them without you, and anyone who can open
> the app can create a wallet, unless you [close the sign-up](docs/docker.md#close-the-sign-up). Don't put real credentials in it.

## What it does

- **Receive** SD-JWT VCs and ISO mdocs with OpenID4VCI 1.0, with a code, by signing in at the issuer or from a
  catalog, and renew them
- **Present** them with OpenID4VP 1.0, after you saw the exact claims and confirmed with your passkey
- **Check** issuers, verifiers and credentials against trust lists, registration certificates and status lists
- **Look up** what you received, shared, declined and deleted
- **Use it** in a browser, with a [Chrome extension](docs/browser-extension.md) and an [Android app](docs/android.md), which
  also open wallet links and answer the Digital Credentials API

It is for parties that are online, so proximity is not planned, and neither is an iPhone app. [What the wallet supports](docs/features.md) has the full list of what works and what doesn't.

Open it at <https://nefolio.eudi-wallet.dev>, or [get the app and the extension](https://nefolio.eudi-wallet.dev/get).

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
curl "http://localhost:3100/offer"            # ?tx_code=1234 for a code, ?signin to sign in, ?attested for a key attestation, ?card for a payment card
curl "http://localhost:3100/request"          # ?signed for a signed request, ?post for one that the wallet asks for with POST, ?signed&overask to ask for more than registered
```

Add `format=mdoc` to either for an mdoc instead of an SD-JWT VC. <http://localhost:3100> is a website with links and the Digital
Credentials API, to try the [browser extension](docs/browser-extension.md) with.

The test parties have their own trust lists, which `.env.example` refers to. They are created again with each start.

To test with other parties, set `TRUST_LISTS` to theirs or remove it, and turn off `ALLOW_LOCAL_PARTIES`. The wallet then only connects to public addresses over
https. Each user can also change the trust lists for their own wallet, see [Settings of a wallet](docs/protocols.md#settings-of-a-wallet).

See [Testing](docs/testing.md#against-others) for the EUDI playground and Wallet QA.

To run it as one server, `pnpm build`, set `WEB_URL` to the public origin, and run `pnpm --filter @wallet/api start`.
Passkeys and the camera need https, except on localhost.

Or run it with [Docker](docs/docker.md), with the private keys in a container of their own.

`pnpm dev` uses other ports if these are taken, and prints them. So several git worktrees can run at once. `pnpm setup:worktree`
prepares a new one.

## Documentation

Read it at <https://docs.nefolio.eudi-wallet.dev>, or here:

- [Using the wallet](docs/using.md): get a credential and share it
- [Test your issuer](docs/test-issuer.md) and [your verifier](docs/test-verifier.md), step by step
- [Troubleshooting](docs/troubleshooting.md): what the errors mean
- [What the wallet supports](docs/features.md): what works and what is missing
- [Deploy it to Cloudflare](docs/deploy.md): database, settings, encrypting the keys
- [Run it with Docker](docs/docker.md): the wallet and its signer, on your own server
- [Settings](docs/settings.md): all settings of a server, with their defaults
- [Monitoring](docs/monitoring.md): how much it is used, and errors in Sentry
- [Android app](docs/android.md): signing key, installation
- [Browser extension](docs/browser-extension.md): installation, what it opens, limits
- [Protocols and trust](docs/protocols.md): signing in at an issuer, trust lists, attestations
- [Protocol log](docs/protocol-log.md): what was exchanged with an issuer or a verifier, what is hidden, and how to see everything
- [Testing](docs/testing.md): the web app in a browser, and the wallet against the EUDI playground and Wallet QA
- [Architecture](docs/architecture.md): structure, API for clients, development

## Why Nefolio?

**Nefolio** combines the Greek word _néfos_ (νέφος), meaning "cloud", with _folio_, representing a collection of documents.

The name reflects the core idea of a cloud-based digital credential wallet that makes credentials accessible across multiple
devices and platforms. It also continues the Greek-inspired naming tradition of EUDIPLO while establishing its own independent
identity.

## License

[Apache-2.0](LICENSE)
