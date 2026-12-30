# Android app

`apps/mobile` is an Expo app for the same wallet: the same server, passkey and credentials as in the browser. It adds what
a website can't do on a phone:

- **Links**: it opens when you tap `openid4vp://`, `openid-credential-offer://`, `haip://`, `haip-vp://`, `haip-vci://` and
  `eudi-openid4vp://`
- **Digital Credentials API**: Android offers the credentials of the wallet when a website asks for one with
  `openid4vp-v1-signed`, `openid4vp-v1-unsigned` or [`org-iso-mdoc`](protocols.md#websites-that-ask-for-an-mdoc). Android
  matches the request with your credentials itself. For this, the names, claims and values of your credentials are also
  stored on the phone, until you sign out. Portraits and other long values are left out. `org-iso-mdoc` was not tested on a
  phone yet

## Install it

Open <https://nefolio.eudi-wallet.dev/get> on the phone, download the app and open the file. Android asks whether you allow
installing apps from there. The app doesn't update by itself: install the latest build over it. Its settings show which build
it is.

The overview and the settings say when a newer build is available. For this, the app asks the API of GitHub for the latest
release when it starts, and then at most once per hour. So GitHub sees the IP address of the phone. When that fails, the app
says nothing. An app without a build number or for another server doesn't check. The app and the extension share a build
number, so a newer build can also be one where only the extension changed.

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

You need this for a wallet on your own server, as the published app only uses `https://nefolio.eudi-wallet.dev`.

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
