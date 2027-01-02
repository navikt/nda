import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

vi.mock('~/db/sibling-verification.server', () => ({
  wakeChangedSiblingWaiters: vi.fn().mockResolvedValue(0),
  getDueSiblingWaiters: vi.fn().mockResolvedValue([]),
  getSiblingQueueStats: vi.fn().mockResolvedValue({ waiting: 0, unavailable: 0, due: 0, oldestDueAt: null }),
  deferSiblingWork: vi.fn().mockResolvedValue(true),
}))
vi.mock('~/lib/verification/sibling-retry.server', () => ({
  runSiblingVerification: vi.fn().mockResolvedValue('unchanged'),
  siblingDeferUntil: vi.fn().mockReturnValue(new Date()),
}))

vi.mock('~/db/deployments.server', () => ({
  getAllDeployments: vi.fn(),
  getDeploymentById: vi.fn(),
  updateDeploymentFourEyes: vi.fn(),
}))
vi.mock('~/db/automatic-verification.server', () => ({
  getDueAutomaticVerifications: vi.fn(),
  recordAutomaticVerificationAttempt: vi.fn(),
}))

const { mockPoolQuery, mockRefreshCommitChecksOnly, mockGetRepositoryIdentityById, mockParseWorkflowRunUrl } =
  vi.hoisted(() => ({
    mockPoolQuery: vi.fn(),
    mockRefreshCommitChecksOnly: vi.fn(),
    mockGetRepositoryIdentityById: vi.fn(),
    mockParseWorkflowRunUrl: vi.fn(),
  }))

vi.mock('~/db/connection.server', () => ({
  pool: { query: mockPoolQuery },
}))

vi.mock('~/db/sync-jobs.server', () => ({
  isAppBlockedByRunningJob: vi.fn(async () => false),
  VERIFICATION_DIFF_CONFLICT_GROUP: ['reverify_app', 'refresh_missing_approver', 'reverify_all', 'github_verify'],
}))

vi.mock('~/lib/verification', () => ({
  runVerification: vi.fn(),
  refreshCommitChecksOnly: mockRefreshCommitChecksOnly,
}))
vi.mock('~/lib/github/git.server', () => ({
  getRepositoryIdentityById: mockGetRepositoryIdentityById,
  parseWorkflowRunUrl: mockParseWorkflowRunUrl,
}))

vi.mock('~/lib/logger.server', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getCurrentJobId: vi.fn(() => undefined),
  runWithDeploymentLogContext: vi.fn((_context, run: () => Promise<unknown>) => run()),
}))

vi.mock('~/lib/sync/goal-keyword-sync.server', () => ({
  autoLinkGoalKeywords: vi.fn(),
  autoLinkDependabotGoal: vi.fn(),
}))

vi.mock('~/lib/github', () => ({
  getGitHubRateLimitRemaining: vi.fn(() => null),
}))
vi.mock('~/lib/sync/commit-coauthor-sync.server', () => ({ syncDeploymentCoauthors: vi.fn() }))

import { getDueAutomaticVerifications, recordAutomaticVerificationAttempt } from '~/db/automatic-verification.server'
import { getAllDeployments, getDeploymentById, updateDeploymentFourEyes } from '~/db/deployments.server'
import { getAllLatestPrRawSnapshots, savePrRawSnapshotsBatch } from '~/db/github-data.server'
import {
  getDueSiblingWaiters,
  getSiblingQueueStats,
  type SiblingWork,
  wakeChangedSiblingWaiters,
} from '~/db/sibling-verification.server'
import { isAppBlockedByRunningJob } from '~/db/sync-jobs.server'
import { getGitHubRateLimitRemaining } from '~/lib/github'
import { getCurrentJobId, logger, runWithDeploymentLogContext } from '~/lib/logger.server'
import { syncDeploymentCoauthors } from '~/lib/sync/commit-coauthor-sync.server'
import { reverifyPendingChecks, verifyDeploymentsFourEyes } from '~/lib/sync/github-verify.server'
import { autoLinkDependabotGoal, autoLinkGoalKeywords } from '~/lib/sync/goal-keyword-sync.server'
import { runVerification } from '~/lib/verification'
import { runSiblingVerification } from '~/lib/verification/sibling-retry.server'
import { DeploymentCommitNotFoundError } from '~/lib/verification/types'

const mockGetAll = getAllDeployments as Mock
const mockGetById = getDeploymentById as Mock
const mockUpdateFourEyes = updateDeploymentFourEyes as Mock
const mockIsAppBlockedByRunningJob = isAppBlockedByRunningJob as Mock
const mockRunVerification = runVerification as Mock
const mockAutoLink = autoLinkGoalKeywords as Mock
const mockAutoLinkDependabot = autoLinkDependabotGoal as Mock
const mockRateLimitRemaining = getGitHubRateLimitRemaining as Mock
const mockGetCurrentJobId = getCurrentJobId as Mock

function makeDeployment(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    nais_deployment_id: 'deploy-1',
    commit_sha: 'abc123',
    four_eyes_status: 'pending',
    detected_github_owner: 'navikt',
    detected_github_repo_name: 'my-app',
    environment_name: 'prod',
    app_name: 'glad-fjord',
    team_slug: 'team-fjord',
    trigger_url: null,
    default_branch: 'main',
    monitored_app_id: 10,
    created_at: '2026-01-15T10:00:00Z',
    ...overrides,
  }
}

function makeSiblingWork(id = 10): SiblingWork {
  return {
    ...makeDeployment(),
    id,
    four_eyes_status: 'pending_sibling_resolution',
    repository_id: 1,
    verification_repository_id: 1,
    repository_code_delivery_id: 21,
    github_pr_number: null,
    deployment_source: 'nais_deployment',
    deployment_source_id: 'deploy-1',
    sibling_wait_candidate_id: 2,
    sibling_wait_basis: null,
    sibling_wait_checked_at: null,
    sibling_next_attempt_at: null,
    sibling_refresh_after: null,
    sibling_retry_count: 0,
    decision_signature: null,
  }
}

describe('verifyDeploymentsFourEyes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockPoolQuery.mockReset()
    mockRefreshCommitChecksOnly.mockReset().mockResolvedValue({})
    mockGetRepositoryIdentityById.mockReset().mockResolvedValue({
      id: 12345,
      owner: 'navikt',
      name: 'current-name',
    })
    mockParseWorkflowRunUrl.mockReset().mockImplementation((url: string | null, owner: string, repo: string) => {
      const match = url?.match(/^https:\/\/github[.]com\/([^/]+)\/([^/]+)\/actions\/runs\/([0-9]+)$/i)
      if (!match || match[1].toLowerCase() !== owner.toLowerCase() || match[2].toLowerCase() !== repo.toLowerCase()) {
        return null
      }
      return { owner: match[1], repo: match[2], runId: Number(match[3]) }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns zeros when no deployments need verification', async () => {
    mockGetAll.mockResolvedValue([])

    const promise = verifyDeploymentsFourEyes({ monitored_app_id: 1 })
    await vi.advanceTimersByTimeAsync(0)
    const result = await promise

    expect(result).toEqual({ verified: 0, failed: 0, skipped: 0, remaining: 0 })
  })

  it('keeps waiting siblings out of the ordinary limit and checks their separate queue', async () => {
    mockGetAll.mockResolvedValue([
      ...Array.from({ length: 60 }, (_, index) =>
        makeDeployment({ id: index + 10, four_eyes_status: 'pending_sibling_resolution' }),
      ),
      makeDeployment({ id: 2 }),
    ])
    mockIsAppBlockedByRunningJob.mockResolvedValue(false)
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    const run = verifyDeploymentsFourEyes({ monitored_app_id: 10, limit: 1 })
    await vi.runAllTimersAsync()
    await run
    expect(mockRunVerification).toHaveBeenCalledOnce()
    expect(wakeChangedSiblingWaiters).toHaveBeenCalledWith(10)
    expect(getDueSiblingWaiters).toHaveBeenCalledWith(10)
    expect(runSiblingVerification).not.toHaveBeenCalled()
  })

  it.each(['applied', 'unchanged', 'stale', 'deferred'] as const)(
    'counts only completed sibling attempts in the returned verified total (%s)',
    async (outcome) => {
      mockGetAll.mockResolvedValue([])
      mockIsAppBlockedByRunningJob.mockResolvedValue(false)
      mockRateLimitRemaining.mockReturnValue(null)
      vi.mocked(getDueSiblingWaiters).mockResolvedValueOnce([makeSiblingWork()])
      vi.mocked(runSiblingVerification).mockResolvedValueOnce(outcome)
      const result = await verifyDeploymentsFourEyes({ monitored_app_id: 10 })
      expect(result.verified).toBe(outcome === 'applied' || outcome === 'unchanged' ? 1 : 0)
    },
  )

  it('adds sibling attempts without reducing the separate ordinary limit', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1 }), makeDeployment({ id: 2 })])
    mockIsAppBlockedByRunningJob.mockResolvedValue(false)
    mockRateLimitRemaining.mockReturnValue(null)
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    vi.mocked(getDueSiblingWaiters).mockResolvedValueOnce([makeSiblingWork(10)])
    vi.mocked(runSiblingVerification).mockResolvedValueOnce('applied').mockResolvedValueOnce('unchanged')
    const run = verifyDeploymentsFourEyes({ monitored_app_id: 10, limit: 1 }, [makeSiblingWork(11)])
    await vi.runAllTimersAsync()
    expect(await run).toEqual({ verified: 3, failed: 0, skipped: 0, remaining: 1 })
    expect(mockRunVerification).toHaveBeenCalledOnce()
    expect(runSiblingVerification).toHaveBeenCalledTimes(2)
    expect(runWithDeploymentLogContext).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        operation: 'verify_sibling',
        sibling_verification_role: 'waiter',
        deployment_id: 10,
        deployment_url: 'https://nda.ansatt.nav.no/team/team-fjord/env/prod/app/glad-fjord/deployments/10',
        repository_code_delivery_id: 21,
      }),
      expect.any(Function),
    )
    expect(runWithDeploymentLogContext).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ operation: 'verify_sibling', sibling_verification_role: 'blocking_candidate' }),
      expect.any(Function),
    )
  })

  it('surfaces unserviceable waiters with bounded queue diagnostics and no verification calls', async () => {
    mockGetAll.mockResolvedValue([])
    vi.mocked(getSiblingQueueStats).mockResolvedValueOnce({
      waiting: 1,
      unavailable: 1,
      due: 0,
      oldestDueAt: null,
    })
    await verifyDeploymentsFourEyes({ monitored_app_id: 10 })
    expect(logger.warn).toHaveBeenCalledWith('Sibling waiters require metadata resolution or explicit admin action', {
      monitoredAppId: 10,
      unavailable: 1,
    })
    expect(logger.info).toHaveBeenCalledWith(
      'Sibling verification cycle complete',
      expect.objectContaining({
        waiting: 1,
        unavailable: 1,
        due: 0,
        oldestDueAt: null,
        dbDurationMs: expect.any(Number),
        durationMs: expect.any(Number),
      }),
    )
    expect(mockRunVerification).not.toHaveBeenCalled()
    expect(runSiblingVerification).not.toHaveBeenCalled()
  })

  it('filters to only pending and error statuses', async () => {
    mockGetAll.mockResolvedValue([
      makeDeployment({ id: 1, four_eyes_status: 'pending' }),
      makeDeployment({ id: 2, four_eyes_status: 'error' }),
      makeDeployment({ id: 3, four_eyes_status: 'direct_push' }),
      makeDeployment({ id: 4, four_eyes_status: 'unverified_commits' }),
      makeDeployment({ id: 5, four_eyes_status: 'missing' }),
    ])
    mockRunVerification.mockResolvedValue({ status: 'approved' })

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(mockRunVerification).toHaveBeenCalledTimes(2)
    expect(result.verified).toBe(2)
  })

  it('does not run full verification for unchanged deployments that are not due', async () => {
    mockGetAll.mockResolvedValue([
      makeDeployment({ id: 1, four_eyes_status: 'pending_baseline' }),
      makeDeployment({ id: 2, four_eyes_status: 'error' }),
      makeDeployment({ id: 3, four_eyes_status: 'unknown' }),
      makeDeployment({ id: 4, four_eyes_status: 'unknown', detected_github_owner: null }),
      makeDeployment({ id: 5, four_eyes_status: 'error', deployment_source: 'nais_apply', repository_id: null }),
    ])
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    vi.mocked(getDueAutomaticVerifications).mockResolvedValue(new Map([[3, { basis: 'new', retryCount: 0 }]]))
    const run = verifyDeploymentsFourEyes({ monitored_app_id: 10, automatic: true, limit: 1 })
    await vi.runAllTimersAsync()

    expect(await run).toMatchObject({ verified: 1, remaining: 0 })
    expect(getDueAutomaticVerifications).toHaveBeenCalledWith([1, 2, 3])
    expect(getDueAutomaticVerifications).toHaveBeenLastCalledWith([3], expect.objectContaining({ id: 3 }))
    expect(mockRunVerification).toHaveBeenCalledExactlyOnceWith(3, expect.any(Object))
  })

  it('records a missing deployment commit without changing its status or scheduling a timed retry', async () => {
    const status = 'pending_baseline'
    const attempt = { basis: 'unchanged', retryCount: 2 }
    mockGetAll.mockResolvedValue([makeDeployment({ four_eyes_status: status, commit_sha: 'a'.repeat(40) })])
    vi.mocked(getDueAutomaticVerifications).mockResolvedValue(new Map([[1, attempt]]))
    mockRunVerification.mockRejectedValueOnce(new DeploymentCommitNotFoundError('Missing commit'))

    const run = verifyDeploymentsFourEyes({ automatic: true })
    await vi.runAllTimersAsync()

    expect(await run).toMatchObject({ verified: 0, failed: 0, skipped: 1 })
    expect(mockRunVerification).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ skipMissingCommit: true }))
    expect(recordAutomaticVerificationAttempt).toHaveBeenCalledExactlyOnceWith(1, status, attempt, false)
    expect(mockUpdateFourEyes).not.toHaveBeenCalled()
  })

  it.each([
    { status: 'pending_baseline', input: { commitOnBaseBranch: true }, retry: false },
    { status: 'pending_baseline', input: { commitOnBaseBranch: null }, retry: true },
    { status: 'pending_baseline', input: { previousDeploymentAncestryLookupFailed: true }, retry: true },
    { status: 'error', input: { previousDeploymentLookupFailed: true, commitOnBaseBranch: null }, retry: false },
    { status: 'error', input: { previousDeploymentRateLimited: true }, retry: true },
    { status: 'error', input: { compareFailed: true }, retry: true },
    { status: 'error', input: { commitOnBaseBranch: true, compareTreeLookupFailed: true }, retry: true },
  ])('only schedules a timed retry when the attempt depends on GitHub ($input)', async ({ status, input, retry }) => {
    const attempt = { basis: 'changed', retryCount: 0 }
    mockGetAll.mockResolvedValue([makeDeployment({ four_eyes_status: status })])
    vi.mocked(getDueAutomaticVerifications).mockResolvedValue(new Map([[1, attempt]]))
    mockRunVerification.mockImplementationOnce(async (_id, { onInput }) => {
      onInput(input)
      return { status }
    })
    const run = verifyDeploymentsFourEyes({ automatic: true })
    await vi.runAllTimersAsync()
    await run

    expect(recordAutomaticVerificationAttempt).toHaveBeenCalledExactlyOnceWith(
      1,
      status,
      attempt,
      retry,
      null,
      undefined,
      'previousDeploymentRateLimited' in input ? input.previousDeploymentRateLimited : undefined,
    )
  })

  it('scopes verification logs to each deployment and its own code delivery', async () => {
    mockGetAll.mockResolvedValue([
      makeDeployment({ id: 1, repository_id: 9, repository_code_delivery_id: 21 }),
      makeDeployment({ id: 2, repository_id: 9 }),
    ])
    mockRateLimitRemaining.mockReturnValue(null)
    mockIsAppBlockedByRunningJob.mockResolvedValue(false)
    mockRunVerification.mockResolvedValue({ status: 'approved' })

    const run = verifyDeploymentsFourEyes()
    await vi.runAllTimersAsync()
    expect(await run).toMatchObject({ verified: 2 })

    expect(runWithDeploymentLogContext).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        deployment_id: 1,
        operation: 'verify_deployment',
        deployment_url: 'https://nda.ansatt.nav.no/team/team-fjord/env/prod/app/glad-fjord/deployments/1',
        repository_id: 9,
        repository_code_delivery_id: 21,
      }),
      expect.any(Function),
    )
    expect(runWithDeploymentLogContext).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ deployment_id: 2, repository_code_delivery_id: null }),
      expect.any(Function),
    )
  })

  it('tracks coauthors only for new deployments and processes lookups in ordinary sync', async () => {
    mockGetAll.mockResolvedValue([
      makeDeployment({ id: 1, commit_coauthor_usernames: [] }),
      makeDeployment({ id: 2, commit_coauthor_usernames: null }),
    ])
    mockRateLimitRemaining.mockReturnValue(null)
    mockIsAppBlockedByRunningJob.mockResolvedValue(false)
    mockGetById.mockResolvedValue(null)
    mockRunVerification.mockResolvedValue({ status: 'unverified_commits' })

    const run = verifyDeploymentsFourEyes({ monitored_app_id: 10 })
    await vi.runAllTimersAsync()
    expect(await run).toMatchObject({ verified: 2, failed: 0 })
    expect(mockRunVerification).toHaveBeenNthCalledWith(1, 1, expect.objectContaining({ trackCoauthors: true }))
    expect(mockRunVerification.mock.calls[1][1]).not.toHaveProperty('trackCoauthors')
    expect(syncDeploymentCoauthors).toHaveBeenCalledExactlyOnceWith(10)
  })

  it('skips deployments whose app or repository has a running reverify/refresh job', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, monitored_app_id: 10, four_eyes_status: 'pending' })])
    mockIsAppBlockedByRunningJob.mockResolvedValue(true)

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(mockIsAppBlockedByRunningJob).toHaveBeenCalledWith(
      10,
      ['reverify_app', 'refresh_missing_approver', 'reverify_all', 'github_verify'],
      undefined,
    )
    expect(mockRunVerification).not.toHaveBeenCalled()
    expect(result).toEqual({ verified: 0, failed: 0, skipped: 1, remaining: 0 })
  })

  it('verifies deployments when no conflicting job is running', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, monitored_app_id: 10, four_eyes_status: 'pending' })])
    mockIsAppBlockedByRunningJob.mockResolvedValue(false)
    mockRunVerification.mockResolvedValue({ status: 'approved' })

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(mockRunVerification).toHaveBeenCalledTimes(1)
    expect(result.verified).toBe(1)
  })

  it('excludes its own running github_verify job from the conflict check', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, monitored_app_id: 10, four_eyes_status: 'pending' })])
    mockGetCurrentJobId.mockReturnValue(42)
    mockIsAppBlockedByRunningJob.mockResolvedValue(false)
    mockRunVerification.mockResolvedValue({ status: 'approved' })

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    await promise

    expect(mockIsAppBlockedByRunningJob).toHaveBeenCalledWith(
      10,
      ['reverify_app', 'refresh_missing_approver', 'reverify_all', 'github_verify'],
      42,
    )
  })

  it('skips deployments already approved', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, four_eyes_status: 'approved' })])

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(0)
    const result = await promise

    expect(mockRunVerification).not.toHaveBeenCalled()
    expect(result).toEqual({ verified: 0, failed: 0, skipped: 0, remaining: 0 })
  })

  it('skips legacy four_eyes_status', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, four_eyes_status: 'legacy' })])

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(0)
    const result = await promise

    expect(mockRunVerification).not.toHaveBeenCalled()
    expect(result).toEqual({ verified: 0, failed: 0, skipped: 0, remaining: 0 })
  })

  it('sorts oldest first and applies limit', async () => {
    mockGetAll.mockResolvedValue([
      makeDeployment({ id: 3, created_at: '2026-03-01T00:00:00Z' }),
      makeDeployment({ id: 1, created_at: '2026-01-01T00:00:00Z' }),
      makeDeployment({ id: 2, created_at: '2026-02-01T00:00:00Z' }),
    ])
    mockRunVerification.mockResolvedValue({ status: 'approved' })

    const promise = verifyDeploymentsFourEyes({ limit: 2 })
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(mockRunVerification).toHaveBeenCalledTimes(2)
    const firstCall = mockRunVerification.mock.calls[0]
    expect(firstCall[0]).toBe(1)
    expect(result.verified).toBe(2)
    expect(result.remaining).toBe(1)
  })

  it('stops early when the GitHub rate limit is near exhaustion', async () => {
    mockGetAll.mockResolvedValue([
      makeDeployment({ id: 1, created_at: '2026-01-01T00:00:00Z' }),
      makeDeployment({ id: 2, created_at: '2026-02-01T00:00:00Z' }),
      makeDeployment({ id: 3, created_at: '2026-03-01T00:00:00Z' }),
    ])
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    mockRateLimitRemaining.mockReturnValue(50)

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(mockRunVerification).not.toHaveBeenCalled()
    expect(result).toEqual({ verified: 0, failed: 0, skipped: 0, remaining: 3 })

    mockRateLimitRemaining.mockReturnValue(null)
  })

  it('stops processing further deployments once a rate limit error is thrown', async () => {
    mockGetAll.mockResolvedValue([
      makeDeployment({ id: 1, created_at: '2026-01-01T00:00:00Z' }),
      makeDeployment({ id: 2, created_at: '2026-02-01T00:00:00Z' }),
      makeDeployment({ id: 3, created_at: '2026-03-01T00:00:00Z' }),
    ])
    mockRunVerification
      .mockResolvedValueOnce({ status: 'approved' })
      .mockRejectedValueOnce(new Error('API rate limit exceeded for installation'))

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(mockRunVerification).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ verified: 1, failed: 1, skipped: 0, remaining: 1 })
  })

  it('skips deployments without commit_sha', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, commit_sha: null })])

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(0)
    const result = await promise

    expect(mockRunVerification).not.toHaveBeenCalled()
    expect(result.skipped).toBe(1)
  })

  it('refreshes Apply checks with the canonical repository name from its immutable association', async () => {
    mockPoolQuery.mockResolvedValue({
      rows: [
        {
          id: 12,
          commit_sha: 'a'.repeat(40),
          deployment_source: 'nais_apply',
          github_repo_id: '12345',
          detected_github_owner: 'navikt',
          detected_github_repo_name: 'current-name',
          claim_github_owner: 'navikt',
          claim_github_repo_name: 'old-name',
          github_pr_number: 456,
          trigger_url: 'https://github.com/navikt/old-name/actions/runs/123',
          workflow_trigger_config: null,
        },
      ],
    })

    const resultPromise = reverifyPendingChecks(10)
    await vi.advanceTimersByTimeAsync(100)
    const result = await resultPromise

    expect(mockPoolQuery.mock.calls[0][0]).toContain('LEFT JOIN repositories r ON r.id = d.repository_id')
    expect(mockPoolQuery.mock.calls[0][0]).toContain(
      "(d.deployment_source != 'nais_apply' OR (d.repository_id IS NOT NULL AND r.id IS NOT NULL))",
    )
    expect(mockRefreshCommitChecksOnly).toHaveBeenCalledWith(
      12,
      'navikt',
      'current-name',
      'a'.repeat(40),
      456,
      'https://github.com/navikt/current-name/actions/runs/123',
      null,
      undefined,
      '12345',
      true,
    )
    expect(result).toEqual({ fetched: 1, errors: 0 })
  })

  it('marks refs/ SHA as legacy', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, commit_sha: 'refs/heads/main' })])
    mockUpdateFourEyes.mockResolvedValue(undefined)

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(0)
    const result = await promise

    expect(mockUpdateFourEyes).toHaveBeenCalledWith(
      1,
      {
        fourEyesStatus: 'legacy',
        githubPrNumber: null,
        githubPrUrl: null,
      },
      { changeSource: 'sync' },
    )
    expect(result.skipped).toBe(1)
  })

  it('counts skipped when verifySingleDeployment returns error status', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1 }), makeDeployment({ id: 2 })])
    mockRunVerification.mockResolvedValueOnce({ status: 'approved' }).mockResolvedValueOnce({ status: 'error' })

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(result.verified).toBe(1)
    expect(result.skipped).toBe(1)
  })

  it('counts failed when verifySingleDeployment throws', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1 })])
    mockRunVerification.mockRejectedValue(new Error('rate limit exceeded'))

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    const result = await promise

    expect(result.failed).toBe(1)
    expect(result.verified).toBe(0)
  })

  it.each([
    {
      detail: '\\u0000 cannot be converted to text.',
      reason: 'null_character',
      reviewComment: { id: 789, body: 'before\u0000after', diff_hunk: 'before\u0000after' },
      review: { 'key\u0000': 'value' },
      affected: ['review_comments', 'reviews'],
      locations: [
        { snapshot_type: 'review_comments', path: '$[1].diff_hunk', location: 'value', comment_id: 789 },
        { snapshot_type: 'reviews', path: '$[0][#0]', location: 'key' },
      ],
    },
    {
      detail: 'Unicode low surrogate must follow a high surrogate.',
      reason: 'invalid_surrogate',
      reviewComment: { body: '\uDFFF' },
      review: {},
      affected: [],
      locations: [],
    },
    {
      detail: undefined,
      reason: 'detail_missing',
      reviewComment: { id: 789, diff_hunk: 'before\u0000after' },
      review: {},
      affected: ['review_comments'],
      locations: [{ snapshot_type: 'review_comments', path: '$[1].diff_hunk', location: 'value', comment_id: 789 }],
    },
  ])('logs safe raw snapshot diagnostics for $reason without marking the deployment verified', async (testCase) => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 12 })])
    mockPoolQuery.mockRejectedValueOnce(
      Object.assign(new Error('unsupported Unicode escape sequence'), { code: '22P05', detail: testCase.detail }),
    )
    mockRunVerification.mockImplementationOnce(() =>
      savePrRawSnapshotsBatch(
        'navikt',
        'my-app',
        456,
        12345,
        { apiVersion: '2022-11-28', apiDeprecatedAt: null, apiSunsetAt: null },
        [
          { dataType: 'pr', data: { id: 321, number: 456 } },
          { dataType: 'comments', data: [{ body: '\\u0000' }] },
          { dataType: 'review_comments', data: [{ id: 788, body: 'clean' }, testCase.reviewComment] },
          { dataType: 'reviews', data: [testCase.review] },
        ],
      ),
    )

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)

    expect(await promise).toMatchObject({ verified: 0, skipped: 1 })
    expect(logger.error).toHaveBeenCalledWith('❌ Error in verifySingleDeployment for deployment 12:', {
      deployment_id: 12,
      github_repo_id: 12345,
      github_repo: 'navikt/my-app',
      pr_number: 456,
      github_pr_id: 321,
      github_pr_url: 'https://github.com/navikt/my-app/pull/456',
      sql_state: '22P05',
      unicode_rejection: testCase.reason,
      snapshot_types_with_null_character: testCase.affected,
      null_character_location_count: testCase.locations.length,
      null_character_locations: testCase.locations,
      error: 'PostgreSQL rejected a Unicode escape in a raw GitHub PR snapshot',
      stack_trace: expect.any(String),
    })
  })

  it('stores and prefers the original snapshot only when review comment text is normalized', async () => {
    const original = [{ id: 789, body: 'before\u0000after \\u0000', diff_hunk: 'unchanged' }]
    const clean = [{ id: 790, body: 'literal \\u0000' }]
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ id: 1 }, { id: 2 }] })

    await savePrRawSnapshotsBatch(
      'navikt',
      'my-app',
      456,
      12345,
      { apiVersion: '2022-11-28', apiDeprecatedAt: null, apiSunsetAt: null },
      [
        { dataType: 'review_comments', data: original },
        { dataType: 'review_comments', data: clean },
      ],
    )

    const [, parameters] = mockPoolQuery.mock.calls[0]
    const searchable = [{ id: 789, body: 'beforeafter \\u0000', diff_hunk: 'unchanged' }]
    expect(parameters.slice(8, 10)).toEqual([JSON.stringify(searchable), JSON.stringify(original)])
    expect(parameters.slice(18, 20)).toEqual([JSON.stringify(clean), null])

    mockPoolQuery.mockResolvedValueOnce({
      rows: [{ data_type: 'review_comments', data: searchable, data_original: JSON.stringify(original) }],
    })
    const snapshots = await getAllLatestPrRawSnapshots('navikt', 'my-app', 456, 12345)
    expect(snapshots.get('review_comments')?.data).toEqual(original)
  })

  it('caps logged null character locations without truncating the count or affected snapshot types', async () => {
    mockPoolQuery.mockRejectedValueOnce(
      Object.assign(new Error('unsupported Unicode escape sequence'), {
        code: '22P05',
        detail: '\\u0000 cannot be converted to text.',
      }),
    )

    await expect(
      savePrRawSnapshotsBatch(
        'navikt',
        'my-app',
        456,
        12345,
        { apiVersion: '2022-11-28', apiDeprecatedAt: null, apiSunsetAt: null },
        [
          {
            dataType: 'review_comments',
            data: Array.from({ length: 21 }, (_, index) => ({ id: index + 1, diff_hunk: 'before\u0000after' })),
          },
          { dataType: 'reviews', data: [{ body: 'before\u0000after' }] },
        ],
      ),
    ).rejects.toMatchObject({
      diagnostics: {
        snapshot_types_with_null_character: ['review_comments', 'reviews'],
        null_character_location_count: 22,
        null_character_locations: Array.from({ length: 20 }, (_, index) => ({
          snapshot_type: 'review_comments',
          path: `$[${index}].diff_hunk`,
          location: 'value',
          comment_id: index + 1,
        })),
      },
    })
  })

  it('uses default branch from deployment or falls back to main', async () => {
    mockGetAll.mockResolvedValue([makeDeployment({ id: 1, default_branch: 'master' })])
    mockRunVerification.mockResolvedValue({ status: 'approved' })

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    await promise

    const verifyCall = mockRunVerification.mock.calls[0]
    expect(verifyCall[1].baseBranch).toBe('master')
  })

  it('passes only_missing_four_eyes filter to getAllDeployments', async () => {
    mockGetAll.mockResolvedValue([])

    const promise = verifyDeploymentsFourEyes({ monitored_app_id: 42, limit: 5 })
    await vi.advanceTimersByTimeAsync(0)
    await promise

    expect(mockGetAll).toHaveBeenCalledWith(
      expect.objectContaining({
        monitored_app_id: 42,
        limit: 5,
        only_missing_four_eyes: true,
        per_page: 10000,
      }),
    )
  })

  it('re-reads deployment from DB after verification for keyword auto-linking', async () => {
    const staleDeployment = makeDeployment({
      id: 99,
      team_slug: 'my-team',
      title: null,
      github_pr_data: null,
      unverified_commits: null,
    })

    const freshDeployment = {
      ...staleDeployment,
      title: 'MP-BAU: Fjern automerge av Dependabot pull requests',
      github_pr_data: { title: 'MP-BAU: Fjern automerge av Dependabot pull requests' },
    }

    mockGetAll.mockResolvedValue([staleDeployment])
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    mockGetById.mockResolvedValue(freshDeployment)
    mockAutoLink.mockResolvedValue(1)

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    await promise

    expect(mockGetById).toHaveBeenCalledWith(99)

    expect(mockAutoLink).toHaveBeenCalledTimes(1)
    const [deploymentId, teamSlug, monitoredAppId, commitInfos] = mockAutoLink.mock.calls[0]
    expect(deploymentId).toBe(99)
    expect(teamSlug).toBe('my-team')
    expect(monitoredAppId).toBe(10)
    expect(commitInfos.some((c: { message: string }) => c.message.includes('MP-BAU'))).toBe(true)
  })

  it('does NOT auto-link if deployment has no title/PR data even after re-read', async () => {
    const deployment = makeDeployment({ id: 50, team_slug: 'team-x', title: null })

    mockGetAll.mockResolvedValue([deployment])
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    mockGetById.mockResolvedValue({ ...deployment, github_pr_data: null, unverified_commits: null })
    mockAutoLink.mockResolvedValue(0)

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    await promise

    expect(mockGetById).toHaveBeenCalledWith(50)
    expect(mockAutoLink).not.toHaveBeenCalled()
  })

  it('calls autoLinkDependabotGoal for Dependabot PR deployments', async () => {
    const deployment = makeDeployment({
      id: 77,
      team_slug: 'my-team',
      created_at: '2026-02-15T10:00:00Z',
    })

    const freshDeployment = {
      ...deployment,
      title: 'Bump axios from 1.6.0 to 1.7.0',
      github_pr_data: {
        title: 'Bump axios from 1.6.0 to 1.7.0',
        creator: { username: 'dependabot[bot]' },
      },
    }

    mockGetAll.mockResolvedValue([deployment])
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    mockGetById.mockResolvedValue(freshDeployment)
    mockAutoLink.mockResolvedValue(0)
    mockAutoLinkDependabot.mockResolvedValue(1)

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    await promise

    expect(mockAutoLinkDependabot).toHaveBeenCalledWith(77, 'my-team', 10, expect.any(Date))
  })

  it('does NOT call autoLinkDependabotGoal for non-Dependabot PRs', async () => {
    const deployment = makeDeployment({
      id: 78,
      team_slug: 'my-team',
    })

    const freshDeployment = {
      ...deployment,
      title: 'Add feature X',
      github_pr_data: {
        title: 'Add feature X',
        creator: { username: 'some-developer' },
      },
    }

    mockGetAll.mockResolvedValue([deployment])
    mockRunVerification.mockResolvedValue({ status: 'approved' })
    mockGetById.mockResolvedValue(freshDeployment)
    mockAutoLink.mockResolvedValue(0)

    const promise = verifyDeploymentsFourEyes()
    await vi.advanceTimersByTimeAsync(1000)
    await promise

    expect(mockAutoLinkDependabot).not.toHaveBeenCalled()
  })
})
