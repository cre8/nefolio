import type { SidebarsConfig } from '@docusaurus/plugin-content-docs'

/** A page that is not in here has no link in the menu, so add new ones. */
export default {
  docs: [
    { type: 'doc', id: 'README', label: 'Start here' },
    {
      type: 'category',
      label: 'Use the wallet',
      collapsed: false,
      items: ['using', 'features', 'browser-extension', 'android'],
    },
    {
      type: 'category',
      label: 'Test with it',
      collapsed: false,
      items: ['test-issuer', 'test-verifier', 'troubleshooting', 'protocol-log', 'protocols', 'testing'],
    },
    {
      type: 'category',
      label: 'Run your own',
      collapsed: false,
      items: ['docker', 'deploy', 'settings', 'monitoring'],
    },
    { type: 'category', label: 'Develop it', collapsed: false, items: ['architecture'] },
  ],
} satisfies SidebarsConfig
