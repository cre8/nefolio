import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'EUDI Test Wallet',
        short_name: 'Test Wallet',
        description: 'A wallet to test EUDI issuers and verifiers with',
        display: 'standalone',
        theme_color: '#1d4ed8',
        background_color: '#f8fafc',
        icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
      },
      // Only the app itself is cached. Credentials stay on the server
      workbox: { navigateFallbackDenylist: [/^\/api\//] },
    }),
  ],
  server: { port: 5173, strictPort: true, proxy: { '/api': 'http://localhost:3000' } },
})
