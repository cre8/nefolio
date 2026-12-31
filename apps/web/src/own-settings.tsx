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
import { Check, FlaskConical, RotateCcw } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { api } from './api.ts'
import { Button, ErrorMessage, Field, INPUT, OpenRow, Panel, Sheet } from './ui.tsx'

export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: () => unwrap(api.settings.$get()) })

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
  const { data: lists } = useQuery({ queryKey: ['trust-lists'], queryFn: () => unwrap(api['trust-lists'].$get()) })
  const [open, setOpen] = useState<SettingName>()
  const change = useChangeSettings()

  return (
    <Panel>
      <h3 className="font-semibold">Setup for your tests</h3>
      <p className="mt-1 text-muted text-sm">{settings?.allowed === false ? SETTINGS_FORBIDDEN : SETTINGS_HINT}</p>
      <ErrorMessage error={error} />
      {settings?.allowed && (
        <>
          <ul className="mt-2 divide-y divide-line">
            {SETTINGS.map((name) => (
              <li key={name}>
                <OpenRow {...describeSetting(settings, name)} onClick={() => setOpen(name)} />
              </li>
            ))}
          </ul>
          <div className="space-y-3 border-line border-t pt-4">
            {listProblems(lists).map(({ url, error }) => (
              <p key={url} role="alert" className="break-words rounded-2xl bg-warn p-4 text-on-warn text-sm">
                <strong className="font-semibold">Your trust list could not be loaded.</strong> {error}
                <br />
                {url}
              </p>
            ))}
            {settings.presets.map((preset) => (
              <div key={preset.name} className="space-y-3">
                <div>
                  <h4 className="font-medium">{preset.name}</h4>
                  <p className="text-muted text-sm">{preset.description}</p>
                </div>
                {usesPreset(settings, preset) ? (
                  <p role="status" className="flex items-center gap-2 font-medium text-sm">
                    <Check size={18} />
                    In use
                  </p>
                ) : (
                  <Button variant="secondary" disabled={change.isPending} onClick={() => change.mutate(preset.change)}>
                    <FlaskConical size={18} />
                    Use this setup
                  </Button>
                )}
              </div>
            ))}
            {hasOwnSettings(settings) && (
              <Button variant="secondary" disabled={change.isPending} onClick={() => change.mutate(RESET_SETTINGS)}>
                <RotateCcw size={18} />
                Back to the settings of the server
              </Button>
            )}
            <ErrorMessage error={change.error} />
          </div>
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
  const formId = useId()
  const change = useChangeSettings(onClose)
  const field = {
    className: INPUT,
    value: text,
    required: true,
    autoCapitalize: 'none',
    autoCorrect: 'off',
    spellCheck: false,
  }

  return (
    <Sheet
      title={title}
      onClose={onClose}
      busy={change.isPending}
      footer={
        <div className="space-y-3">
          <ErrorMessage error={change.error} />
          <Button type="submit" form={formId} disabled={change.isPending}>
            {change.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      }
    >
      <p className="text-muted text-sm">{help}</p>
      <Panel>
        <h3 className="font-semibold">On the server</h3>
        <ul className="mt-2 space-y-2 text-sm">
          {server.map((value) => (
            <li key={value} className="break-words">
              {value}
            </li>
          ))}
        </ul>
      </Panel>
      <form
        id={formId}
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          change.mutate(settingChange(name, choice, text))
        }}
        className="space-y-4"
      >
        <Panel>
          <fieldset>
            <legend className="font-semibold">For your wallet</legend>
            {choices.map(({ value, label }) => (
              <label key={value} className="flex min-h-11 items-center gap-3">
                <input
                  type="radio"
                  name={`${formId}-choice`}
                  className="size-5 shrink-0 accent-action"
                  checked={choice === value}
                  onChange={() => setChoice(value)}
                />
                {label}
              </label>
            ))}
          </fieldset>
          {input?.for.includes(choice) && (
            <div className="mt-3 space-y-2">
              <Field label={input.label}>
                {input.multiline ? (
                  <textarea {...field} rows={6} onChange={(event) => setText(event.target.value)} />
                ) : (
                  <input {...field} onChange={(event) => setText(event.target.value)} />
                )}
              </Field>
              <p className="text-muted text-sm">{input.hint}</p>
            </div>
          )}
        </Panel>
      </form>
    </Sheet>
  )
}

/** For a request, so that nobody wonders why a party is trusted, or misses that someone else changed something. */
export function OwnSetup() {
  const { data } = useSettings()
  if (!data || data.changes.length === 0) return null
  return (
    <Panel>
      <h3 className="font-semibold">Your own settings are used</h3>
      <ul className="mt-1 text-muted text-sm">
        {data.changes.map((change) => (
          <li key={change} className="break-words">
            {change}
          </li>
        ))}
      </ul>
    </Panel>
  )
}
