# Android app

`apps/mobile` is an Expo app for the same wallet: the same server, passkey and credentials as in the browser. It adds what
a website can't do on a phone:

- **Links**: it opens when you tap `openid4vp://`, `openid-credential-offer://`, `haip://`, `haip-vp://`, `haip-vci://` and
  `eudi-openid4vp://`
- **Digital Credentials API**: Android offers the credentials of the wallet when a website asks for one with
  `openid4vp-v1-signed`, `openid4vp-v1-unsigned` or [`org-iso-mdoc`](protocols.md#websites-that-ask-for-an-mdoc). Android
  matches the request with your credentials itself. For this, the names, claims and values of your credentials are also
  stored on the phone, until you sign out. Portraits and other long values are left out
- **Receiving from a website**: Android offers the wallet when a website offers a credential with `openid4vci-v1`, see
  [below](#receive-from-a-website)

## Receive from a website

When a website [offers a credential](protocols.md#websites-that-offer-a-credential), Android shows "Save to Nefolio", and the
wallet then opens over the browser. The origin is what Android reports. It needs:

- **Google Play services** 24.31 or newer, also for presenting. No Google account is needed for it.
- **Chrome** 155 or newer, where [it is on by default](https://developer.chrome.com/blog/digital-credentials-api-issuance).
  Before that, the website needs the origin trial, or Chrome the feature `WebIdentityDigitalCredentialsCreation`.
- **A wallet you are signed in to**. When you sign out, Android no longer offers it. The same goes for a wallet that you
  revoked: the app tells Android once it knows. Its credentials can still be presented.

When the issuer wants you to sign in, its page opens in a tab over the website. The issuer then sends the browser to
`/callback` of the wallet, which Android opens in the app, and the app hands it to the screen that waits. This only works
when Android accepts the app for the links of the wallet, see [Build your own](#build-your-own). If you close the tab, the
wallet offers to open it again.

The code is in `apps/mobile/modules/receive-credentials`. Before Android shows the wallet, it runs `matcher.c` as WebAssembly,
without access to anything else, to find out whether the wallet can handle the request. After a change to it, build it with
`matcher/build.sh` and commit the result.

## Install it

Open <https://nefolio.eudi-wallet.dev/get> on the phone, download the app and open the file. Android asks whether you allow
installing apps from there. The app doesn't update by itself: install the latest build over it. Its settings show which build
it is.

The overview and the settings say when a newer build is available. For this, the app asks the API of GitHub for the latest
release when it starts, and then at most once per hour. So GitHub sees the IP address of the phone. When that fails, the app
says nothing. An app without a build number, or that was built for another server, doesn't check. The app and the extension share a build
number, so a newer build can also be one where only the extension changed.

## Use it with your own server

Whoever runs a server can read the credentials on it. To use your own, see [Run it with Docker](docker.md), choose **Use another
server** on the start page of the app, and enter its address. To change it later on, sign out first.

- The server needs HTTPS, and a version that accepts the published app. It does so by default. Google also has to be able to
  load `https://<your wallet>/.well-known/assetlinks.json`, or Android refuses the passkey, so a server in a private network
  doesn't work.
- This means that you trust the app that is signed with the key of this repository. To allow only a build of your own, set
  `ANDROID_CERT_SHA256` to its fingerprint, and to allow none, set it to `none`.
- After you signed in at an issuer, the browser shows a page of your server first. Choose **Continue in the app** there. Android
  only opens the app by itself for the server that it was built for.
- The app then doesn't report errors, see [Monitoring](monitoring.md).

## Release it

A merge to `main` doesn't release the app. To do that, run the workflow **Android app** on `main`:

```bash
gh workflow run android.yml --ref main
```

It publishes the app and the browser extension as a [release](https://github.com/cre8/nefolio/releases), with the pull requests
since the last one in its notes. Everyone who has one of them installed is then told about the new build, so release when there
is something new for them, and update the server first if the app needs it. Keep the tags `build-<number>`, as installed apps
and extensions read the number from them.

For a pull request that changes `apps/mobile` or the lockfile, the workflow only builds the app, to show that it still can.

## Build your own

You only need this to change the app, or to not depend on the published one. That one also works
[with your own server](#use-it-with-your-own-server).

Android only gives an app the passkeys of a website that lists the key the app is signed with. So you need a key of your
own, once:

1. Create it on your computer (`keytool` is part of Java), and choose a password when it asks. Keep the file: an update
   of the app has to be signed with the same key.

   ```bash
   keytool -genkeypair -keystore nefolio.keystore -alias wallet \
     -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=Nefolio"
   ```

2. Add two secrets to the repository on GitHub, under **Settings → Secrets and variables → Actions**:
   `ANDROID_KEYSTORE_BASE64`, with the output of `base64 < nefolio.keystore`, and `ANDROID_KEYSTORE_PASSWORD`.
3. Set `ANDROID_CERT_SHA256` for the server to the SHA-256 fingerprint of the key, which
   `keytool -list -v -keystore nefolio.keystore` prints, and restart it. The fingerprint is then in
   `https://<your wallet>/.well-known/assetlinks.json`.
4. Run the workflow **Android app** on `main`. It publishes the APK as a release of your repository. The page `/get` links to
   the releases of this one, which is set in `apps/web/src/get.tsx`.

Set `EXPO_PUBLIC_WALLET_URL` to your server for the build.

## Develop it

`pnpm --filter @wallet/mobile exec expo export --platform web` builds the screens for a browser, to look at them without a
phone. They only work on the origin of the server, `EXPO_PUBLIC_WALLET_URL`. `pnpm --filter @wallet/mobile android` builds the app and
runs it on a connected phone, which needs the Android SDK. There is no Expo Go, as the app has native modules.

### What was tried

In December 2026, with a release build in an emulator: Android 17, Play services 26.32, Chrome 149 with the feature for
receiving turned on, without a Google account or a screen lock. The server and the test parties ran on the same computer.

| Works                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- |
| Receiving an SD-JWT VC and an mdoc, from a link and from a website, also declined or closed                     |
| Signing in at the issuer, from a link and from a website, also cancelled there, closed and opened again         |
| An issuer that asks for a presentation in place of signing in, from a website                                   |
| Receiving the same offer again after declining it, and receiving after signing in to another wallet             |
| Presenting to a website: `openid4vp-v1-signed` and `-unsigned`, `org-iso-mdoc` with and without a signature     |
| Presenting from a link, the protocol log and sharing it, checking the status, the message for too many requests |

Not tried yet, so check it on a phone:

- **Passkeys**: a passkey in software replaced those of Android. Without a Google account, Android only offers to use another
  device. Play services then refused `localhost`, with "The incoming request cannot be validated", as it needs the
  `assetlinks.json` of a wallet with HTTPS.
- **Another server**: its passkeys, and **Continue in the app** after signing in at an issuer. Choosing one and going back
  works in the emulator.
- **The way back from the issuer**: for the same reason, Android didn't verify the link of `/callback`. The tests opened it in
  the app with `adb`.
- Chrome 155 without the feature turned on, other browsers, and a phone with several wallets.
