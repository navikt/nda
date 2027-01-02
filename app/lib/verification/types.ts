import type { CheckRun } from '~/lib/github'
import type { WorkflowTriggerConfig } from '~/lib/github/git.server'

export const CURRENT_SCHEMA_VERSION = 5

export class DeploymentCommitNotFoundError extends Error {}

export function assertNever(value: never, message?: string): never {
  throw new Error(message ?? `Unhandled value: ${JSON.stringify(value)}`)
}

export const IMPLICIT_APPROVAL_MODES = ['off', 'dependabot_only', 'all'] as const
export type ImplicitApprovalMode = (typeof IMPLICIT_APPROVAL_MODES)[number]

const _IMPLICIT_APPROVAL_MODE_LABELS: Record<ImplicitApprovalMode, string> = {
  off: 'Av',
  dependabot_only: 'Kun Dependabot',
  all: 'Alle PRer',
}
export const IMPLICIT_APPROVAL_MODE_LABELS = _IMPLICIT_APPROVAL_MODE_LABELS

const _IMPLICIT_APPROVAL_MODE_DESCRIPTIONS: Record<ImplicitApprovalMode, string> = {
  off: 'Ingen implisitt godkjenning - krever eksplisitt review-godkjenning',
  dependabot_only: 'Dependabot-PRer med kun Dependabot-commits godkjennes når merget av annen bruker',
  all: 'PRer godkjennes når merger er forskjellig fra PR-forfatter og siste commit-forfatter',
}
export const IMPLICIT_APPROVAL_MODE_DESCRIPTIONS = _IMPLICIT_APPROVAL_MODE_DESCRIPTIONS

export function isImplicitApprovalMode(value: string): value is ImplicitApprovalMode {
  return IMPLICIT_APPROVAL_MODES.includes(value as ImplicitApprovalMode)
}

const VERIFICATION_STATUSES = [
  'approved',
  'implicitly_approved',
  'unverified_commits',
  'pending_baseline',
  'no_changes',
  'verified_via_sibling',
  'manually_approved',
  'unauthorized_repository',
  'unauthorized_branch',
  'legacy',
  'error',
  'pending_sibling_resolution',
] as const
type VerificationStatus = (typeof VERIFICATION_STATUSES)[number]

const _VERIFICATION_STATUS_LABELS: Record<VerificationStatus, string> = {
  approved: 'Godkjent',
  implicitly_approved: 'Implisitt godkjent',
  unverified_commits: 'Ikke godkjent',
  pending_baseline: 'Første deployment - venter',
  no_changes: 'Ingen endringer',
  verified_via_sibling: 'Verifisert via søskenapplikasjon',
  manually_approved: 'Manuelt godkjent',
  unauthorized_repository: 'Ikke godkjent repo',
  unauthorized_branch: 'Ikke på godkjent branch',
  legacy: 'Legacy',
  error: 'Feil',
  pending_sibling_resolution: 'Venter på søskenapplikasjon',
}

const REPOSITORY_STATUSES = ['active', 'historical', 'pending_approval', 'unknown'] as const
export type RepositoryStatus = (typeof REPOSITORY_STATUSES)[number]

const UNVERIFIED_REASONS = [
  'no_pr',
  'no_approved_reviews',
  'approval_before_last_commit',
  'self_approval',
  'pr_not_approved',
  'unlinked_commit_author',
] as const
export type UnverifiedReason = (typeof UNVERIFIED_REASONS)[number]

const _UNVERIFIED_REASON_LABELS: Record<UnverifiedReason, string> = {
  no_pr: 'Ingen PR funnet',
  no_approved_reviews: 'Ingen godkjent review',
  approval_before_last_commit: 'Godkjenning før siste commit',
  self_approval: 'Selvgodkjenning',
  pr_not_approved: 'PR ikke godkjent',
  unlinked_commit_author: 'Siste commit har ukjent forfatter-identitet',
}
export const UNVERIFIED_REASON_LABELS = _UNVERIFIED_REASON_LABELS

export const UNVERIFIED_REASON_DESCRIPTIONS: Record<UnverifiedReason, string> = {
  no_pr: 'Committen ble pushet direkte til main uten en pull request.',
  no_approved_reviews: 'Pull requesten har ingen godkjent code review.',
  approval_before_last_commit:
    'Pull requesten ble godkjent, men det ble pushet nye commits etter godkjenningen. Endringene i de siste committene er ikke sett av en annen person.',
  self_approval:
    'Godkjenningen kom fra samme person som skrev siste commit i pull requesten. En selvgodkjenning teller ikke som fire-øyne-kontroll, uansett tidspunkt.',
  pr_not_approved: 'Pull requesten er ikke godkjent.',
  unlinked_commit_author:
    'Forfatteren av siste commit er ikke koblet til en verifisert GitHub-konto, så det er ikke mulig å bekrefte at godkjenneren er en annen person.',
}

const APPROVAL_METHODS = [
  'pr_review',
  'implicit',
  'base_merge',
  'no_changes',
  'verified_via_sibling',
  'pending_baseline',
] as const
type ApprovalMethod = (typeof APPROVAL_METHODS)[number] | null

export type PrDataType = 'metadata' | 'reviews' | 'commits' | 'comments' | 'checks'

export type PrRawDataType = 'pr' | 'reviews' | 'commits' | 'comments' | 'review_comments'

export type CommitDataType = 'metadata' | 'status' | 'checks' | 'prs'

interface SnapshotBase {
  id: number
  schemaVersion: number
  fetchedAt: Date
  source: 'github' | 'cached'
  githubAvailable: boolean
}

export interface PrSnapshot extends SnapshotBase {
  owner: string
  repo: string
  prNumber: number
  dataType: PrDataType
  data: unknown
}

export interface PrRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  prNumber: number
  dataType: PrRawDataType
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  data: unknown
}

export interface CommitSnapshot extends SnapshotBase {
  owner: string
  repo: string
  sha: string
  dataType: CommitDataType
  data: unknown
}

export interface CompareSnapshot extends SnapshotBase {
  owner: string
  repo: string
  baseSha: string
  headSha: string
  data: CompareData
}

export interface CompareRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  baseSha: string
  headSha: string
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  data: unknown
}

export interface ChecksRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  sha: string
  checkSuiteId: number | null
  isDefinitive: boolean
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  data: unknown
}

export interface WorkflowRunRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  runId: number
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  data: unknown
}

export interface CommitRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  sha: string
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  data: unknown
}

export interface CommitAssociatedPrsRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  sha: string
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  paginationComplete: boolean
  data: unknown
}

export interface PrWindowRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  prNumber: number
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  data: unknown
}

export interface CheckAnnotationsRawSnapshot {
  id: number
  owner: string
  repo: string
  githubRepoId: number
  checkRunId: number
  apiVersion: string
  apiDeprecatedAt: string | null
  apiSunsetAt: string | null
  fetchedAt: Date
  data: unknown
}

export interface CompareSummary {
  status: string
  aheadBy: number
  behindBy: number
  totalCommits: number
  changedFiles: number
  noDiffDetected: boolean
}

export interface CompareData {
  compare: CompareSummary
  commits: Array<{
    sha: string
    message: string
    authorUsername: string
    authorDate: string
    committerDate: string
    parentShas: string[]
    isMergeCommit: boolean
    htmlUrl: string
  }>
}

export interface PrMetadata {
  number: number
  title: string
  body: string | null
  state: 'open' | 'closed'
  merged: boolean
  draft: boolean
  createdAt: string
  updatedAt: string
  mergedAt: string | null
  closedAt: string | null
  baseBranch: string
  baseSha: string
  headBranch: string
  headSha: string
  mergeCommitSha: string | null
  author: {
    username: string
    avatarUrl?: string
  }
  mergedBy: {
    username: string
    avatarUrl?: string
  } | null
  labels: string[]
  commitsCount: number
  changedFiles: number
  additions: number
  deletions: number
  commentsCount?: number
  reviewCommentsCount?: number
  locked?: boolean
  mergeable?: boolean | null
  mergeableState?: string | null
  rebaseable?: boolean | null
  maintainerCanModify?: boolean
  autoMerge?: {
    enabledBy: string
    mergeMethod: string
  } | null
  merger?: {
    username: string
    avatarUrl?: string
  } | null
  assignees?: Array<{
    username: string
    avatarUrl?: string
  }>
  requestedReviewers?: Array<{
    username: string
    avatarUrl?: string
  }>
  requestedTeams?: Array<{
    name: string
    slug: string
  }>
  milestone?: {
    title: string
    number: number
    state: string
  } | null
  checksPassed?: boolean | null
}

export interface PrReview {
  id: number
  username: string
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'PENDING' | 'DISMISSED'
  submittedAt: string
  body: string | null
  commitId?: string | null
}

export interface PrCommit {
  sha: string
  message: string
  authorUsername: string
  authorLogin: string | null
  authorDate: string
  committerDate: string
  isMergeCommit: boolean
  parentShas: string[]
}

export interface PrComment {
  id: number
  username: string
  body: string
  createdAt: string
  updatedAt: string
}

export interface PrChecks {
  conclusion: 'success' | 'failure' | 'neutral' | 'cancelled' | 'timed_out' | 'action_required' | null
  checkRuns: Array<{
    id: number
    name: string
    status: 'queued' | 'in_progress' | 'completed'
    conclusion: string | null
    startedAt: string | null
    completedAt: string | null
    htmlUrl?: string | null
    headSha?: string
    detailsUrl?: string | null
    externalId?: string | null
    checkSuiteId?: number | null
    app?: {
      name: string
      slug: string | null
    } | null
    output?: {
      title: string | null
      summary: string | null
      text: string | null
      annotationsCount: number
    } | null
  }>
  statuses: Array<{
    context: string
    state: 'pending' | 'success' | 'failure' | 'error'
    description: string | null
    targetUrl: string | null
  }>
}

export interface VerificationInput {
  deploymentId: number
  commitSha: string
  repository: string
  githubRepoId?: string | null
  environmentName: string
  baseBranch: string

  repositoryStatus: RepositoryStatus

  commitOnBaseBranch: boolean | null

  detectedBranchName?: string

  detectedTitle?: string
  auditStartYear: number | null
  implicitApprovalSettings: ImplicitApprovalSettings

  // monitored_app_id of the app this deployment belongs to. Used together with
  // previousDeployment.monitoredAppId to detect when the "previous deployment" for an
  // identical-commit comparison actually belongs to a sibling app in the same monorepo
  // (verified_via_sibling), rather than this app's own deployment history (no_changes).
  monitoredAppId?: number

  previousDeployment: {
    id: number
    commitSha: string
    createdAt: string
    monitoredAppId?: number
    // The candidate's own four_eyes_status at the time it was found. Required to gate
    // verified_via_sibling: a sibling deployment must itself have been actually approved
    // before its resolution is trusted for a different app (otherwise a pending/error/
    // unverified sibling could rubber-stamp this deployment, and propagation could then
    // rubber-stamp the sibling right back).
    fourEyesStatus?: string
  } | null

  previousDeploymentLookupFailed?: boolean
  previousDeploymentRateLimited?: boolean
  previousDeploymentAncestryLookupFailed?: boolean
  automaticPreviousDeploymentId?: number | null

  deployedPr: {
    number: number
    url: string
    metadata: PrMetadata
    reviews: PrReview[]
    commits: PrCommit[]
  } | null

  commitsBetween: Array<{
    sha: string
    message: string
    authorUsername: string
    authorDate: string
    isMergeCommit: boolean
    parentShas: string[]
    htmlUrl: string
    pr: {
      number: number
      title: string
      url: string
      reviews: PrReview[]
      commits: PrCommit[]
      baseBranch: string
      mergedBy?: string | null
      prCreator?: string
      rebaseMatched?: boolean
    } | null
    mismatchedBaseBranches?: string[]
    mismatchedPrNumbers?: number[]
  }>

  compareSummary: CompareSummary | null

  dataFreshness: {
    deployedPrFetchedAt: Date | null
    commitsFetchedAt: Date | null
    schemaVersion: number
    prDerivedFromRaw?: boolean
    compareDerivedFromRaw?: boolean
  }

  compareFailed?: boolean
  compareTreeLookupFailed?: boolean

  nearbyApprovedDeployWithSameCommit?: {
    deploymentId: number
    status: string
  }

  nearbyApprovedDeploy?: {
    deploymentId: number
    commitSha: string
    status: string
  }

  branchMismatch?: {
    expectedBranch: string
    detectedBranches: string[]
    prNumbers: number[]
  }

  workflowTrigger?: WorkflowTriggerConfig

  commitChecks?: {
    checked_sha: string
    checks_passed: boolean | null
    checks: CheckRun[]
  }
  commitChecksAttempted?: boolean
}

export interface ImplicitApprovalSettings {
  mode: ImplicitApprovalMode
}

interface VerificationComparisonRange {
  baseSha: string
  headSha: string
}

export type CommitCoauthorLookup = {
  githubRepoId: string
  repository: string
} & ({ shas: string[] } | { comparisonRange: VerificationComparisonRange })

export interface StoredVerificationResult extends VerificationResult {
  coauthorLookup?: CommitCoauthorLookup
  siblingSource?: {
    deploymentId: number
    monitoredAppId: number | null
    status: string | null
  } | null
  comparisonRange: VerificationComparisonRange | null
  comparisonCommitHeadSha: string
  comparisonCommitShas: string[]
}

export interface VerificationResult {
  hasFourEyes: boolean
  status: VerificationStatus

  deployedPr: {
    number: number
    url: string
    title: string
    author: string
  } | null

  unverifiedCommits: UnverifiedCommit[]

  approvalDetails: {
    method: ApprovalMethod
    approvers: string[]
    reason: string
  }

  verifiedAt: Date
  schemaVersion: number

  branchMismatch?: {
    expectedBranch: string
    detectedBranches: string[]
    prNumbers: number[]
  }

  detectedBranchName?: string

  detectedTitle?: string

  workflowTrigger?: WorkflowTriggerConfig

  commitChecks?: {
    checked_sha: string
    checks_passed: boolean | null
    checks: CheckRun[]
  }
  commitChecksAttempted?: boolean
}

export interface UnverifiedCommit {
  sha: string
  message: string
  author: string
  date: string
  htmlUrl: string
  prNumber: number | null
  reason: UnverifiedReason
}
