# Troubleshooting

Start with the **Protocol log**, below the error or in the entry of the **Activity**. It has every step, marks the one that failed, and
says what caused it. [Protocol log](protocol-log.md) explains it. For a bug report, export it there, and look through it first.

When what you need is `[hidden]`, let the wallet [keep everything](protocol-log.md#everything-as-it-was) and try again.

## Nothing can be reached

| In the log or the error                            | What it means                                                                                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Only https is allowed`                            | The address starts with `http`. The wallet only allows that with [`ALLOW_LOCAL_PARTIES`](settings.md#for-tests), which is off on a public server   |
| `The host has no public address`                   | It is `localhost` or in a private network. The server of the wallet connects to it, not your phone or browser. Run the wallet on the same computer |
| `The address of an issuer has to start with https` | The same, for the address of an issuer that you entered                                                                                            |
| `The issuer could not be reached`                  | Its metadata didn't load. Open `/.well-known/openid-credential-issuer` of the issuer yourself, and compare it with the log                         |
| `The request expired or was already handled`       | Each link is only good for some time, and often only once. Get a new one                                                                           |

## Not verified

The wallet shows why below the name:

| Reason                                                  | What to do                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `It does not identify itself with a certificate`        | A verifier has to sign its request, and an issuer its metadata, with an access certificate       |
| `Its certificate is not from the trust list of …`       | Add the trust list or the root certificate to [your settings](protocols.md#settings-of-a-wallet) |
| `There is no trust list of …`                           | You only have lists for other roles, for example with **Only my own**. Add one for this role     |
| `Not all trust lists could be loaded, see the settings` | The settings say which one and why                                                               |

`The verifier is not trusted, so the request was refused` means that the wallet doesn't leave it to you. Change **Verifiers that are not
trusted** under **Settings → Setup for your tests**. The setup **Public test services** turns that on too.

If you pinned a list with `#sha256=` and it doesn't load any more, its signer may have changed. The error has the fingerprint of the
actual one.

## Signing in at the issuer fails

- **The issuer doesn't know the client**, or refuses the redirect URI: register [both](test-issuer.md#2-let-users-sign-in). The
  redirect URI has to be exactly the same, with `/callback` and without a slash at the end.
- **`The issuer did not give access to the credential`**: what follows is the answer of the issuer. `invalid_client` often means that
  it requires a wallet attestation and doesn't trust the [certificate of the wallet provider](protocols.md#attestations).
- **You came back to another browser**: sign in to the same wallet there. That works for an hour.

## No credential matches

`You don't have a matching credential` means that no credential has everything the request needs. In the protocol log, compare the
`dcql_query` with the technical details of your credential:

- The format: `dc+sd-jwt` and `mso_mdoc` are different credentials, also with the same data
- The type: `vct_values` or `doctype_value` has to be the same, letter by letter
- The claims: each that is required has to be there, with one of the `values` if the query has some
- The issuer: with `trusted_authorities`, only those from certain issuers match
- The key: one [without a key](protocols.md#credentials-without-a-key) only matches when the query allows it

`Only presentation requests with DCQL are supported` means that the verifier uses Presentation Exchange, from a draft of OpenID4VP.

## The verifier refuses it

`The verifier rejected the response` has its status and what it said. The wallet did its part, so look at the log of the verifier.
Often it doesn't trust the issuer of the credential. Check that no mistake was picked: the entry in the activity would say so.

## Passkeys

- **The wallet is empty, or no passkey is offered**: a passkey only works for the host name that it was made on. A wallet on
  `localhost` or on another server is another wallet.
- **No passkey on your own server**: it needs `https`, except on `localhost`, and [`WEB_URL`](settings.md#always) has to be what is in
  the address bar.
- **Not in the Android app**: see [Use it with your own server](android.md#use-it-with-your-own-server).

## Your own server

- **Users get `Too many requests` together**: the server sees all of them with one address. Set
  [`TRUSTED_PROXIES`](docker.md#on-a-server) to the number of proxies.
- **`/api/health` answers with 503**: the database or the signer can't be used, and the log of the server says why. See
  [Health and restarts](docker.md#health-and-restarts).
- **Nobody can create a wallet**: [`ALLOW_SIGN_UP`](docker.md#close-the-sign-up) is off.
- **Something is not in `compose.yaml`**: a setting in `.env` only reaches the container when it is listed there.

## Report a bug

[Open an issue](https://github.com/cre8/nefolio/issues) with the exported log, the version from the bottom of the settings, and what you
expected. Don't add real data.
