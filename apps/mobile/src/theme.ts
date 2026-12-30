import { Platform, useColorScheme } from 'react-native'

/** The same colors as in `apps/web/src/index.css`. */
const LIGHT = {
  ground: '#eceef3',
  surface: '#ffffff',
  ink: '#12141c',
  muted: '#565c6e',
  line: '#dadde6',
  action: '#12141c',
  onAction: '#ffffff',
  warn: '#fff0cf',
  onWarn: '#6a4300',
  good: '#dcf5e4',
  onGood: '#0f5a2d',
  bad: '#ffe4e0',
  onBad: '#8f1d10',
}
const DARK: typeof LIGHT = {
  ground: '#0e1016',
  surface: '#191c25',
  ink: '#f2f3f7',
  muted: '#a3a9ba',
  line: '#2e3240',
  action: '#f2f3f7',
  onAction: '#12141c',
  warn: '#3a2c0c',
  onWarn: '#ffd98a',
  good: '#10331f',
  onGood: '#93e3b0',
  bad: '#421712',
  onBad: '#ffb4a8',
}
export type Color = keyof typeof LIGHT

export const useColors = () => (useColorScheme() === 'dark' ? DARK : LIGHT)
export const FONT = Platform.OS === 'web' ? 'system-ui' : 'InstrumentSans'
