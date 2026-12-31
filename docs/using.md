# Using the wallet

Open <https://nefolio.eudi-wallet.dev>, enter a name and choose **Create with a passkey**. The passkey is how you sign in and
how you confirm what you share. There is no password, and nobody can restore a wallet without its passkeys, so add a second one
in the **Settings** of the web version if you want to keep it.

To use a server of your own, or that of someone else, choose **Use another server** on the start page and enter its address. Each
server has its own wallets, so you can't open a wallet of one on another. [Run it with Docker](docker.md) says how to run one. The
extension has [its own setting](browser-extension.md#settings-and-limits) for the address.

The same wallet works in the browser, in the [Android app](android.md) and with the [browser extension](browser-extension.md).

> **For testing only.** Whoever runs the server can use the keys and read the credentials. Don't put real ones in it.

## Get a credential

There are four ways to start:

- **Scan** the QR code of an issuer with the round button on the overview
- **Paste** its link: the same button, then **Paste a link**. That also takes the address of an issuer, see
  [Starting at the wallet](protocols.md#starting-at-the-wallet)
- **Pick** one with **+** from a [catalog](protocols.md#catalogs)
- **Open** a link on a website, with the app or the extension

The wallet first shows what is offered, by whom, and whether it trusts them. Nothing is received until you choose **Add**. If the
issuer sent you a code, enter it there. If it wants you to sign in, the button says **Continue** and opens its page, and you come
back to the wallet afterwards.

![Three screens: an offer with the data in it and a trusted issuer, the credential that was added, and the overview with two cards](images/receive.png)

Some issuers need time. The overview then shows that the credential is being prepared, and it arrives
[by itself](protocols.md#credentials-that-take-longer).

## Share it

Scan or paste the request of a verifier in the same way. The wallet shows who asks, the purpose they registered, and the exact
values that they would get. If several credentials match, you choose which one to use.

**Share** asks for your passkey. It confirms this request with exactly this data. With **Decline** the verifier gets nothing.

![Three screens: a request with the values that will be shared, the confirmation that the verifier received them, and the activity](images/share.png)

## Trusted or not verified

Below the name of an issuer or a verifier is what the wallet found out about them:

- **Trusted**: its certificate comes from an authority on a trust list. It says which one.
- **Not verified**: it doesn't, with the reason. You can usually still go on, as this is a wallet for testing.

[Trust](protocols.md#trust) has the details, and [Troubleshooting](troubleshooting.md#not-verified) what to do about it.

## Look things up

- **Activity** lists what you received, shared and declined, and what failed. It has the names of the data, not the values.
- **Protocol log**, in an entry of the activity and below an error, shows [each step of a request](protocol-log.md).
- **A credential** shows its data, its status and where you used it when you open it. There you can also renew or delete it.

## End it

At the bottom of the settings you can [revoke the wallet](protocols.md#revoking-a-wallet), so that issuers can learn that it is no
longer valid, or [delete it](docker.md#deleting-a-wallet) with all that is in it. Both are for good, and need your passkey.
