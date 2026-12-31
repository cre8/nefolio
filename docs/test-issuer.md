# Test your issuer

How to get a credential from your own issuer (OpenID4VCI 1.0), and to check that it refuses what it should.

## Before you start

- **It has to be reachable** over `https` at a public address. The public wallet refuses anything else, also `localhost`. For an
  issuer on your computer, [run the wallet there](https://github.com/cre8/nefolio#run-it) with `ALLOW_LOCAL_PARTIES=true`.
- **What it offers has to be supported**: SD-JWT VC (`dc+sd-jwt`) or mdoc (`mso_mdoc`).
  [What the wallet supports](features.md#receiving-credentials-openid4vci-10) has the rest.

## 1. Receive a credential

Scan the QR code of an offer, or paste its link (`openid-credential-offer://…`). Without an offer, paste the address of the
issuer (the `credential_issuer`), and pick one of its credentials. Check in the wallet:

- The name, the look and the names of the claims, which come from your metadata
- That the values are right once it was added
- That your issuer is trusted, see [below](#3-let-the-wallet-trust-it)

If it fails, open the [protocol log](protocol-log.md) below the error. The step that went wrong is marked.

## 2. Let users sign in

For an offer with the authorization code grant, or without an offer, the wallet opens your page. If your authorization server only
accepts clients that it knows, register these:

| What         | Public wallet                              | Your own                                           |
| ------------ | ------------------------------------------ | -------------------------------------------------- |
| Client ID    | `nefolio`                                  | `nefolio`, or [`CLIENT_ID`](settings.md#for-tests) |
| Redirect URI | `https://nefolio.eudi-wallet.dev/callback` | The origin of your wallet with `/callback`         |

To use another client ID, change it under **Settings → Setup for your tests**.

If you require a wallet attestation or a key attestation, your issuer has to trust the certificate of the wallet provider. Download it
in the settings, or from <https://nefolio.eudi-wallet.dev/api/wallet-provider/certificate.pem>.
[Attestations](protocols.md#attestations) says what is in them, and what they don't prove.

## 3. Let the wallet trust it

It works without this, but the wallet then says **Not verified**. Two things are checked:

- **The issuer**, by the access certificate that signed its metadata
- **The credential**, by the certificate of who signed it

If both are on a trust list, add the list under **Settings → Setup for your tests → Trust lists**, one address in each line. If you only
have a root certificate, name it with its role:

```text
https://lists.example/pid-providers.jwt
access=https://issuer.example/access-root.pem
pid=https://issuer.example/pid-root.pem
```

Use `attestation=` instead of `pid=` for anything that is not a PID. This only changes your wallet, see
[Settings of a wallet](protocols.md#settings-of-a-wallet).

## 4. Try what happens later

- **Renewing**: with a refresh token, open the credential and choose [**Renew**](protocols.md#renewing-credentials).
- **Revoking**: change its status on your status list, then choose **Check the status now** in the technical details. See
  [Status of credentials](protocols.md#status-of-credentials).
- **Taking longer**: [defer](protocols.md#credentials-that-take-longer) a credential.
- **Notifications**: the wallet [tells your issuer](protocols.md#notifications) whether the credential was saved.

## 5. Check that it refuses mistakes

An issuer that only ever sees correct wallets may not check anything. Open **Test a mistake** in an offer, pick one, and choose
**Add**:

| Your issuer should notice           | Mistake                                                    |
| ----------------------------------- | ---------------------------------------------------------- |
| That the proof is not for this flow | Wrong nonce in the proof, No nonce in the proof, Old proof |
| That the key is not the wallet's    | Proof by another key, Wrong DPoP proof                     |
| That the wallet is not valid        | Expired wallet attestation, Revoked wallet attestation     |
| That another client uses the code   | Wrong PKCE verifier                                        |

First check that the same offer works without a mistake, and use a new offer for each. **The mistake was refused** is what you want.
**The mistake was accepted** is a finding. The list has only those that are possible for the offer, and
[Deliberate mistakes](testing.md#issuers) says why each has to be refused.

## Next

To run tests like these by themselves, see [Against others](testing.md#against-others).
