import type { SidebarsConfig } from '@docusaurus/plugin-content-docs'

/** A page that is not in here has no link in the menu, so add new ones. */
export default {
  docs: [
    { type: 'doc', id: 'README', label: 'Start here' },
    {
      type: 'category',
      label: 'Use the wallet',
      collapsed: false,
      items: ['features', 'browser-extension', 'android', 'protocol-log'],
    },
    { type: 'category', label: 'Test with it', collapsed: false, items: ['testing', 'protocols'] },
    { type: 'category', label: 'Run your own', collapsed: false, items: ['docker', 'deploy', 'monitoring'] },
    { type: 'category', label: 'Develop it', collapsed: false, items: ['architecture'] },
  ],
} satisfies SidebarsConfig
