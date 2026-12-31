import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  describeLog,
  type FailedRequest,
  hasFullLog,
  type LogStepView,
  logHint,
  logIdOf,
  mistakeOf,
  type StoredLogPart,
  unwrap,
} from '@wallet/client'
import ChevronDown from 'lucide-react-native/icons/chevron-down'
import ChevronUp from 'lucide-react-native/icons/chevron-up'
import CircleAlert from 'lucide-react-native/icons/circle-alert'
import ListTree from 'lucide-react-native/icons/list-tree'
import Share2 from 'lucide-react-native/icons/share-2'
import Trash2 from 'lucide-react-native/icons/trash-2'
import { useState } from 'react'
import { Platform, Pressable, Share, StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { MistakeOutcome } from './mistake.tsx'
import { Options } from './options.tsx'
import { useColors } from './theme.ts'
import { Button, ErrorMessage, Panel, Row, Sheet, SheetContext, Text } from './ui.tsx'

/** Android passes a text to another app only up to about a megabyte, with two bytes for a character. */
const MAX_SHARED = 300_000

/** Requests that failed before they got an entry in the history. */
export const useFailedRequests = () =>
  useQuery({
    queryKey: ['history', 'failed'],
    queryFn: () => unwrap(api['protocol-logs'].$get()) as Promise<FailedRequest[]>,
  })

async function share(id: string, full: boolean): Promise<void> {
  const response = await api['protocol-logs'][':id'].export.$get({
    param: { id },
    query: { full: full ? 'true' : 'false' },
  })
  if (!response.ok) throw new Error('The log could not be loaded')
  const message = await response.text()
  if (message.length > MAX_SHARED)
    throw new Error('The log is too large to share it from here. Export it in a browser.')
  await Share.share({ message, title: 'Protocol log' })
}

/** What the wallet exchanged with an issuer or a verifier, for those who develop one. */
export function LogSheet(props: {
  id: string
  /** Set when nothing else has it, so that it can be removed here. */
  removable?: boolean
  onClose: () => void
}) {
  const { id, removable, onClose } = props
  const queryClient = useQueryClient()
  const [full, setFull] = useState(false)
  const { data, error } = useQuery({
    queryKey: ['protocol-log', id, full],
    queryFn: () =>
      unwrap(api['protocol-logs'][':id'].$get({ param: { id }, query: { full: full ? 'true' : 'false' } })) as Promise<
        StoredLogPart[]
      >,
    placeholderData: keepPreviousData,
    // Secrets don't stay in memory once it is closed
    gcTime: full ? 0 : undefined,
  })
  // Also when it could not be loaded, to get back to the other one
  const isFull = full || hasFullLog(data)
  const exported = useMutation({ mutationFn: (full: boolean) => share(id, full) })
  const remove = useMutation({
    mutationFn: () => unwrap(api['protocol-logs'][':id'].$delete({ param: { id } })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['history'] })
      onClose()
    },
  })

  return (
    // Also over the sheet of the Digital Credentials API, which is not a modal
    <SheetContext value="modal">
      <Sheet title="Protocol log" onClose={onClose} busy={remove.isPending}>
        <ErrorMessage error={error ?? remove.error ?? exported.error} />
        {data && (
          <Text size="sm" color="muted">
            {logHint(data)}
          </Text>
        )}
        {isFull && (
          <Options
            label="Show"
            options={[
              { value: false, label: 'Without secrets and my data' },
              { value: true, label: 'Everything' },
            ]}
            values={[full]}
            onChange={setFull}
          />
        )}
        {data &&
          describeLog(data).map(({ title, time, setup, mistake, steps }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: steps are only added at the end
            <Panel key={index}>
              <View style={styles.header}>
                <Text weight="600">{title}</Text>
                <Text size="sm" color="muted">
                  {time}
                </Text>
              </View>
              {setup && (
                <Text size="sm" color="muted">
                  {setup}
                </Text>
              )}
              <MistakeOutcome mistake={mistake} />
              {steps.map((step, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: they don't change
                <Step key={index} step={step} />
              ))}
            </Panel>
          ))}
        {data && data.length > 0 && (
          <Row>
            <Button
              variant="secondary"
              icon={Share2}
              onPress={() => exported.mutate(false)}
              disabled={exported.isPending}
            >
              {isFull ? 'Share without secrets and my data' : 'Share as JSON'}
            </Button>
          </Row>
        )}
        {isFull && (
          <Row>
            <Button
              variant="secondary"
              icon={Share2}
              onPress={() => exported.mutate(true)}
              disabled={exported.isPending}
            >
              Share everything
            </Button>
          </Row>
        )}
        {removable && (
          <Row>
            <Button variant="secondary" icon={Trash2} onPress={() => remove.mutate()} disabled={remove.isPending}>
              Remove from activity
            </Button>
          </Row>
        )}
      </Sheet>
    </SheetContext>
  )
}

function Step({ step }: { step: LogStepView }) {
  const { title, detail, failed, sections } = step
  const colors = useColors()
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronUp : ChevronDown

  return (
    <View style={[styles.step, { borderColor: colors.line }]}>
      <Pressable
        accessibilityRole={sections.length > 0 ? 'button' : undefined}
        accessibilityState={sections.length > 0 ? { expanded: open } : undefined}
        disabled={sections.length === 0}
        onPress={() => setOpen(!open)}
        style={styles.summary}
      >
        {failed && <CircleAlert size={18} color={colors.onBad} accessibilityLabel="Failed" />}
        <View style={styles.text}>
          <Text size="sm" weight="500" color={failed ? 'onBad' : 'ink'}>
            {title}
          </Text>
          {detail && (
            <Text size="sm" color="muted">
              {detail}
            </Text>
          )}
        </View>
        {sections.length > 0 && <Chevron size={18} color={colors.muted} />}
      </Pressable>
      {open &&
        sections.map(({ title, content }) => (
          <View key={title} style={styles.section}>
            <Text size="xs" color="muted">
              {title}
            </Text>
            <Text size="xs" selectable style={[styles.content, { backgroundColor: colors.ground }]}>
              {content}
            </Text>
          </View>
        ))}
    </View>
  )
}

export function LogButton({ id }: { id: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Row>
        <Button variant="secondary" icon={ListTree} onPress={() => setOpen(true)}>
          Protocol log
        </Button>
      </Row>
      {open && <LogSheet id={id} onClose={() => setOpen(false)} />}
    </>
  )
}

/** The error of a request, with what led to it. */
export function RequestError({ error }: { error: Error | null }) {
  const id = logIdOf(error)
  return (
    error && (
      <View style={styles.error}>
        <MistakeOutcome mistake={mistakeOf(error)} />
        <ErrorMessage error={error} />
        {id && <LogButton key={id} id={id} />}
      </View>
    )
  )
}

const styles = StyleSheet.create({
  error: { gap: 12 },
  header: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 },
  step: { borderTopWidth: 1, paddingTop: 8, gap: 8 },
  summary: { flexDirection: 'row', gap: 8, minHeight: 44 },
  text: { flex: 1, minWidth: 0 },
  section: { gap: 4 },
  content: {
    ...{ padding: 12, borderRadius: 12, overflow: 'hidden' },
    fontFamily: Platform.select({ android: 'monospace', default: 'Menlo, monospace' }),
  },
})
