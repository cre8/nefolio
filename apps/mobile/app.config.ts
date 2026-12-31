import type { ExpoConfig } from 'expo/config'
import { withSentryStart } from './sentry-plugin.ts'

const walletUrl = process.env.EXPO_PUBLIC_WALLET_URL ?? 'https://nefolio.eudi-wallet.dev'
const { protocol, hostname, port } = new URL(walletUrl)
const font = (name: string, weight: number) => ({
  path: `node_modules/@expo-google-fonts/instrument-sans/${name}/InstrumentSans_${name}.ttf`,
  weight,
})

// The screen for the Digital Credentials API finds the native modules through these classes by name. Release builds rename
// and remove what seems unused, and the screen then crashes before it shows anything
const keepRules = `
-keep class com.facebook.react.PackageList { *; }
-keep class expo.modules.ExpoModulesPackage { *; }
-keep class expo.modules.ExpoModulesPackage$Companion { *; }
-keep class expo.modules.ExpoModulesPackageList { *; }
`

// Where errors are reported to. Without it nothing is sent, see docs/monitoring.md
const sentryDsn = process.env.SENTRY_DSN
const sentry: NonNullable<ExpoConfig['plugins']> = [
  [
    '@sentry/react-native/expo',
    {
      organization: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      // The build would fail without it
      disableAutoUpload: !process.env.SENTRY_AUTH_TOKEN,
      // Release builds shorten the names of native classes. This uploads the file to read them with
      experimental_android: {
        enableAndroidGradlePlugin: true,
        includeProguardMapping: true,
        autoUploadProguardMapping: Boolean(process.env.SENTRY_AUTH_TOKEN),
        uploadNativeSymbols: false,
        autoUploadNativeSymbols: false,
        includeNativeSources: false,
        includeSourceContext: false,
      },
      // For the native part. That of JavaScript is in `src/monitoring.ts`
      options: {
        dsn: sentryDsn,
        sendDefaultPii: false,
        enableSystemEventBreadcrumbs: false,
        enableUserInteractionBreadcrumbs: false,
        enableNetworkEventBreadcrumbs: false,
      },
    },
  ],
  withSentryStart as unknown as string,
]

const config: ExpoConfig = {
  name: 'Nefolio',
  slug: 'nefolio',
  version: '0.1.0',
  // The settings show it. Only the workflow sets it, see .github/workflows/android.yml
  extra: { commit: process.env.COMMIT?.slice(0, 7), sentryDsn },
  // The web version is only there to look at the screens without a phone. `apps/web` is the real one
  platforms: ['android', 'web'],
  // The first is only for the app itself. The others are what the buttons of issuers and verifiers open
  scheme: ['nefolio', 'openid4vp', 'openid-credential-offer', 'haip', 'haip-vp', 'haip-vci', 'eudi-openid4vp'],
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  android: {
    // Also in `apps/api/src/android.ts`
    package: 'dev.eudiwallet.nefolio',
    // Only the workflow sets it, see .github/workflows/android.yml
    versionCode: process.env.BUILD_NUMBER ? Number(process.env.BUILD_NUMBER) : undefined,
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
        data: [{ scheme: protocol.slice(0, -1), host: hostname, port: port || undefined, path: '/callback' }],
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
    ['expo-build-properties', { android: { extraProguardRules: keepRules } }],
    ['@animo-id/expo-digital-credentials-api', { entry: 'dc-api/index' }],
    ...(sentryDsn ? sentry : []),
  ],
}

export default config
