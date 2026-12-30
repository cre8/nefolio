import LogOut from 'lucide-react-native/icons/log-out'
import { auth, WALLET_URL } from './api.ts'
import { unregisterCredentials } from './dc-api.ts'
import { Button, Link, Panel, Row, Sheet, Text } from './ui.tsx'

export function Settings({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Settings" onClose={onClose}>
      <Panel>
        <Text weight="600">Server of this wallet</Text>
        <Text size="sm">{new URL(WALLET_URL).host}</Text>
        <Text size="sm" color="muted">
          Your credentials are kept there. The trust lists and the certificate of the wallet provider are in the
          settings of the web version.
        </Text>
        <Link url={WALLET_URL}>Open the web version</Link>
      </Panel>
      <Panel>
        <Text weight="600">For testing only</Text>
        <Text size="sm" color="muted">
          The server keeps the keys of this wallet without protection. Don't add real credentials.
        </Text>
      </Panel>
      <Row>
        <Button
          variant="secondary"
          icon={LogOut}
          onPress={async () => {
            await unregisterCredentials()
            await auth.signOut()
          }}
        >
          Sign out
        </Button>
      </Row>
    </Sheet>
  )
}
