/** The application id of `apps/mobile`. */
const PACKAGE_NAME = 'dev.eudiwallet.nefolio'

/** Of the certificate that the published app is signed with, so that it can be used with any server. */
const PUBLISHED_FINGERPRINT =
  '42:BC:AE:C6:92:B6:E4:12:60:C8:82:FE:D1:C1:4B:5B:D0:5A:36:3B:7B:EA:BC:88:20:19:08:E7:1D:45:A7:84'

/** The Android app, by the certificate it is signed with. Android only lets this app use the passkeys of the wallet. */
export interface AndroidApp {
  /** What Android reports as the origin of a passkey that is used in the app. */
  origin: string
  /** For `/.well-known/assetlinks.json`, where Android looks up which apps belong to this host. */
  assetLinks: object[]
}

/**
 * `fingerprint` is the SHA-256 fingerprint of the certificate as hex, with or without colons. Without one it is the published
 * app, and with `none` there is no app.
 */
export function createAndroidApp(fingerprint: string | undefined): AndroidApp | undefined {
  if (fingerprint?.trim().toLowerCase() === 'none') return undefined
  const hex = (fingerprint?.trim() || PUBLISHED_FINGERPRINT).replaceAll(/[:\s]/g, '').toUpperCase()
  if (!/^[\dA-F]{64}$/.test(hex)) throw new Error('ANDROID_CERT_SHA256 is not a SHA-256 fingerprint')
  const bytes = hex.match(/../g) as string[]
  const base64 = btoa(String.fromCharCode(...bytes.map((byte) => Number.parseInt(byte, 16))))

  return {
    origin: `android:apk-key-hash:${base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`,
    assetLinks: [
      {
        // The first is for links, so that the app opens when an issuer returns the user, and the second for passkeys
        relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
        target: {
          namespace: 'android_app',
          package_name: PACKAGE_NAME,
          sha256_cert_fingerprints: [bytes.join(':')],
        },
      },
    ],
  }
}
