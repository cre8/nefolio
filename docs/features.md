# What the wallet supports

✅ works, ⚠️ works in part, ❌ is missing, ➖ is not planned. A request that needs something that is missing is refused with
a message, unless noted otherwise.

## Receiving credentials (OpenID4VCI 1.0)

|     | Feature                                     | Notes                                                                                                                                               |
| --- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅  | SD-JWT VC, ISO mdoc                         | `dc+sd-jwt`, also under its former name `vc+sd-jwt`, and `mso_mdoc`                                                                                 |
| ✅  | Pre-authorized code                         | With or without a transaction code                                                                                                                  |
| ✅  | Authorization code                          | PKCE, pushed authorization requests, `scope` or `authorization_details`, see [Signing in at an issuer](protocols.md#signing-in-at-an-issuer)        |
| ✅  | Presentation in place of signing in         | Such as a PID for a driving licence                                                                                                                 |
| ✅  | DPoP                                        | With a new key for each issuance                                                                                                                    |
| ✅  | Proof types `jwt` and `attestation`         |                                                                                                                                                     |
| ✅  | Wallet and key attestations                 | They claim what the issuer asks for, and each can be revoked, see [Attestations](protocols.md#attestations)                                         |
| ✅  | Batches                                     | Up to 5 copies                                                                                                                                      |
| ✅  | Notifications                               | `credential_accepted`, `credential_failure` and `credential_deleted`, see [Notifications](protocols.md#notifications)                               |
| ✅  | Refresh tokens                              | Get new copies of a credential, also while no client is open, but not on Cloudflare, see [Renewing credentials](protocols.md#renewing-credentials)  |
| ✅  | Deferred issuance                           | Also while no client is open, but not on Cloudflare, see [Credentials that take longer](protocols.md#credentials-that-take-longer)                  |
| ✅  | Encrypted credential requests and responses | `ECDH-ES`, whenever the issuer supports it, see [Encryption](protocols.md#encryption)                                                               |
| ⚠️  | Used-up copies                              | Renewed when the issuer allows it. Otherwise the copy that was used least is used again, so verifiers could recognize it                            |
| ✅  | Starting at the wallet                      | Enter the address of an issuer and pick a credential, see [Starting at the wallet](protocols.md#starting-at-the-wallet)                             |
| ✅  | Catalog                                     | Pick a credential from a list of the server or your own, see [Catalogs](protocols.md#catalogs)                                                      |
| ✅  | Credentials without a key of the wallet     | SD-JWT VC only, with a warning, see [Credentials without a key](protocols.md#credentials-without-a-key)                                             |
| ⚠️  | SD-JWT VC type metadata                     | For the look, the names of claims and transactions. Without SVG templates and checks of the claims, see [Type metadata](protocols.md#type-metadata) |

## Presenting credentials (OpenID4VP 1.0)

|     | Feature                                         | Notes                                                                                                                                                                                                                            |
| --- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅  | DCQL                                            | With credential sets, claim sets, values and `trusted_authorities` (`aki`, `etsi_tl`)                                                                                                                                            |
| ✅  | Several credentials for one query               | `multiple`: you choose which ones, see [Several credentials for one query](protocols.md#several-credentials-for-one-query)                                                                                                       |
| ✅  | Selective disclosure                            | You see the exact claims before they are shared                                                                                                                                                                                  |
| ✅  | Response modes `direct_post`, `direct_post.jwt` | And `dc_api`, `dc_api.jwt`                                                                                                                                                                                                       |
| ✅  | Unsigned requests                               | `redirect_uri`. Refused when only trusted verifiers are allowed                                                                                                                                                                  |
| ✅  | Signed requests                                 | `x509_san_dns` and `x509_hash`. Other client identifier prefixes were not tested                                                                                                                                                 |
| ✅  | `request_uri_method=post`                       | Tells the verifier what the wallet can do, and refuses a request without its nonce, see [Asking for the request](protocols.md#asking-for-the-request)                                                                            |
| ✅  | Confirmation with the passkey                   | Bound to the request and to what you selected                                                                                                                                                                                    |
| ⚠️  | Digital Credentials API                         | Presentations with OpenID4VP or [`org-iso-mdoc`](protocols.md#websites-that-ask-for-an-mdoc), with the [browser extension](browser-extension.md) or the [Android app](android.md). Receiving with `openid4vci-v1`, with both too |
| ⚠️  | Transaction data                                | The four types of TS12, confirmed with an SD-JWT VC. With a warning when its issuer doesn't allow it, see [Confirming a transaction](protocols.md#confirming-a-transaction)                                                      |
| ➖  | Presentation Exchange                           | Not planned, as DCQL replaced it                                                                                                                                                                                                 |
| ➖  | Proximity (ISO 18013-5)                         | Not planned, as the wallet is for testing issuers and verifiers that are online                                                                                                                                                  |

## Trust and status

|     | Feature                                            | Notes                                                                                                                                                |
| --- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅  | Trust lists                                        | For issuers, verifiers and the signers of credentials, see [Trust](protocols.md#trust)                                                               |
| ✅  | Registration certificates                          | With a warning when a party asks for or offers more than it registered                                                                               |
| ✅  | Status of credentials                              | Expired, revoked and suspended. A change can take 6 minutes to show, see [Status](protocols.md#status-of-credentials)                                |
| ⚠️  | Who signed a trust list                            | Checked when the setting has the fingerprint of the signer. Otherwise whoever serves the URL decides who is trusted, see [Trust](protocols.md#trust) |
| ⚠️  | Revoked access certificates and credential signers | With the CRL that a certificate names, not with OCSP. For credentials only when they are received or renewed, see [Trust](protocols.md#trust)        |

## The wallet itself

|     | Feature                                | Notes                                                                                                                                                                                                           |
| --- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅  | Web app, Chrome extension, Android app | With the same account and credentials                                                                                                                                                                           |
| ✅  | Design of the issuer                   | Logo, background image, colors, and labels in the language of the browser. Without SVG templates                                                                                                                |
| ✅  | History                                | What was received, shared, declined, deleted and what failed, without the values                                                                                                                                |
| ✅  | Uses of a credential                   | Each credential shows where it was shared                                                                                                                                                                       |
| ✅  | Protocol log                           | What was exchanged and which check failed, without secrets and values, or everything if you want, see [Protocol log](protocol-log.md)                                                                           |
| ✅  | Deliberate mistakes                    | For one request, to test that an issuer or a verifier refuses them, see [Deliberate mistakes](testing.md#deliberate-mistakes)                                                                                   |
| ✅  | Settings for each wallet               | Trust lists, untrusted verifiers, client ID, catalogs and the full log, see [Settings of a wallet](protocols.md#settings-of-a-wallet)                                                                           |
| ✅  | Sign in with a passkey                 | With backup passkeys, each added or removed after a confirmation with another one. There is no other way to recover a wallet. Passkeys and signed-in devices are managed in the web app, not in the Android app |
| ✅  | Revoke the wallet                      | Revokes its attestations, so that issuers can revoke its credentials. For good, see [Revoking a wallet](protocols.md#revoking-a-wallet)                                                                         |
| ✅  | Closed sign-up                         | The operator can stop new wallets from being created, see [Close the sign-up](docker.md#close-the-sign-up)                                                                                                      |
| ✅  | Delete the wallet                      | With everything that the server has of it, after a confirmation with the passkey, see [Deleting a wallet](docker.md#deleting-a-wallet)                                                                          |
| ⚠️  | Notifications                          | When a credential arrived later or failed: in the activity, and as a message of the browser if the [operator set it up](docker.md#notifications). Not on Android or Cloudflare                                  |
| ✅  | Abandoned wallets                      | Deleted after a time that the operator sets, by default never, see [Abandoned wallets](docker.md#abandoned-wallets). Not on Cloudflare                                                                          |
| ✅  | Several clients at once                | Each presentation uses another copy, and only one client renews a credential                                                                                                                                    |
| ✅  | Limits against abuse                   | For each user and address, and for the size of what is received, see [Limits](docker.md#limits)                                                                                                                 |
| ⚠️  | Protected keys                         | Software keys, [encrypted](deploy.md#encrypt-the-keys) with a secret. The server can use them, unless they are [apart](docker.md)                                                                               |
| ➖  | iPhone app                             | Not planned, as the web app works on an iPhone, and the Android app covers what needs an app                                                                                                                    |
