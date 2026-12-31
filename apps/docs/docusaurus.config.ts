import type { Options, ThemeConfig } from '@docusaurus/preset-classic'
import type { Config } from '@docusaurus/types'

const REPOSITORY = 'https://github.com/cre8/nefolio'
const WALLET = 'https://nefolio.eudi-wallet.dev'

/** Renders `docs/` of the repository, which stays readable on GitHub. So the pages are plain Markdown, without MDX. */
export default {
  title: 'Nefolio',
  tagline: 'A cloud wallet to test EUDI issuers and verifiers with',
  favicon: 'logo.svg',
  url: 'https://docs.nefolio.eudi-wallet.dev',
  baseUrl: '/',
  trailingSlash: false,

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',
  onDuplicateRoutes: 'throw',
  markdown: { format: 'detect', hooks: { onBrokenMarkdownLinks: 'throw', onBrokenMarkdownImages: 'throw' } },

  presets: [
    [
      'classic',
      {
        docs: {
          path: '../../docs',
          routeBasePath: '/',
          sidebarPath: './sidebars.ts',
          editUrl: ({ docPath }) => `${REPOSITORY}/edit/main/docs/${docPath}`,
        },
        blog: false,
        theme: { customCss: './src/custom.css' },
      } satisfies Options,
    ],
  ],
  // The index is a file of the site, so nobody else learns what is searched for
  themes: [
    [
      '@easyops-cn/docusaurus-search-local',
      { docsDir: '../../docs', docsRouteBasePath: '/', indexBlog: false, hashed: true },
    ],
  ],

  themeConfig: {
    colorMode: { respectPrefersColorScheme: true },
    docs: { sidebar: { hideable: true } },
    navbar: {
      title: 'Nefolio',
      logo: { alt: '', src: 'logo.svg' },
      items: [
        { href: WALLET, label: 'Open the wallet', position: 'right' },
        { href: `${WALLET}/get`, label: 'Get the app', position: 'right' },
        { href: REPOSITORY, label: 'GitHub', position: 'right' },
      ],
    },
    footer: { copyright: 'For testing only. Don’t put real credentials in it. Apache-2.0' },
    prism: { additionalLanguages: ['bash', 'json'] },
  } satisfies ThemeConfig,
} satisfies Config
