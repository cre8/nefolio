import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  describeSetting,
  hasOwnSettings,
  listProblems,
  RESET_SETTINGS,
  SETTINGS,
  SETTINGS_FORBIDDEN,
  SETTINGS_HINT,
  type SettingName,
  type SettingsChange,
  type SettingsView,
  settingChange,
  settingForm,
  unwrap,
  usesPreset,
} from '@wallet/client'
import ChevronRight from 'lucide-react-native/icons/chevron-right'
import FlaskConical from 'lucide-react-native/icons/flask-conical'
import RotateCcw from 'lucide-react-native/icons/rotate-ccw'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { useSettings } from './own-setup.tsx'
import { Options } from './request-sheet.tsx'
import { useColors } from './theme.ts'
import { Button, ErrorMessage, Field, Notice, Panel, Row, Sheet, Text } from './ui.tsx'

function useChangeSettings(onSuccess?: () => void) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (json: SettingsChange) => unwrap(api.settings.$patch({ json })),
    onSuccess: (settings) => {
      queryClient.setQueryData(['settings'], settings)
      queryClient.invalidateQueries({ queryKey: ['trust-lists'] })
      queryClient.removeQueries({ queryKey: ['catalogs'] })
      onSuccess?.()
    },
  })
}

/** The settings of the server that the user can change for their wallet. */
export function OwnSettings() {
  const { data: settings, error } = useSettings()
  const { data: lists } = useQuery({
    queryKey: ['trust-lists'],
    queryFn: () => unwrap(api['trust-lists'].$get()),
    enabled: settings?.own.trustLists !== undefined,
  })
  const [open, setOpen] = useState<SettingName>()
  const change = useChangeSettings()
  const colors = useColors()

  return (
    <Panel>
      <Text weight="600">Setup for your tests</Text>
      <Text size="sm" color="muted">
        {settings?.allowed === false ? SETTINGS_FORBIDDEN : SETTINGS_HINT}
      </Text>
      <ErrorMessage error={error} />
      {settings?.allowed && (
        <>
          {SETTINGS.map((name) => {
            const { title, detail } = describeSetting(settings, name)
            return (
              <Pressable
                key={name}
                accessibilityRole="button"
                onPress={() => setOpen(name)}
                style={({ pressed }) => [styles.setting, { borderColor: colors.line, opacity: pressed ? 0.7 : 1 }]}
              >
                <View style={styles.text}>
                  <Text weight="500">{title}</Text>
                  <Text size="sm" color="muted">
                    {detail}
                  </Text>
                </View>
                <ChevronRight size={20} color={colors.muted} />
              </Pressable>
            )
          })}
          {settings.own.trustLists &&
            listProblems(lists).map(({ url, error }) => (
              <Notice key={url} color="warn">{`Your trust list could not be loaded. ${error}\n${url}`}</Notice>
            ))}
          {settings.presets.map((preset) => (
            <View key={preset.name} style={[styles.preset, { borderColor: colors.line }]}>
              <Text weight="500">{preset.name}</Text>
              <Text size="sm" color="muted">
                {preset.description}
              </Text>
              {usesPreset(settings, preset) ? (
                <Text size="sm" weight="600">
                  In use
                </Text>
              ) : (
                <Row>
                  <Button
                    variant="secondary"
                    icon={FlaskConical}
                    disabled={change.isPending}
                    onPress={() => change.mutate(preset.change)}
                  >
                    Use this setup
                  </Button>
                </Row>
              )}
            </View>
          ))}
          {hasOwnSettings(settings) && (
            <Row>
              <Button
                variant="secondary"
                icon={RotateCcw}
                disabled={change.isPending}
                onPress={() => change.mutate(RESET_SETTINGS)}
              >
                Back to the settings of the server
              </Button>
            </Row>
          )}
          <ErrorMessage error={change.error} />
          {open && <SettingSheet settings={settings} name={open} onClose={() => setOpen(undefined)} />}
        </>
      )}
    </Panel>
  )
}

function SettingSheet(props: { settings: SettingsView; name: SettingName; onClose: () => void }) {
  const { settings, name, onClose } = props
  const { title, help, server, choices, input, ...now } = settingForm(settings, name)
  const [choice, setChoice] = useState(now.choice)
  const [text, setText] = useState(now.text)
  const change = useChangeSettings(onClose)
  const needsText = input?.for.includes(choice) ?? false

  return (
    <Sheet
      title={title}
      onClose={onClose}
      busy={change.isPending}
      footer={
        <>
          <ErrorMessage error={change.error} />
          <Row>
            <Button
              disabled={change.isPending || (needsText && !text.trim())}
              onPress={() => change.mutate(settingChange(name, choice, text))}
            >
              {change.isPending ? 'Saving…' : 'Save'}
            </Button>
          </Row>
        </>
      }
    >
      <Text size="sm" color="muted">
        {help}
      </Text>
      <Panel>
        <Text weight="600">On the server</Text>
        {server.map((value) => (
          <Text key={value} size="sm">
            {value}
          </Text>
        ))}
      </Panel>
      <Panel>
        <Options label="For your wallet" options={choices} values={[choice]} onChange={setChoice} />
        {input && needsText && (
          <>
            <Field
              label={input.label}
              value={text}
              onChangeText={setText}
              multiline={input.multiline}
              autoCapitalize="none"
              autoCorrect={false}
              style={input.multiline && styles.addresses}
            />
            <Text size="sm" color="muted">
              {input.hint}
            </Text>
          </>
        )}
      </Panel>
    </Sheet>
  )
}

const styles = StyleSheet.create({
  setting: { flexDirection: 'row', alignItems: 'center', gap: 12, borderTopWidth: 1, paddingTop: 12, paddingBottom: 4 },
  text: { flex: 1, minWidth: 0 },
  preset: { gap: 8, borderTopWidth: 1, paddingTop: 12 },
  addresses: { minHeight: 120, textAlignVertical: 'top' },
})
