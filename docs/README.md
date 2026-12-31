# Nefolio

A cloud wallet to test EUDI issuers and verifiers with. It receives SD-JWT VCs and ISO mdocs with OpenID4VCI 1.0, and presents
them with OpenID4VP 1.0.

> **For testing only.** The server keeps the private keys in software and can use them without you. Don't put real credentials
> in it.

Open it at <https://nefolio.eudi-wallet.dev> and create a wallet with a passkey. There is nothing to install. For links on
websites and the Digital Credentials API, [get the app or the extension](https://nefolio.eudi-wallet.dev/get).

## Test your issuer

1. Scan the QR code of your credential offer with the wallet, or paste its link. Without an offer,
   [enter the address of the issuer](protocols.md#starting-at-the-wallet).
2. If users sign in at your issuer, it may have to know the wallet first:
   [client ID and redirect URI](protocols.md#signing-in-at-an-issuer).
3. If the wallet doesn't trust your issuer, add your [trust list or root certificate](protocols.md#settings-of-a-wallet) to
   the settings of your wallet.
4. Check that your issuer refuses [deliberate mistakes](testing.md#issuers), such as a proof by another key.

## Test your verifier

1. Get a credential that your verifier asks for, from your own issuer or with + from the [catalog](protocols.md#catalogs).
2. Scan the QR code of your request, or paste its link. The wallet shows who asks and for which claims, before you confirm.
3. If the wallet doesn't trust your verifier, see [how it decides that](protocols.md#trust).
4. Check that your verifier refuses [deliberate mistakes](testing.md#verifiers), such as a wrong nonce.

When something fails, the [protocol log](protocol-log.md) shows what was exchanged. [What the wallet supports](features.md) says
whether a feature is missing.

The public wallet only connects to public addresses over https. To test something on your own computer,
[run the wallet there](https://github.com/cre8/nefolio#run-it).

## Run your own

- [With Docker](docker.md): the wallet and its signer, on your own server
- [On Cloudflare](deploy.md): database, settings, encrypting the keys
- [Monitoring](monitoring.md): errors in Sentry, what is sent and what is not

## Develop it

[Architecture](architecture.md) has the structure, the API for clients and the rules for the code. The source is on
[GitHub](https://github.com/cre8/nefolio).
