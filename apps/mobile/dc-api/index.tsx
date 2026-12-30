import '../src/monitoring.ts'
import { registerDcApiScreen } from '@animo-id/expo-digital-credentials-api/request-handler'
import { DcApiScreen } from '../src/dc-api-screen.tsx'

// Android starts this instead of the app when a website asks for a credential over the Digital Credentials API, in a
// process of its own
export default registerDcApiScreen(DcApiScreen)
