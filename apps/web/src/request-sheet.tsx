import { startAuthentication } from '@simplewebauthn/browser'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  claimLabel,
  deferredMessage,
  EMPTY_REVOKED,
  isWalletRevoked,
  logIdOf,
  mistakeOf,
  mistakeTitle,
  partyName,
  possibleMistakes,
  presentationWords,
  resultMessage,
  selectedFor,
  toggleCredential,
  transactionIssuers,
  unwrap,
} from '@wallet/client'
import type {
  ApproveResult,
  IssuerView,
  Mistake,
  OfferResult,
  OfferView,
  PresentationMistake,
  PresentationOption,
  PresentationSelection,
  PresentationView,
  RequestView,
} from '@wallet/core'
import { BadgeCheck, Check, Clock, ExternalLink, Fingerprint, KeyRound } from 'lucide-react'
import { type FormEvent, Fragment, useEffect, useId, useState } from 'react'
import { api } from './api.ts'
import { rememberSignIn } from './callback.ts'
import { CredentialCard, StoredCredentialCard } from './credential-card.tsx'
import { useCredentialNames } from './credential-list.ts'
import { useProblems } from './credentials.tsx'
import { answerExtensionRequest, finishExtensionRequest } from './extension.ts'
import { MistakeOutcome, MistakePicker, MistakeWarning } from './mistake.tsx'
import { OwnSetup } from './own-settings.tsx'
import { LogButton, RequestError } from './protocol-log.tsx'
import { useRevokedAt } from './revoke-wallet.tsx'
import { Transactions } from './transactions.tsx'
import {
  Button,
  ClaimNames,
  Claims,
  Field,
  INPUT,
  LinkButton,
  Panel,
  Party,
  ProblemMessage,
  Sheet,
  UnboundMessage,
} from './ui.tsx'

type Selection = NonNullable<PresentationSelection['selection']>

export function RequestSheet(props: {
  request: Exclude<RequestView, IssuerView>
  /** Another request has to be answered first. */
  onNext: (request: RequestView) => void
  onClose: () => void
}) {
  const { request, onNext, onClose } = props
  const queryClient = useQueryClient()
  const formId = useId()
  const [txCode, setTxCode] = useState('')
  const [selection, setSelection] = useState<Selection>({})
  const [choices, setChoices] = useState<number[]>([])
  const [pickedMistake, setMistake] = useState<Mistake>()
  const param = { id: request.id }
  const isOffer = request.type === 'offer'
  const words = presentationWords(isOffer ? {} : request)
  const confirmed = !isOffer && request.transactions !== undefined
  const possible = possibleMistakes(request, { selection, choices })
  // With another credential it may not be possible any more
  const mistake = possible.find((mistake) => mistake === pickedMistake)

  const refreshHistory = () => void queryClient.invalidateQueries({ queryKey: ['history'] })
  const approve = useMutation({
    mutationFn: async () => {
      const confirmation = isOffer ? undefined : await confirm(request.id, { selection, choices, mistake })
      const json = { txCode: txCode || undefined, selection, choices, mistake, confirmation }
      return (await unwrap(api.requests[':id'].approve.$post({ param, json }))) as ApproveResult
    },
    onSuccess: (result) => {
      // The issuer returns the user to `/callback`, see `AuthorizationResponse`
      if (result.type === 'authorization') {
        rememberSignIn()
        window.location.assign(result.url)
      } else if (result.type === 'presentation_required') onNext(result.request)
      else queryClient.invalidateQueries({ queryKey: ['credentials'] })
      if (result.type === 'presentation' && (result.response || result.redirectUri)) finishExtensionRequest(result)
    },
    onSettled: refreshHistory,
  })
  const decline = useMutation({
    mutationFn: () => unwrap(api.requests[':id'].decline.$post({ param })),
    onSuccess: onClose,
    onSettled: refreshHistory,
  })
  const leaving = approve.data?.type === 'authorization'
  const pending = approve.isPending || decline.isPending || leaving
  // The credentials that are received with this presentation
  const receives = request.type === 'presentation' && request.forIssuance

  if (approve.data && approve.data.type !== 'authorization' && approve.data.type !== 'presentation_required') {
    const verifier = request.type === 'presentation' ? partyName(request.verifier) : undefined
    return <Result verifier={verifier} confirmed={confirmed} result={approve.data} onClose={onClose} />
  }
  if (approve.error && mistakeOf(approve.error)) {
    const party = partyName(isOffer ? request.issuer : request.verifier)
    return <FailedMistake error={approve.error} party={party} onClose={onClose} />
  }

  // Only the error of the last action is shown
  const submit = (event: FormEvent) => {
    event.preventDefault()
    decline.reset()
    approve.mutate()
  }

  return (
    <Sheet
      title={isOffer ? 'Add to your wallet?' : words.title}
      onClose={onClose}
      busy={pending}
      footer={
        <div className="space-y-3">
          <RequestError error={approve.error ?? decline.error} />
          <MistakeWarning mistake={mistake} />
          <div className="flex gap-3">
            <Button
              variant="secondary"
              disabled={pending}
              onClick={() => {
                approve.reset()
                decline.mutate()
              }}
            >
              Decline
            </Button>
            {(isOffer || request.satisfiable) && (
              <Button type="submit" form={formId} disabled={pending}>
                {!isOffer && !approve.isPending && <Fingerprint size={20} />}
                {approve.isPending || leaving
                  ? 'One moment…'
                  : isOffer
                    ? request.signIn
                      ? 'Continue'
                      : 'Add'
                    : words.approve}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        {isOffer ? (
          <Offer request={request} txCode={txCode} onTxCode={setTxCode} />
        ) : (
          <>
            {receives && (
              <Panel>
                <h3 className="font-semibold">The issuer asks for this first</h3>
                <p className="mt-1 text-sm">Once you share it, the new credential is added to your wallet.</p>
              </Panel>
            )}
            <Presentation
              request={request}
              selection={selection}
              onSelect={setSelection}
              choices={choices}
              onChoose={setChoices}
            />
          </>
        )}
        <MistakePicker possible={possible} mistake={mistake} disabled={pending} onPick={setMistake} />
        <OwnSetup />
      </form>
    </Sheet>
  )
}

/** Asks for the passkey. What it signs is only valid for this request with this selection. */
async function confirm(
  id: string,
  { mistake, ...selected }: { selection: Selection; choices: number[]; mistake?: Mistake }
) {
  const json = { ...selected, mistake: mistake as PresentationMistake | undefined }
  const optionsJSON = await unwrap(api.requests[':id'].confirmation.$post({ param: { id }, json }))
  try {
    return await startAuthentication({ optionsJSON })
  } catch (error) {
    throw new Error('Nothing was shared, as you did not confirm it with your passkey.', { cause: error })
  }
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
            <h3 className="mb-3 font-semibold">Data in this credential</h3>
            <ClaimNames format={format} claims={claims} />
          </Panel>
        </Fragment>
      ))}
      {request.txCode && (
        <Panel>
          <Field label={request.txCode.description ?? 'Code you received from the issuer'}>
            <input
              className={`${INPUT} text-center font-semibold text-2xl tracking-[0.3em]`}
              value={txCode}
              onChange={(event) => onTxCode(event.target.value)}
              inputMode={request.txCode.inputMode}
              maxLength={request.txCode.length}
              autoComplete="one-time-code"
              required
            />
          </Field>
        </Panel>
      )}
      <Party label="Offered by" party={request.issuer} website={request.website} />
      {request.signIn && (
        <Panel>
          <h3 className="font-semibold">You will sign in at the issuer</h3>
          <p className="mt-2 flex gap-3 text-sm">
            <ExternalLink size={20} className="shrink-0" />
            <span className="min-w-0 break-words">
              Continue opens {request.signIn.host}. After you sign in there, you come back to your wallet.
            </span>
          </p>
        </Panel>
      )}
      {(wallet || keys) && (
        <Panel>
          <h3 className="font-semibold">The issuer will also receive</h3>
          <ul className="mt-2 space-y-2 text-sm">
            {wallet && (
              <li className="flex gap-3">
                <BadgeCheck size={20} className="shrink-0" />
                Wallet attestation: which wallet app you use
              </li>
            )}
            {keys && (
              <li className="flex gap-3">
                <KeyRound size={20} className="shrink-0" />
                Key attestation: how the keys of the credential are stored
              </li>
            )}
          </ul>
        </Panel>
      )}
    </>
  )
}

function Presentation(props: {
  request: PresentationView
  selection: Selection
  onSelect: (selection: Selection) => void
  choices: number[]
  onChoose: (choices: number[]) => void
}) {
  const { request, selection, onSelect, choices, onChoose } = props
  const problem = useProblems()
  const revokedAt = useRevokedAt()
  const chosen = new Set(request.choices.flatMap((alternatives, index) => alternatives[choices[index] ?? 0] ?? []))
  const credentialName = useCredentialNames()
  const nameOf = ({ credentialId, name }: PresentationOption) => credentialName(credentialId) ?? name
  const queryName = (queryId: string) => {
    const option = request.queries.find((query) => query.queryId === queryId)?.options[0]
    return option ? nameOf(option) : claimLabel(queryId)
  }

  return (
    <>
      <Party label="Requested by" party={request.verifier} website={request.website} />
      <Transactions transactions={request.transactions} issuers={transactionIssuers(request, { selection, choices })} />
      {!request.satisfiable && (
        <Panel>
          <p className="font-semibold">You don't have a matching credential</p>
          <p className="text-muted text-sm">
            {revokedAt ? EMPTY_REVOKED : 'Add the credential this verifier asks for, then open the request again.'}
          </p>
        </Panel>
      )}
      {request.choices.map(
        (alternatives, index) =>
          alternatives.length > 1 && (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one request, which don't change
            <Panel key={index}>
              <Field label="You can choose what to use">
                <select
                  className={INPUT}
                  value={choices[index] ?? 0}
                  onChange={(event) =>
                    onChoose(
                      request.choices.map((_, i) => (i === index ? Number(event.target.value) : (choices[i] ?? 0)))
                    )
                  }
                >
                  {alternatives.map((queryIds, alternative) => (
                    <option key={queryIds.join()} value={alternative}>
                      {queryIds.map(queryName).join(' and ')}
                    </option>
                  ))}
                </select>
              </Field>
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
            {options.length > 1 && multiple ? (
              <fieldset>
                <legend className="font-medium text-sm">Credentials to use, one or more</legend>
                {options.map((option) => (
                  <label key={option.credentialId} className="flex min-h-11 items-center gap-3">
                    <input
                      type="checkbox"
                      className="size-5 shrink-0 accent-action"
                      checked={selected.includes(option)}
                      disabled={selected.length === 1 && option === first}
                      onChange={() => onSelect(toggleCredential(query, selection, option.credentialId))}
                    />
                    <span className="min-w-0 break-words">{numbered(option)}</span>
                  </label>
                ))}
              </fieldset>
            ) : options.length > 1 ? (
              <Field label="Credential to use">
                <select
                  className={INPUT}
                  value={first.credentialId}
                  onChange={(event) => onSelect({ ...selection, [queryId]: event.target.value })}
                >
                  {options.map((option) => (
                    <option key={option.credentialId} value={option.credentialId}>
                      {numbered(option)}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <h3 className="break-words font-semibold">From {nameOf(first)}</h3>
            )}
            <p className="mt-1 text-muted text-sm">Only this will be shared:</p>
            {selected.map((option) => (
              <div key={option.credentialId} className="mt-4 space-y-4">
                {selected.length > 1 && <h3 className="mb-3 break-words font-semibold">From {numbered(option)}</h3>}
                <Claims format={option.format} claims={option.disclosedClaims} labels={option.claimLabels} />
                <ProblemMessage problem={problem(option.credentialId)} />
                <UnboundMessage unbound={option.unbound} sharing />
              </div>
            ))}
          </Panel>
        )
      })}
    </>
  )
}

/** Finishes an issuance when the user is back from the issuer. `url` is where the issuer redirected them to. */
export function AuthorizationResponse({ url, onClose }: { url: string; onClose: () => void }) {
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
    if (data || error) queryClient.invalidateQueries({ queryKey: ['history'] })
  }, [data, error, queryClient])

  if (data) return <Result result={data} onClose={onClose} />
  if (error && mistakeOf(error)) return <FailedMistake error={error} onClose={onClose} />
  return (
    <Sheet title={error ? 'Not added' : 'Adding to your wallet'} onClose={onClose} busy={!error}>
      {error ? (
        <>
          <RequestError error={error} />
          {!isWalletRevoked(error) && (
            <p className="text-muted">Start again with the offer or the address of the issuer.</p>
          )}
        </>
      ) : (
        <p className="py-6 text-center text-lg" role="status">
          Receiving your credential…
        </p>
      )}
    </Sheet>
  )
}

/** The end of a request with a mistake that didn't work. The other side takes no other answer, so there is nothing to retry. */
function FailedMistake({ error, party, onClose }: { error: Error; party?: string; onClose: () => void }) {
  const mistake = mistakeOf(error)
  const logId = logIdOf(error)
  if (!mistake) return null
  return (
    <Sheet title={mistakeTitle(mistake)} onClose={onClose} footer={<Button onClick={onClose}>Done</Button>}>
      <div className="space-y-4" role="status">
        <MistakeOutcome mistake={mistake} party={party} />
        <Panel>
          <p className="break-words text-sm">{error.message}</p>
        </Panel>
      </div>
      {logId && <LogButton id={logId} />}
    </Sheet>
  )
}

function Result(props: {
  /** The name of the verifier, for a presentation. */
  verifier?: string
  /** Whether the user confirmed a transaction with it. */
  confirmed?: boolean
  result: Exclude<ApproveResult, { type: 'authorization' | 'presentation_required' }>
  onClose: () => void
}) {
  const { verifier, confirmed = false, result, onClose } = props
  const redirectUri = result.type === 'presentation' ? result.redirectUri : undefined
  const deferred = result.type === 'offer' ? result.deferred : []
  const waiting = result.type === 'offer' && result.credentials.length === 0
  const issued = result.type === 'offer' ? result.response : undefined
  const { mistake } = result
  useEffect(() => {
    if (issued) answerExtensionRequest(issued)
  }, [issued])

  return (
    <Sheet
      title={waiting ? 'Requested' : result.type === 'offer' ? 'Added' : confirmed ? 'Confirmed' : 'Shared'}
      onClose={onClose}
      footer={
        <div className="flex gap-3">
          {redirectUri ? (
            <>
              <Button variant="secondary" onClick={onClose}>
                Done
              </Button>
              <LinkButton href={redirectUri}>Continue</LinkButton>
            </>
          ) : (
            <Button onClick={onClose}>Done</Button>
          )}
        </div>
      }
    >
      <div className="flex flex-col items-center gap-4 py-6 text-center" role="status">
        {mistake ? (
          <MistakeOutcome mistake={mistake} party={verifier} />
        ) : (
          <span className="grid size-20 animate-pop place-items-center rounded-full bg-good text-on-good">
            {waiting ? <Clock size={40} strokeWidth={2.5} /> : <Check size={40} strokeWidth={2.5} />}
          </span>
        )}
        <p className="text-balance text-lg">{resultMessage(result, verifier, confirmed)}</p>
        {!waiting && deferred.length > 0 && <p className="text-balance text-muted">{deferredMessage(deferred)}</p>}
      </div>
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
