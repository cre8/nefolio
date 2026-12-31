# Test your verifier

How to answer a request of your own verifier (OpenID4VP 1.0), and to check that it refuses what it should.

## Before you start

- **It has to be reachable** over `https` at a public address. The public wallet refuses anything else, also `localhost`. For a
  verifier on your computer, [run the wallet there](https://github.com/cre8/nefolio#run-it) with `ALLOW_LOCAL_PARTIES=true`.
- **It has to ask with DCQL**. [What the wallet supports](features.md#presenting-credentials-openid4vp-10) has the rest.

## 1. Get a credential that fits

Take one from [your own issuer](test-issuer.md), or pick one with **+**. Its type (`vct` or `docType`) and its claims have to match
your query. If your verifier only accepts certain issuers, it has to trust the one of this credential.

## 2. Answer a request

Scan the QR code, or paste the link (`openid4vp://…`). Check in the wallet:

- That it shows your verifier with the right name and purpose
- That it asks for the claims you expect, and no others
- That you come back to your page after **Share**, if your verifier returns a `redirect_uri`

Then look at your own page. OpenID4VP doesn't make a verifier tell the wallet what it thinks of a presentation, so only your page
knows whether it was accepted.

If the wallet says **You don't have a matching credential**, see [Troubleshooting](troubleshooting.md#no-credential-matches).

## 3. Let the wallet trust it

It works without this, but the wallet then says **Not verified**. To be trusted, a verifier signs its request with an access
certificate from an authority on a trust list. To add your own, open **Settings → Setup for your tests → Trust lists**:

```text
access=https://verifier.example/access-root.pem
```

For the registered purpose, send a registration certificate in `verifier_info`, and add the root of its registrar with
`registration=`. The wallet warns when you ask for more than is registered. See [Trust](protocols.md#trust).

To see what a stricter wallet does, set **Verifiers that are not trusted** to **Always refuse them**.

## 4. Use the Digital Credentials API

To get the presentation in your page instead of over a link, use `navigator.credentials.get`. It needs the
[browser extension](browser-extension.md) on a computer, or the [Android app](android.md) on a phone. The wallet answers
`openid4vp-v1-signed`, `openid4vp-v1-unsigned` and [`org-iso-mdoc`](protocols.md#websites-that-ask-for-an-mdoc).

## 5. Check that it refuses mistakes

A verifier that only ever sees correct wallets may not check anything. Open **Test a mistake** in a request, pick one, and choose
**Share**:

![Three screens: the mistake "Wrong nonce" is picked, the wallet says that it was refused, and the protocol log shows the answer of the verifier](images/mistake.png)

| Your verifier should notice            | Mistake                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------- |
| That someone sends an old presentation | Wrong nonce, Old key binding, Expired key binding, Wrong session transcript |
| That it was made for another verifier  | Wrong audience, Wrong session transcript                                    |
| That someone else has the credential   | Wrong key, No key binding                                                   |
| That the data was changed              | Changed data                                                                |
| That another transaction was confirmed | Wrong transaction                                                           |

First check that the same request works without a mistake, and use a new request for each. **The mistake was refused** is what you want.
**The mistake was accepted** means that your endpoint took the response, so look at your page before you call it a bug. The list has
only those that are possible for the request, and [Deliberate mistakes](testing.md#verifiers) says why each has to be refused.

## 6. Try the special cases

- [Several credentials](protocols.md#several-credentials-for-one-query) for one query
- [Confirming a transaction](protocols.md#confirming-a-transaction), such as a payment
- [Asking for the request with POST](protocols.md#asking-for-the-request), with a nonce of the wallet
- [A credential that was revoked](protocols.md#status-of-credentials), which the wallet still lets you share
