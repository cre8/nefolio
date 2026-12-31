import { CameraView, useCameraPermissions } from 'expo-camera'
import Link from 'lucide-react-native/icons/link'
import { useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { RequestError } from './protocol-log.tsx'
import { Button, ErrorMessage, Field, Row, Sheet, Text } from './ui.tsx'

export function PasteLink(props: {
  /** The wallet then only takes requests of verifiers. */
  revoked: boolean
  onInput: (input: string) => void
  onClose: () => void
  pending: boolean
  error: Error | null
}) {
  const { revoked, onInput, onClose, pending, error } = props
  const [input, setInput] = useState('')

  return (
    <Sheet title="Paste a link" onClose={onClose} busy={pending}>
      <Field
        label={revoked ? 'Link from a verifier' : 'Link from an issuer or verifier, or the address of an issuer'}
        value={input}
        onChangeText={setInput}
        placeholder={revoked ? 'openid4vp://… or https://…' : 'openid4vp://…, openid-credential-offer://… or https://…'}
        autoCapitalize="none"
        autoCorrect={false}
        multiline
        style={{ height: 130, textAlignVertical: 'top' }}
      />
      <RequestError error={error} />
      <Row>
        <Button disabled={pending || !input.trim()} onPress={() => onInput(input)}>
          {pending ? 'Opening…' : 'Open link'}
        </Button>
      </Row>
    </Sheet>
  )
}

export function Scanner(props: {
  /** The wallet then only takes requests of verifiers. */
  revoked: boolean
  onResult: (result: string) => void
  onPaste: () => void
  onClose: () => void
}) {
  const { revoked, onResult, onPaste, onClose } = props
  const [permission, request] = useCameraPermissions()
  const scanned = useRef(false)
  useEffect(() => {
    if (permission?.status === 'undetermined') request()
  }, [permission, request])

  return (
    <Sheet
      title="Scan QR code"
      onClose={onClose}
      footer={
        <Row>
          <Button variant="secondary" icon={Link} onPress={onPaste}>
            Paste a link
          </Button>
        </Row>
      }
    >
      {permission?.status === 'denied' ? (
        <ErrorMessage
          error={new Error('The camera is not available. Allow access to it, or paste the link instead.')}
        />
      ) : (
        <Text color="muted">Point the camera at the code of {revoked ? 'a' : 'an issuer or'} verifier.</Text>
      )}
      {permission?.granted && (
        <View style={styles.camera}>
          <CameraView
            style={StyleSheet.absoluteFill}
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => {
              // It reports the same code many times
              if (scanned.current) return
              scanned.current = true
              onResult(data)
            }}
          />
          <View style={styles.frame} />
        </View>
      )}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  camera: { aspectRatio: 1, borderRadius: 16, overflow: 'hidden', backgroundColor: '#000' },
  frame: { position: 'absolute', inset: '16%', borderRadius: 24, borderWidth: 4, borderColor: '#ffffffe6' },
})
