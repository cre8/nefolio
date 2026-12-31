import Constants from 'expo-constants'
import LogOut from 'lucide-react-native/icons/log-out'
import { View } from 'react-native'
import { auth } from './api.ts'
import { unregisterWallet } from './dc-api.ts'
import { DeleteWallet } from './delete-wallet.tsx'
import { OwnSettings } from './own-settings.tsx'
import { RevokeWallet } from './revoke-wallet.tsx'
import { WALLET_URL } from './server.ts'
import { Button, Link, Panel, Row, Text } from './ui.tsx'
import { useNewerBuild } from './update.tsx'

const { version, android, extra } = Constants.expoConfig ?? {}

export function Settings() {
  const newerBuild = useNewerBuild()
  return (
    <View style={{ gap: 16 }}>
      <Panel>
        <Text weight="600">Server of this wallet</Text>
        <Text size="sm">{new URL(WALLET_URL).host}</Text>
        <Text size="sm" color="muted">
          Your credentials are kept there. Who is on the trust lists and the certificate of the wallet provider are in
          the settings of the web version. To use another server, sign out first.
        </Text>
        <Link url={WALLET_URL}>Open the web version</Link>
      </Panel>
      <OwnSettings />
      <Panel>
        <Text weight="600">This app</Text>
        <Text size="sm">
          Version {version}, {android?.versionCode ? `build ${android.versionCode}` : 'not a published build'}
          {extra?.commit && ` (${extra.commit})`}
        </Text>
        {newerBuild && <Text weight="600">Build {newerBuild} is available</Text>}
        <Text size="sm" color="muted">
          It doesn't update by itself. The download page has the latest build, and the browser extension.
        </Text>
        <Link url={`${WALLET_URL}/get`}>Open the download page</Link>
      </Panel>
      <Panel>
        <Text weight="600">For testing only</Text>
        <Text size="sm" color="muted">
          The server keeps the keys of this wallet in software, and can use them without you. Don't add real
          credentials.
        </Text>
      </Panel>
      <Row>
        <Button
          variant="secondary"
          icon={LogOut}
          onPress={async () => {
            await unregisterWallet()
            await auth.signOut()
          }}
        >
          Sign out
        </Button>
      </Row>
      <RevokeWallet />
      <DeleteWallet />
    </View>
  )
}
