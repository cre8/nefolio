# Browser extension

`apps/extension` lets websites reach the wallet in Chrome, or another browser based on Chromium 120 or later, on a computer.

## Install it

1. Download it from <https://nefolio.eudi-wallet.dev/get>, and unzip it to a folder that you keep.
2. Open `chrome://extensions`, and turn on **Developer mode**.
3. Choose **Load unpacked**, and select the folder `nefolio-extension`.
4. Reload the pages that are already open.

It doesn't update by itself. Replace the folder with the one of the latest build, and reload the extension in
`chrome://extensions`. If the folder is in the same place, it keeps its settings.

The popup says when a newer build is available. For this, it asks the API of GitHub for the latest release each time you open
it, so GitHub sees your IP address. When that fails, it says nothing. The extension and the Android app share a build number,
so a newer build can also be one where only the app changed. Both are [released by hand](android.md#release-it). The extension
from `apps/extension` has no build number, and doesn't check.

To work on it, select `apps/extension` instead. It has no build step.

## What it does

It opens the wallet in a small window, where you see and confirm the request as usual:

- **Links**: `openid4vp://`, `openid-credential-offer://`, `haip://`, `haip-vp://`, `haip-vci://` and `eudi-openid4vp://`,
  also when a script opens them. After a presentation, the website continues in its own tab.
- **Digital Credentials API**: presentations with `openid4vp-v1-signed`, `openid4vp-v1-unsigned` and
  [`org-iso-mdoc`](protocols.md#websites-that-ask-for-an-mdoc). When a website offers several, the extension takes the first
  one with OpenID4VP, and `org-iso-mdoc` only without one, also when you only have a credential for that. When Chrome has the
  API itself, you first choose between this wallet and Chrome. Anything else, such as passkeys and calls from a frame, goes to
  Chrome.
- **Receiving credentials**: a website can also pass a credential offer to `navigator.credentials.create`, with
  [`openid4vci-v1`](protocols.md#websites-that-offer-a-credential). It hears back once the credential is in the wallet.

## Settings and limits

Click its icon to turn it off, or to use another wallet than `https://nefolio.eudi-wallet.dev`, such as
`http://localhost:5173`. While it is on, it runs on every website. The website of a request comes from Chrome, so a page can't
claim to be another one, and a presentation is bound to it. An unsigned request has no certificate, so a wallet with
`REQUIRE_TRUSTED_VERIFIERS=true` refuses it. A wallet on an older server refuses `org-iso-mdoc` and `openid4vci-v1` with a message.

It tests a website and the protocol, but not how a browser or phone finds and selects a wallet.
