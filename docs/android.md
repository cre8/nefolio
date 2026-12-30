# Android app

`apps/mobile` is an Expo app for the same wallet: the same server, passkey and credentials as in the browser. It adds what
a website can't do on a phone:

- **Links**: it opens when you tap `openid4vp://`, `openid-credential-offer://`, `haip://`, `haip-vp://`, `haip-vci://` and
  `eudi-openid4vp://`
- **Digital Credentials API**: Android offers the credentials of the wallet when a website asks for one with
  `openid4vp-v1-signed` or `openid4vp-v1-unsigned`. For this, the names, claims and values of your credentials are also stored
  on the phone, until you sign out. Portraits and other long values are left out

## Install it

Android only gives an app the passkeys of a website that lists the key the app is signed with. So you need a key of your
own, once:

1. Create it on your computer (`keytool` is part of Java), and choose a password when it asks. Keep the file: an update
   of the app has to be signed with the same key.

   ```bash
   keytool -genkeypair -keystore eudi-test-wallet.keystore -alias wallet \
     -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=EUDI Test Wallet"
   ```

2. Add two secrets to the repository on GitHub, under **Settings → Secrets and variables → Actions**:
   `ANDROID_KEYSTORE_BASE64`, with the output of `base64 < eudi-test-wallet.keystore`, and `ANDROID_KEYSTORE_PASSWORD`.
3. Run the workflow **CI** on `main`. It deploys the server with the fingerprint of the key, which is then in
   `https://<your wallet>/.well-known/assetlinks.json`.
4. Run the workflow **Android app** on `main`. Download `eudi-test-wallet` from its page, unzip it, and open the APK on the
   phone. Android asks whether you allow installing apps from there.

The app uses `https://wallet.eudi-wallet.dev`. For another server, set `EXPO_PUBLIC_WALLET_URL` for the build. A server
that isn't deployed by the workflow needs the fingerprint as `ANDROID_CERT_SHA256`.

## Develop it

`pnpm --filter @wallet/mobile exec expo export --platform web` builds the screens for a browser, to look at them without a
phone. They only work on the origin of the server, `EXPO_PUBLIC_WALLET_URL`. `pnpm --filter @wallet/mobile android` builds the app and
runs it on a connected phone, which needs the Android SDK. There is no Expo Go, as the app has native modules.
