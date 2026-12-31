import {
  type ClaimLabel,
  type CredentialFormatId,
  claimLabel,
  claimText,
  groupClaims,
  isImage,
  issuerLabel,
  type PartyView,
  type Problem,
  partyName,
  problemText,
  type RegistrationView,
  unboundText,
} from '@wallet/client'
import { Image } from 'expo-image'
import type { LucideIcon } from 'lucide-react-native'
import CircleAlert from 'lucide-react-native/icons/circle-alert'
import ShieldAlert from 'lucide-react-native/icons/shield-alert'
import ShieldCheck from 'lucide-react-native/icons/shield-check'
import X from 'lucide-react-native/icons/x'
import { createContext, type ReactNode, useContext, useEffect } from 'react'
import {
  BackHandler,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Text as NativeText,
  Pressable,
  ScrollView,
  type StyleProp,
  StyleSheet,
  TextInput,
  type TextInputProps,
  type TextProps,
  type TextStyle,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { type Color, FONT, useColors } from './theme.ts'

const SIZES = { xs: 12, sm: 14, base: 16, lg: 18, xl: 20, '2xl': 24, '4xl': 36 }

export function Text(
  props: TextProps & {
    size?: keyof typeof SIZES
    weight?: '400' | '500' | '600'
    color?: Color
    center?: boolean
    style?: StyleProp<TextStyle>
  }
) {
  const { size = 'base', weight = '400', color = 'ink', center = false, style, ...rest } = props
  const colors = useColors()
  return (
    <NativeText
      {...rest}
      style={[
        { fontFamily: FONT, fontWeight: weight, fontSize: SIZES[size], lineHeight: SIZES[size] * 1.4 },
        { color: colors[color], textAlign: center ? 'center' : undefined },
        style,
      ]}
    />
  )
}

const VARIANTS = {
  primary: ['action', 'onAction'],
  secondary: ['surface', 'ink'],
  danger: ['bad', 'onBad'],
} as const satisfies Record<string, [Color, Color]>

export function Button(props: {
  children: string
  onPress: () => void
  variant?: keyof typeof VARIANTS
  icon?: LucideIcon
  disabled?: boolean
}) {
  const { children, onPress, variant = 'primary', icon: Icon, disabled = false } = props
  const colors = useColors()
  const [background, color] = VARIANTS[variant]
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: colors[background], opacity: disabled ? 0.5 : pressed ? 0.8 : 1 },
        variant === 'secondary' && { borderWidth: 1, borderColor: colors.line },
      ]}
    >
      {Icon && <Icon size={20} color={colors[color]} />}
      <Text weight="600" color={color} style={styles.shrink}>
        {children}
      </Text>
    </Pressable>
  )
}

export function IconButton(props: { label: string; icon: LucideIcon; onPress: () => void; disabled?: boolean }) {
  const { label, icon: Icon, onPress, disabled = false } = props
  const colors = useColors()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.iconButton,
        { backgroundColor: colors.surface, borderColor: colors.line, opacity: disabled ? 0.5 : pressed ? 0.7 : 1 },
      ]}
    >
      <Icon size={20} color={colors.ink} />
    </Pressable>
  )
}

export function Field({ label, style, ...props }: TextInputProps & { label: string }) {
  const colors = useColors()
  return (
    <View style={{ gap: 8 }}>
      <Text size="sm" weight="500">
        {label}
      </Text>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={colors.muted}
        {...props}
        style={[
          styles.input,
          { backgroundColor: colors.surface, borderColor: colors.line, color: colors.ink, fontFamily: FONT },
          style,
        ]}
      />
    </View>
  )
}

/** The screen for the Digital Credentials API is a sheet itself, over the browser. */
export const SheetContext = createContext<'modal' | 'inline'>('modal')

/** A sheet over the wallet. */
export function Sheet(props: {
  title: string
  onClose: () => void
  /** While something is sent the sheet has to stay. */
  busy?: boolean
  footer?: ReactNode
  children: ReactNode
}) {
  const { title, onClose, busy = false, footer, children } = props
  const colors = useColors()
  const insets = useSafeAreaInsets()
  const { height } = useWindowDimensions()
  const kind = useContext(SheetContext)
  const close = () => {
    if (!busy) onClose()
  }
  // A modal does this itself. Without it, going back would close the screen while something is sent
  useEffect(() => {
    if (kind !== 'inline') return
    const { remove } = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!busy) onClose()
      return true
    })
    return remove
  }, [kind, busy, onClose])

  const sheet = (
    <KeyboardAvoidingView behavior="padding" style={styles.backdrop}>
      <Pressable accessibilityLabel="Close" style={StyleSheet.absoluteFill} onPress={close} />
      <View style={[styles.sheet, { backgroundColor: colors.ground, marginTop: insets.top + 24 }]}>
        <View style={styles.sheetHeader}>
          <Text size="xl" weight="600" accessibilityRole="header" style={styles.shrink}>
            {title}
          </Text>
          <IconButton label="Close" icon={X} onPress={close} disabled={busy} />
        </View>
        <ScrollView
          style={styles.shrink}
          contentContainerStyle={[styles.sheetContent, !footer && { paddingBottom: insets.bottom + 20 }]}
          keyboardShouldPersistTaps="handled"
        >
          {children}
        </ScrollView>
        {footer && (
          // Scrolls when it is too high, such as with an error on a small screen
          <ScrollView
            style={[styles.sheetFooter, { borderColor: colors.line, maxHeight: height * 0.6 }]}
            contentContainerStyle={[styles.sheetFooterContent, { paddingBottom: insets.bottom + 16 }]}
            keyboardShouldPersistTaps="handled"
          >
            {footer}
          </ScrollView>
        )}
      </View>
    </KeyboardAvoidingView>
  )
  if (kind === 'inline') return sheet
  return (
    <Modal transparent animationType="slide" statusBarTranslucent navigationBarTranslucent onRequestClose={close}>
      {sheet}
    </Modal>
  )
}

export const Row = ({ children }: { children: ReactNode }) => <View style={styles.row}>{children}</View>

export function Panel({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const colors = useColors()
  return <View style={[styles.panel, { backgroundColor: colors.surface }, style]}>{children}</View>
}

export function Notice(props: {
  color: 'good' | 'warn' | 'bad'
  icon?: LucideIcon
  flat?: boolean
  children: ReactNode
}) {
  const { color, icon: Icon = CircleAlert, flat = false, children } = props
  const colors = useColors()
  const ink = ({ good: 'onGood', warn: 'onWarn', bad: 'onBad' } as const)[color]
  return (
    <View
      accessibilityRole={color === 'bad' ? 'alert' : undefined}
      style={[styles.notice, { backgroundColor: colors[color], borderRadius: flat ? 0 : 16 }]}
    >
      <Icon size={20} color={colors[ink]} />
      <View style={styles.fill}>
        <Text size="sm" color={ink}>
          {children}
        </Text>
      </View>
    </View>
  )
}

export const ErrorMessage = ({ error }: { error: Error | null }) =>
  error && <Notice color="bad">{error.message}</Notice>

export const ProblemMessage = ({ problem }: { problem?: Problem }) =>
  problem && <Notice color="warn">{problemText(problem)}</Notice>

/** For a credential that anyone with a copy could use. */
export const UnboundMessage = ({ unbound, sharing }: { unbound?: boolean; sharing?: boolean }) =>
  unbound && <Notice color="warn">{unboundText({ sharing })}</Notice>

const Strong = ({ children, color }: { children: string; color: Color }) => (
  <Text size="sm" weight="600" color={color}>
    {children}
  </Text>
)

export function Link({ url, children }: { url: string; children: string }) {
  return (
    <Text
      weight="600"
      size="sm"
      accessibilityRole="link"
      onPress={() => Linking.openURL(url)}
      style={{ textDecorationLine: 'underline', paddingVertical: 8 }}
    >
      {children}
    </Text>
  )
}

export function Party(props: { label: string; party: Omit<PartyView, 'signed'>; website?: string }) {
  const { label, party, website } = props
  const { trusted, reason } = party.trust
  const color = trusted ? 'onGood' : 'onWarn'

  return (
    <Panel style={styles.party}>
      <View style={{ padding: 16 }}>
        <Text size="sm" color="muted">
          {label}
        </Text>
        <Text size="lg" weight="600">
          {partyName(party)}
        </Text>
        {website && <Text size="sm">On the website {website.replace(/^https?:\/\//, '')}</Text>}
      </View>
      <Notice flat color={trusted ? 'good' : 'warn'} icon={trusted ? ShieldCheck : ShieldAlert}>
        <Strong color={color}>{trusted ? 'Trusted. ' : 'Not verified. '}</Strong>
        {reason}
      </Notice>
      {party.registration && <Registration registration={party.registration} />}
    </Panel>
  )
}

function Registration({ registration }: { registration: RegistrationView }) {
  const { valid, reason, purpose, privacyPolicy, issues } = registration
  if (!valid) {
    return (
      <Notice flat color="warn" icon={ShieldAlert}>
        <Strong color="onWarn">Registration not valid. </Strong>
        {reason}
      </Notice>
    )
  }
  return (
    <>
      <View style={{ padding: 16 }}>
        <Text size="sm" color="muted">
          Registered purpose
        </Text>
        <Text size="sm" weight="500">
          {purpose ?? 'None given'}
        </Text>
        {/* From the certificate, so it could be any kind of link */}
        {privacyPolicy && /^https?:/.test(privacyPolicy) && <Link url={privacyPolicy}>Privacy policy</Link>}
      </View>
      {issues.length > 0 && (
        <Notice flat color="bad">
          <Strong color="onBad">This goes beyond what it registered</Strong>
          {issues.map((issue) => `\n${issue}`).join('')}
        </Notice>
      )}
    </>
  )
}

interface ClaimContext {
  labels?: ClaimLabel[]
  path: (string | number)[]
}

function ClaimValue({ name, value, ...context }: ClaimContext & { name: string; value: unknown }): ReactNode {
  if (isImage(value)) {
    return (
      <Image
        source={{ uri: value }}
        accessibilityLabel={claimLabel(name)}
        contentFit="contain"
        style={styles.portrait}
      />
    )
  }
  if (Array.isArray(value) && value.some((entry) => typeof entry === 'object')) {
    return value.map((entry, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: claims don't change
      <ClaimValue key={index} {...context} path={[...context.path, index]} name={name} value={entry} />
    ))
  }
  if (!Array.isArray(value) && typeof value === 'object' && value !== null) {
    return <ClaimList {...context} claims={value as Record<string, unknown>} nested />
  }
  return <Text weight="500">{Array.isArray(value) ? value.map(claimText).join(', ') : claimText(value)}</Text>
}

function ClaimList(props: ClaimContext & { claims: Record<string, unknown>; nested?: boolean }) {
  const { claims, labels, path, nested = false } = props
  const colors = useColors()
  return (
    <View style={nested ? [styles.nested, { borderColor: colors.line }] : { gap: 12 }}>
      {Object.entries(claims).map(([name, value]) => (
        <View key={name}>
          <Text size="sm" color="muted">
            {issuerLabel(labels, [...path, name]) ?? claimLabel(name)}
          </Text>
          <ClaimValue labels={labels} path={[...path, name]} name={name} value={value} />
        </View>
      ))}
    </View>
  )
}

export function Claims(props: { format: CredentialFormatId; claims: Record<string, unknown>; labels?: ClaimLabel[] }) {
  const { format, claims, labels } = props
  const groups: [string[], unknown][] =
    format === 'mso_mdoc' ? Object.entries(claims).map(([namespace, group]) => [[namespace], group]) : [[[], claims]]
  const filled = groups.filter(([, group]) => Object.keys(group as object).length > 0)
  if (filled.length === 0) return <Text color="muted">No personal data</Text>
  return filled.map(([path, group]) => (
    <ClaimList key={path.join()} labels={labels} path={path} claims={group as Record<string, unknown>} />
  ))
}

/** Which claims there are, when their values are not known. */
export function ClaimNames({ format, claims }: { format: CredentialFormatId; claims: ClaimLabel[] }) {
  const groups = groupClaims(format, claims)
  if (groups.length === 0) return <Text color="muted">Not described by the issuer</Text>
  return groups.map(({ name, parts }) => (
    <View key={name}>
      <Text weight="500">{name}</Text>
      {parts.length > 0 && (
        <Text size="sm" color="muted">
          {parts.join(', ')}
        </Text>
      )}
    </View>
  ))
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  row: { flexDirection: 'row', gap: 12 },
  button: {
    ...{ flex: 1, minHeight: 50, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
    ...{ borderRadius: 25, paddingHorizontal: 16, paddingVertical: 10 },
  },
  iconButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 22,
    borderWidth: 1,
  },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 16, paddingVertical: 12, fontSize: 16 },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000080' },
  sheet: { flexShrink: 1, borderTopLeftRadius: 24, borderTopRightRadius: 24, overflow: 'hidden' },
  sheetHeader: {
    ...{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
    ...{ paddingHorizontal: 20, paddingTop: 20, paddingBottom: 12 },
  },
  sheetContent: { gap: 16, paddingHorizontal: 20, paddingTop: 4, paddingBottom: 20 },
  sheetFooter: { flexGrow: 0, flexShrink: 0, borderTopWidth: 1 },
  sheetFooterContent: { gap: 12, paddingHorizontal: 20, paddingTop: 16 },
  panel: { borderRadius: 16, padding: 16, gap: 8 },
  party: { padding: 0, gap: 0, overflow: 'hidden' },
  notice: { flexDirection: 'row', gap: 12, padding: 16 },
  nested: { gap: 8, marginTop: 4, paddingLeft: 12, borderLeftWidth: 2 },
  portrait: { width: 110, height: 140, borderRadius: 8, marginTop: 4 },
})
