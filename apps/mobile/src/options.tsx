import Check from 'lucide-react-native/icons/check'
import { Pressable, StyleSheet, View } from 'react-native'
import { useColors } from './theme.ts'
import { Text } from './ui.tsx'

export function Options<T>(props: {
  label: string
  options: { value: T; label: string }[]
  /** What is chosen. With `multiple` that can be several. */
  values: T[]
  multiple?: boolean
  onChange: (value: T) => void
}) {
  const { label, options, values, multiple = false, onChange } = props
  const colors = useColors()
  return (
    <View accessibilityRole={multiple ? undefined : 'radiogroup'} accessibilityLabel={label} style={{ gap: 8 }}>
      <Text weight="600">{label}</Text>
      {options.map((option) => {
        const checked = values.includes(option.value)
        // One has to stay chosen
        const disabled = multiple && checked && values.length === 1
        return (
          <Pressable
            key={String(option.value)}
            accessibilityRole={multiple ? 'checkbox' : 'radio'}
            accessibilityState={{ checked, disabled }}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            style={[styles.option, { borderColor: checked ? colors.ink : colors.line }]}
          >
            <Text weight={checked ? '600' : '400'} style={{ flex: 1 }}>
              {option.label}
            </Text>
            {checked && <Check size={20} color={colors.ink} />}
          </Pressable>
        )
      })}
    </View>
  )
}

export function Checkbox(props: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  const { label, checked, onChange } = props
  const colors = useColors()
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      onPress={() => onChange(!checked)}
      style={styles.checkbox}
    >
      <View style={[styles.box, { borderColor: colors.ink }]}>{checked && <Check size={18} color={colors.ink} />}</View>
      <Text style={{ flex: 1 }}>{label}</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  checkbox: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12 },
  box: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderRadius: 6 },
  option: { minHeight: 48, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 12, padding: 12 },
})
