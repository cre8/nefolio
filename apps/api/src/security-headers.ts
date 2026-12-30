/**
 * For every page of the wallet. It is where users agree to share their data, so no other website may show it in a frame
 * or run code in it. On Cloudflare the web app is not served by the API, so `apps/web/vite.config.ts` uses them as well.
 */
export const securityHeaders = (sentryDsn?: string): Record<string, string> => ({
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    // The QR scanner puts its worker in a blob
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    // Portraits in credentials are data URLs. The images of issuers come through the API
    "img-src 'self' data:",
    "font-src 'self' data:",
    // The web app reports errors to Sentry, if that is set up
    ["connect-src 'self'", ...(sentryDsn ? [new URL(sentryDsn).origin] : [])].join(' '),
    "manifest-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // The address of `/callback` has the code of the issuer in it
  'Referrer-Policy': 'same-origin',
})
