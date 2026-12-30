/** What fails although the wallet is right, or needs a person. */
export type KnownFailures = Record<
  string,
  {
    /** Tested with the log of the wallet and one problem after it. */
    problem: RegExp
    reason: string
  }
>

/** Why a failure is known, or `undefined` when it is not. Each problem has to be known, so that another one still shows. */
export function knownReason(known: KnownFailures, id: string, problems: string[], log = ''): string | undefined {
  const failure = known[id]
  if (!failure || problems.length === 0) return undefined
  return problems.every((problem) => failure.problem.test(`${log}\n${problem}`)) ? failure.reason : undefined
}

/** The exit code for the verdicts of all tests. Without a test that passed nothing was tested, so that is a failure too. */
export const exitCode = (verdicts: string[]): 0 | 1 =>
  verdicts.includes('passed') && verdicts.every((verdict) => ['passed', 'known', 'skipped'].includes(verdict)) ? 0 : 1
