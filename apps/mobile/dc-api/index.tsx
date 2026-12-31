import '../src/monitoring.ts'
import { registerDcApiScreen } from '@animo-id/expo-digital-credentials-api/request-handler'
import { AppRegistry } from 'react-native'
import { DcApiScreen } from '../src/dc-api-screen.tsx'
import { ReceiveScreen } from '../src/receive-screen.tsx'

// Android starts one of these instead of the app when a website uses the Digital Credentials API, each in a process of its
// own. This one is for a website that offers a credential, see `modules/receive-credentials`
AppRegistry.registerComponent('ReceiveCredential', () => ReceiveScreen)

// And this one for a website that asks for one
export default registerDcApiScreen(DcApiScreen)
