import type { ExpoConfig } from 'expo/config'

const walletUrl = process.env.EXPO_PUBLIC_WALLET_URL ?? 'https://wallet.eudi-wallet.dev'
const { host } = new URL(walletUrl)
const font = (name: string, weight: number) => ({
  path: `node_modules/@expo-google-fonts/instrument-sans/${name}/InstrumentSans_${name}.ttf`,
  weight,
})

const config: ExpoConfig = {
  name: 'EUDI Test Wallet',
  slug: 'eudi-test-wallet',
  version: '0.1.0',
  // The web version is only there to look at the screens without a phone. `apps/web` is the real one
  platforms: ['android', 'web'],
  // The first is only for the app itself. The others are what the buttons of issuers and verifiers open
  scheme: ['eudi-test-wallet', 'openid4vp', 'openid-credential-offer', 'haip', 'haip-vp', 'haip-vci', 'eudi-openid4vp'],
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  android: {
    // Also in `apps/api/src/android.ts`
    package: 'dev.eudiwallet.testwallet',
    adaptiveIcon: {
      foregroundImage: './assets/icon-foreground.png',
      monochromeImage: './assets/icon-monochrome.png',
      backgroundColor: '#1f0d68',
    },
    // Credentials and the session don't belong in a backup
    allowBackup: false,
    // From the template of React Native, and not used here
    blockedPermissions: [
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.SYSTEM_ALERT_WINDOW',
    ],
    // Where an issuer returns the user to after they signed in there
    intentFilters: [
      {
        action: 'VIEW',
        autoVerify: true,
        category: ['BROWSABLE', 'DEFAULT'],
        data: [{ scheme: 'https', host, path: '/callback' }],
      },
    ],
  },
  plugins: [
    'expo-secure-store',
    'expo-web-browser',
    'expo-image',
    'expo-system-ui',
    'expo-status-bar',
    ['expo-camera', { cameraPermission: 'To scan the QR code of an issuer or verifier', recordAudioAndroid: false }],
    [
      'expo-font',
      {
        android: {
          fonts: [
            {
              fontFamily: 'InstrumentSans',
              fontDefinitions: [font('400Regular', 400), font('500Medium', 500), font('600SemiBold', 600)],
            },
          ],
        },
      },
    ],
    ['@animo-id/expo-digital-credentials-api', { entry: 'dc-api/index' }],
  ],
}

export default config
