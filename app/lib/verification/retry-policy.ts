import type { VerificationInput, VerificationResult } from './types'

const TECHNICAL_RETRY_MINUTES = [15, 30, 60]

export type CommitChecksOutcome = 'unfinished' | 'definitive' | 'missing' | 'technical_error'

export function technicalVerificationRetryMinutes(retriesScheduled: number): number | null {
  return TECHNICAL_RETRY_MINUTES[retriesScheduled] ?? null
}

export function requiresAutomaticRetry(status: VerificationResult['status'], input: VerificationInput): boolean {
  if (status === 'error' && input.previousDeploymentLookupFailed && !input.previousDeploymentRateLimited) return false
  return (
    input.commitOnBaseBranch === null ||
    input.previousDeploymentRateLimited === true ||
    input.previousDeploymentAncestryLookupFailed === true ||
    input.compareFailed === true ||
    input.compareTreeLookupFailed === true
  )
}
