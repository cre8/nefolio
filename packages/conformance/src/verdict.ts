/** What fails although the wallet is right, or needs a person. */
export type KnownFailures = Record<
  string,
  {
    /** Only a report with this is the known failure, so that another one of the same test still shows. */
    problem: RegExp
    reason: string
  }
>

/** Why a failure is known, or `undefined` when it is not. */
export const knownReason = (known: KnownFailures, id: string, report: string): string | undefined =>
  known[id]?.problem.test(report) ? known[id].reason : undefined

/** The exit code for the verdicts of all tests. Without a test that passed nothing was tested, so that is a failure too. */
export const exitCode = (verdicts: string[]): 0 | 1 =>
  verdicts.includes('passed') && verdicts.every((verdict) => ['passed', 'known', 'skipped'].includes(verdict)) ? 0 : 1
