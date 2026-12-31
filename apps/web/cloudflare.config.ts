import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'nefolio',
    entrypoint: '../api/src/worker.ts',
    compatibilityDate: '2026-12-18',
    compatibilityFlags: [
      'nodejs_compat',
      // Without it a request to another Worker of the same account or zone fails, such as an issuer hosted there
      'global_fetch_strictly_public',
    ],
    // For a domain of your own, add `domains`. Passkeys only work on the host name they were made on
    workersDev: true,
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: ['/api/*', '/.well-known/*'] },
    observability: { enabled: true, traces: { enabled: true } },
    env: {
      // To deploy to another account, replace the id with that of your database, see docs/deploy.md
      DB: bindings.d1({ id: 'f7fe5efc-a954-4adc-b8cc-dcab45ce993f', name: 'nefolio' }),
      AUTH_SECRET: bindings.secret(),
      // Optional, and a deployment fails when a secret that is listed here isn't set. So it is only listed for `cf dev`. One
      // that is set for the Worker is kept and works without this, see docs/deploy.md
      ...(process.env.KEY_ENCRYPTION_SECRET ? { KEY_ENCRYPTION_SECRET: bindings.secret() } : {}),
      // URLs with spaces between them, or `none`. When empty, the test lists of the European Commission
      TRUST_LISTS: bindings.text(process.env.TRUST_LISTS ?? ''),
      // URLs with spaces between them, or `none`. When empty, credentials of the EUDI playground
      CATALOGS: bindings.text(process.env.CATALOGS ?? ''),
      // Refuse verifiers that are not on a trust list, instead of leaving it to the user
      REQUIRE_TRUSTED_VERIFIERS: bindings.text(process.env.REQUIRE_TRUSTED_VERIFIERS ?? 'false'),
      // For issuers that only accept registered clients. When empty, `nefolio`
      CLIENT_ID: bindings.text(process.env.CLIENT_ID ?? ''),
      // Whether people can create a wallet, or only use one that exists
      ALLOW_SIGN_UP: bindings.text(process.env.ALLOW_SIGN_UP ?? 'true'),
      // Whether users can use other settings than the four above for their own wallet
      ALLOW_OWN_SETTINGS: bindings.text(process.env.ALLOW_OWN_SETTINGS ?? 'true'),
      ALLOW_MISTAKES: bindings.text(process.env.ALLOW_MISTAKES ?? 'true'),
      // Of the certificate that the Android app is signed with. When empty, passkeys don't work in the app
      ANDROID_CERT_SHA256: bindings.text(process.env.ANDROID_CERT_SHA256 ?? ''),
      // Set it for a deployment, see docs/deploy.md
      COMMIT: bindings.text(process.env.COMMIT ?? ''),
      // Where errors are reported to. When empty, nowhere. See docs/monitoring.md
      SENTRY_DSN: bindings.text(process.env.SENTRY_DSN ?? ''),
      ALLOW_LOCAL_PARTIES: bindings.text(process.env.ALLOW_LOCAL_PARTIES ?? 'false'),
    },
  },
})
