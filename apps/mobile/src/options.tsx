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

const styles = StyleSheet.create({
  option: { minHeight: 48, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 12, padding: 12 },
})
