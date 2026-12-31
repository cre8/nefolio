# Nefolio

A cloud wallet to test EUDI issuers and verifiers with. It receives SD-JWT VCs and ISO mdocs with OpenID4VCI 1.0, and presents
them with OpenID4VP 1.0.

> **For testing only.** The server keeps the private keys in software and can use them without you. Don't put real credentials
> in it.

Open it at <https://nefolio.eudi-wallet.dev> and create a wallet with a passkey. There is nothing to install. For links on
websites and the Digital Credentials API, [get the app or the extension](https://nefolio.eudi-wallet.dev/get).

## Use it

- [Using the wallet](using.md): create one, get a credential, share it
- [Test your issuer](test-issuer.md): from the first offer to checking that it refuses mistakes
- [Test your verifier](test-verifier.md): the same for a request
- [Troubleshooting](troubleshooting.md): what the errors mean, and what to do about them

[What the wallet supports](features.md) says whether a feature is missing. The public wallet only connects to public addresses over
https. To test something on your own computer, [run the wallet there](https://github.com/cre8/nefolio#run-it).

## Run your own

- [With Docker](docker.md): the wallet and its signer, on your own server
- [On Cloudflare](deploy.md): database, settings, encrypting the keys
- [Settings](settings.md): all of them, with their defaults
- [Monitoring](monitoring.md): errors in Sentry, what is sent and what is not

## Develop it

[Architecture](architecture.md) has the structure, the API for clients and the rules for the code. The source is on
[GitHub](https://github.com/cre8/nefolio).
