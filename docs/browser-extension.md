# Browser extension

`apps/extension` lets websites reach the wallet in Chrome, or another browser based on Chromium 120 or later, on a computer.

## Install it

It has no build step:

1. Open `chrome://extensions`, and turn on **Developer mode**.
2. Choose **Load unpacked**, and select the folder `apps/extension`.
3. Reload the pages that are already open.

## What it does

It opens the wallet in a small window, where you see and confirm the request as usual:

- **Links**: `openid4vp://`, `openid-credential-offer://`, `haip://`, `haip-vp://`, `haip-vci://` and `eudi-openid4vp://`,
  also when a script opens them. After a presentation, the website continues in its own tab.
- **Digital Credentials API**: presentations with `openid4vp-v1-signed` and `openid4vp-v1-unsigned`. When Chrome has the
  API itself, you first choose between this wallet and Chrome. Anything else, such as `org-iso-mdoc`, credential
  issuance, passkeys and calls from a frame, goes to Chrome.

## Settings and limits

Click its icon to turn it off, or to use another wallet than `https://nefolio.eudi-wallet.dev`, such as
`http://localhost:5173`. While it is on, it runs on every website. The website of a request comes from Chrome, so a page can't
claim to be another one, and a presentation is bound to it. An unsigned request has no certificate, so a wallet with
`REQUIRE_TRUSTED_VERIFIERS=true` refuses it.

It tests a website and the protocol, but not how a browser or phone finds and selects a wallet.
