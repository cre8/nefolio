import {
  describeMistake,
  MISTAKES_HINT,
  MISTAKES_TITLE,
  type Mistake,
  type MistakeResult,
  mistakeDetail,
  mistakeName,
  NO_MISTAKE,
} from '@wallet/client'
import ChevronDown from 'lucide-react-native/icons/chevron-down'
import ChevronUp from 'lucide-react-native/icons/chevron-up'
import CircleAlert from 'lucide-react-native/icons/circle-alert'
import CircleCheck from 'lucide-react-native/icons/circle-check'
import FlaskConical from 'lucide-react-native/icons/flask-conical'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { Options } from './options.tsx'
import { useColors } from './theme.ts'
import { Notice, Panel, Text } from './ui.tsx'

/** Lets the user pick what the wallet does wrong in this request. Closed, as few need it. */
export function MistakePicker(props: {
  possible: Mistake[]
  mistake?: Mistake
  disabled: boolean
  onPick: (mistake?: Mistake) => void
}) {
  const { possible, mistake, disabled, onPick } = props
  const colors = useColors()
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronUp : ChevronDown
  if (possible.length === 0) return null
  return (
    <Panel>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.header}
      >
        <FlaskConical size={20} color={colors.ink} />
        <Text weight="600" style={{ flex: 1 }}>
          {MISTAKES_TITLE}
        </Text>
        <Chevron size={20} color={colors.muted} />
      </Pressable>
      {open && (
        <View style={styles.content}>
          <Text size="sm" color="muted">
            {MISTAKES_HINT}
          </Text>
          <Options<Mistake | undefined>
            label="What to do wrong"
            values={[mistake]}
            onChange={(value) => !disabled && onPick(value)}
            options={[undefined, ...possible].map((value) => ({
              value,
              label: value ? mistakeName(value) : NO_MISTAKE,
            }))}
          />
        </View>
      )}
    </Panel>
  )
}

/** Next to the button that does it, also when the section to pick it is closed. */
export const MistakeWarning = ({ mistake }: { mistake?: Mistake }) =>
  mistake && (
    <View accessibilityLiveRegion="polite">
      <Notice color="warn" icon={FlaskConical}>
        {`With a mistake: ${mistakeName(mistake)}. ${mistakeDetail(mistake) ?? ''}`}
      </Notice>
    </View>
  )

const COLORS = { finding: 'bad', expected: 'good', unknown: 'warn' } as const

/** What the other side did with a mistake. */
export function MistakeOutcome({ mistake, party }: { mistake?: MistakeResult; party?: string }) {
  if (!mistake) return null
  const { kind, title, detail } = describeMistake(mistake, party)
  return (
    <Notice color={COLORS[kind]} icon={kind === 'expected' ? CircleCheck : CircleAlert}>
      {`${title}. ${detail}`}
    </Notice>
  )
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44 },
  content: { gap: 12 },
})
