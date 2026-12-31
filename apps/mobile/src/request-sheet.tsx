import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type ApproveResult,
  claimLabel,
  type DcApiIssuanceResponse,
  type DcApiResponse,
  deferredMessage,
  type IssuerView,
  type OfferResult,
  type OfferView,
  type PresentationOption,
  type PresentationSelection,
  type PresentationView,
  partyName,
  presentationWords,
  type RequestView,
  resultMessage,
  selectedFor,
  toggleCredential,
  transactionIssuers,
  unwrap,
} from '@wallet/client'
import * as WebBrowser from 'expo-web-browser'
import Check from 'lucide-react-native/icons/check'
import Clock from 'lucide-react-native/icons/clock'
import Fingerprint from 'lucide-react-native/icons/fingerprint-pattern'
import { Fragment, useEffect, useState } from 'react'
import { Linking, Pressable, StyleSheet, View } from 'react-native'
import { api, confirmPresentation } from './api.ts'
import { CredentialCard, StoredCredentialCard } from './credential-card.tsx'
import { useCredentialNames } from './credential-list.ts'
import { useProblems } from './credentials.tsx'
import { OwnSetup } from './own-setup.tsx'
import { RequestError } from './protocol-log.tsx'
import { useColors } from './theme.ts'
import { Transactions } from './transactions.tsx'
import {
  Button,
  ClaimNames,
  Claims,
  Field,
  Panel,
  Party,
  ProblemMessage,
  Row,
  Sheet,
  Text,
  UnboundMessage,
} from './ui.tsx'

export type Selection = Required<PresentationSelection>

export function RequestSheet(props: {
  request: Exclude<RequestView, IssuerView>
  /** What the user already picked, in the picker of the phone. */
  picked?: Selection
  /** Another request has to be answered first. */
  onNext: (request: RequestView) => void
  /** `shared` is set when the verifier got the data. */
  onClose: (shared?: boolean) => void
  /** Returns the response over the Digital Credentials API. */
  onResponse?: (response: DcApiResponse) => Promise<void>
  /** The same for an offer. The user still sees what they received. */
  onIssued?: (response: DcApiIssuanceResponse) => void
  /** Opens the website of the issuer. By default the user then leaves this request. */
  onSignIn?: (url: string) => Promise<void>
}) {
  const { request, picked, onNext, onClose, onResponse, onIssued, onSignIn } = props
  const queryClient = useQueryClient()
  const [txCode, setTxCode] = useState('')
  const [selection, setSelection] = useState<Selection['selection']>(picked?.selection ?? {})
  const [choices, setChoices] = useState(picked?.choices ?? [])
  const param = { id: request.id }
  const isOffer = request.type === 'offer'
  const words = presentationWords(isOffer ? {} : request)
  const confirmed = !isOffer && request.transactions !== undefined

  const approve = useMutation({
    mutationFn: async () => {
      const confirmation = isOffer ? undefined : await confirmPresentation(request.id, { selection, choices })
      const json = { txCode: txCode || undefined, selection, choices, confirmation }
      const result = (await unwrap(api.requests[':id'].approve.$post({ param, json }))) as ApproveResult
      if (result.type === 'presentation' && result.response) await onResponse?.(result.response)
      return result
    },
    onSuccess: async (result) => {
      if (result.type === 'authorization' && onSignIn) await onSignIn(result.url)
      else if (result.type === 'authorization') {
        // The issuer returns the user to `/callback`, which opens the app again, see `AuthorizationResponse`
        await WebBrowser.openBrowserAsync(result.url)
        onClose()
      } else if (result.type === 'presentation_required') onNext(result.request)
      else queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
  const decline = useMutation({
    mutationFn: () => unwrap(api.requests[':id'].decline.$post({ param })),
    onSuccess: () => onClose(),
  })
  const pending = approve.isPending || decline.isPending

  if (approve.data && approve.data.type !== 'authorization' && approve.data.type !== 'presentation_required') {
    const verifier = request.type === 'presentation' ? partyName(request.verifier) : undefined
    return (
      <Result verifier={verifier} confirmed={confirmed} result={approve.data} onIssued={onIssued} onClose={onClose} />
    )
  }

  const approveLabel = isOffer ? (request.signIn ? 'Continue' : 'Add') : words.approve
  return (
    <Sheet
      title={isOffer ? 'Add to your wallet?' : words.title}
      onClose={() => onClose()}
      busy={pending}
      footer={
        <>
          <RequestError error={approve.error ?? decline.error} />
          <Row>
            <Button variant="secondary" disabled={pending} onPress={() => decline.mutate()}>
              Decline
            </Button>
            {(isOffer || request.satisfiable) && (
              <Button
                icon={isOffer || approve.isPending ? undefined : Fingerprint}
                disabled={pending || (isOffer && !!request.txCode && !txCode)}
                onPress={() => approve.mutate()}
              >
                {approve.isPending ? 'One moment…' : approveLabel}
              </Button>
            )}
          </Row>
        </>
      }
    >
      {isOffer ? (
        <Offer request={request} txCode={txCode} onTxCode={setTxCode} />
      ) : (
        <Presentation
          request={request}
          selection={selection}
          onSelect={setSelection}
          choices={choices}
          onChoose={setChoices}
        />
      )}
      <OwnSetup />
    </Sheet>
  )
}

function Offer(props: { request: OfferView; txCode: string; onTxCode: (code: string) => void }) {
  const { request, txCode, onTxCode } = props
  const { wallet, keys } = request.attestations

  return (
    <>
      {request.credentials.map(({ configurationId, name, format, display, claims, unbound }) => (
        <Fragment key={configurationId}>
          <CredentialCard
            images={{ type: 'requests', id: request.id }}
            name={name}
            format={format}
            display={display}
            issuer={partyName(request.issuer)}
          />
          <UnboundMessage unbound={unbound} />
          <Panel>
            <Text weight="600">Data in this credential</Text>
            <ClaimNames format={format} claims={claims} />
          </Panel>
        </Fragment>
      ))}
      {request.txCode && (
        <Panel>
          <Field
            label={request.txCode.description ?? 'Code you received from the issuer'}
            value={txCode}
            onChangeText={onTxCode}
            inputMode={request.txCode.inputMode}
            maxLength={request.txCode.length}
            autoComplete="one-time-code"
          />
        </Panel>
      )}
      <Party label="Offered by" party={request.issuer} website={request.website} />
      {request.signIn && (
        <Panel>
          <Text weight="600">You will sign in at the issuer</Text>
          <Text size="sm">
            Continue opens {request.signIn.host}. After you sign in there, you come back to your wallet.
          </Text>
        </Panel>
      )}
      {(wallet || keys) && (
        <Panel>
          <Text weight="600">The issuer will also receive</Text>
          {wallet && <Text size="sm">Wallet attestation: which wallet app you use</Text>}
          {keys && <Text size="sm">Key attestation: how the keys of the credential are stored</Text>}
        </Panel>
      )}
    </>
  )
}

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

function Presentation(props: {
  request: PresentationView
  selection: Selection['selection']
  onSelect: (selection: Selection['selection']) => void
  choices: number[]
  onChoose: (choices: number[]) => void
}) {
  const { request, selection, onSelect, choices, onChoose } = props
  const problem = useProblems()
  const credentialName = useCredentialNames()
  const chosen = new Set(request.choices.flatMap((alternatives, index) => alternatives[choices[index] ?? 0] ?? []))
  const nameOf = ({ credentialId, name }: PresentationOption) => credentialName(credentialId) ?? name
  const queryName = (queryId: string) => {
    const option = request.queries.find((query) => query.queryId === queryId)?.options[0]
    return option ? nameOf(option) : claimLabel(queryId)
  }

  return (
    <>
      {request.forIssuance && (
        <Panel>
          <Text weight="600">The issuer asks for this first</Text>
          <Text size="sm">Once you share it, the new credential is added to your wallet.</Text>
        </Panel>
      )}
      <Party label="Requested by" party={request.verifier} website={request.website} />
      <Transactions transactions={request.transactions} issuers={transactionIssuers(request, { selection, choices })} />
      {!request.satisfiable && (
        <Panel>
          <Text weight="600">You don't have a matching credential</Text>
          <Text size="sm" color="muted">
            Add the credential this verifier asks for, then open the request again.
          </Text>
        </Panel>
      )}
      {request.choices.map(
        (alternatives, index) =>
          alternatives.length > 1 && (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one request, which don't change
            <Panel key={index}>
              <Options
                label="You can choose what to use"
                values={[choices[index] ?? 0]}
                onChange={(value) => onChoose(request.choices.map((_, i) => (i === index ? value : (choices[i] ?? 0))))}
                options={alternatives.map((queryIds, value) => ({
                  value,
                  label: queryIds.map(queryName).join(' and '),
                }))}
              />
            </Panel>
          )
      )}
      {request.queries.map((query) => {
        const { queryId, multiple, options } = query
        const selected = selectedFor(query, selection)
        const [first] = selected
        if (!chosen.has(queryId) || !first) return null
        // With their number, as they can have the same name
        const numbered = (option: PresentationOption) =>
          options.length > 1 ? `${nameOf(option)} (${options.indexOf(option) + 1})` : nameOf(option)
        return (
          <Panel key={queryId}>
            {options.length > 1 ? (
              <Options
                label={multiple ? 'Credentials to use, one or more' : 'Credential to use'}
                multiple={multiple}
                values={selected.map(({ credentialId }) => credentialId)}
                onChange={(value) =>
                  onSelect(multiple ? toggleCredential(query, selection, value) : { ...selection, [queryId]: value })
                }
                options={options.map((option) => ({ value: option.credentialId, label: numbered(option) }))}
              />
            ) : (
              <Text weight="600">From {nameOf(first)}</Text>
            )}
            <Text size="sm" color="muted">
              Only this will be shared:
            </Text>
            {selected.map((option) => (
              <Fragment key={option.credentialId}>
                {selected.length > 1 && <Text weight="600">From {numbered(option)}</Text>}
                <Claims format={option.format} claims={option.disclosedClaims} labels={option.claimLabels} />
                <ProblemMessage problem={problem(option.credentialId)} />
                <UnboundMessage unbound={option.unbound} sharing />
              </Fragment>
            ))}
          </Panel>
        )
      })}
    </>
  )
}

/** Finishes an issuance when the user is back from the issuer. `url` is where the issuer redirected them to. */
export function AuthorizationResponse(props: {
  url: string
  onIssued?: (response: DcApiIssuanceResponse) => void
  onClose: () => void
}) {
  const { url, onIssued, onClose } = props
  const queryClient = useQueryClient()
  // A query, as it has to run once by itself. It can't be repeated: the code of the issuer can only be used once
  const { data, error } = useQuery({
    queryKey: ['authorization-response', url],
    queryFn: () => unwrap(api['authorization-responses'].$post({ json: { url } })) as Promise<OfferResult>,
    staleTime: Number.POSITIVE_INFINITY,
    retryOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  })
  useEffect(() => {
    if (data) queryClient.invalidateQueries({ queryKey: ['credentials'] })
  }, [data, queryClient])

  if (data) return <Result result={data} onIssued={onIssued} onClose={onClose} />
  return (
    <Sheet title={error ? 'Not added' : 'Adding to your wallet'} onClose={onClose} busy={!error}>
      {error ? (
        <>
          <RequestError error={error} />
          <Text color="muted">Start again with the offer or the address of the issuer.</Text>
        </>
      ) : (
        <Text size="lg" center>
          Receiving your credential…
        </Text>
      )}
    </Sheet>
  )
}

function Result(props: {
  /** The name of the verifier, for a presentation. */
  verifier?: string
  /** Whether the user confirmed a transaction with it. */
  confirmed?: boolean
  result: Exclude<ApproveResult, { type: 'authorization' | 'presentation_required' }>
  onIssued?: (response: DcApiIssuanceResponse) => void
  onClose: (shared?: boolean) => void
}) {
  const { verifier, confirmed = false, result, onIssued, onClose } = props
  const colors = useColors()
  const redirectUri = result.type === 'presentation' ? result.redirectUri : undefined
  const deferred = result.type === 'offer' ? result.deferred : []
  const waiting = result.type === 'offer' && result.credentials.length === 0
  const issued = result.type === 'offer' ? result.response : undefined
  useEffect(() => {
    if (issued) onIssued?.(issued)
  }, [issued, onIssued])

  return (
    <Sheet
      title={waiting ? 'Requested' : result.type === 'offer' ? 'Added' : confirmed ? 'Confirmed' : 'Shared'}
      onClose={() => onClose()}
      footer={
        <Row>
          {redirectUri && (
            <Button variant="secondary" onPress={() => onClose()}>
              Done
            </Button>
          )}
          <Button
            onPress={async () => {
              if (redirectUri) await Linking.openURL(redirectUri)
              onClose(!redirectUri && result.type === 'presentation')
            }}
          >
            {redirectUri ? 'Continue' : 'Done'}
          </Button>
        </Row>
      }
    >
      <View style={styles.result}>
        <View style={[styles.check, { backgroundColor: colors.good }]}>
          {waiting ? (
            <Clock size={40} strokeWidth={2.5} color={colors.onGood} />
          ) : (
            <Check size={40} strokeWidth={2.5} color={colors.onGood} />
          )}
        </View>
        <Text size="lg" center>
          {resultMessage(result, verifier, confirmed)}
        </Text>
        {!waiting && deferred.length > 0 && (
          <Text color="muted" center>
            {deferredMessage(deferred)}
          </Text>
        )}
      </View>
      {result.type === 'offer' &&
        result.credentials.map((credential) => (
          <Fragment key={credential.id}>
            <StoredCredentialCard credential={credential} />
            <Panel>
              <Claims format={credential.format} claims={credential.claims} labels={credential.claimLabels} />
            </Panel>
          </Fragment>
        ))}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  option: { minHeight: 48, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 12, padding: 12 },
  result: { alignItems: 'center', gap: 16, paddingVertical: 24 },
  check: { width: 80, height: 80, alignItems: 'center', justifyContent: 'center', borderRadius: 40 },
})
