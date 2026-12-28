import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getDeploymentIdsAwaitingCodeDelivery = vi.fn()
const establishCodeDeliveryForDeployment = vi.fn()
const evaluateEstablishmentGrounds = vi.fn()
const backfillRepositoryCodeDeliveryAssessmentSyncQueue = vi.fn()
const claimRepositoryCodeDeliveryAssessmentSyncCandidates = vi.fn()
const deferRepositoryCodeDeliveryAssessmentSync = vi.fn()
const releaseUnstartedRepositoryCodeDeliveryAssessmentSync = vi.fn()
const markRepositoryCodeDeliveryAssessmentSyncCompleted = vi.fn()
const markRepositoryCodeDeliveryAssessmentSyncFailed = vi.fn()
const markRepositoryCodeDeliveryAssessmentSyncStarted = vi.fn()
const getGitHubRateLimitRemaining = vi.fn()
const getGitHubRequestCount = vi.fn()
const ingestRepositoryDeliveryAssessmentSnapshots = vi.fn()
const backfillWorkflowRunRepositoryIdsForCodeDeliveries = vi.fn()

vi.mock('~/db/workflow-run-repository-backfill-coverage.server', () => ({
  backfillWorkflowRunRepositoryIdsForCodeDeliveries: () => backfillWorkflowRunRepositoryIdsForCodeDeliveries(),
}))

vi.mock('~/db/repository-code-delivery-establishment.server', () => ({
  getDeploymentIdsAwaitingCodeDelivery: (...args: unknown[]) => getDeploymentIdsAwaitingCodeDelivery(...args),
  establishCodeDeliveryForDeployment: (...args: unknown[]) => establishCodeDeliveryForDeployment(...args),
}))
vi.mock('~/lib/repository-code-delivery/grounds.server', () => ({
  evaluateEstablishmentGrounds: (...args: unknown[]) => evaluateEstablishmentGrounds(...args),
}))
vi.mock('~/db/repository-code-delivery-assessment-sync.server', () => ({
  backfillRepositoryCodeDeliveryAssessmentSyncQueue: () => backfillRepositoryCodeDeliveryAssessmentSyncQueue(),
  claimRepositoryCodeDeliveryAssessmentSyncCandidates: (...args: unknown[]) =>
    claimRepositoryCodeDeliveryAssessmentSyncCandidates(...args),
  deferRepositoryCodeDeliveryAssessmentSync: (...args: unknown[]) => deferRepositoryCodeDeliveryAssessmentSync(...args),
  releaseUnstartedRepositoryCodeDeliveryAssessmentSync: (...args: unknown[]) =>
    releaseUnstartedRepositoryCodeDeliveryAssessmentSync(...args),
  markRepositoryCodeDeliveryAssessmentSyncCompleted: (...args: unknown[]) =>
    markRepositoryCodeDeliveryAssessmentSyncCompleted(...args),
  REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION: 1,
  markRepositoryCodeDeliveryAssessmentSyncFailed: (...args: unknown[]) =>
    markRepositoryCodeDeliveryAssessmentSyncFailed(...args),
  markRepositoryCodeDeliveryAssessmentSyncStarted: (...args: unknown[]) =>
    markRepositoryCodeDeliveryAssessmentSyncStarted(...args),
}))
vi.mock('~/lib/github', () => ({
  getGitHubRateLimitRemaining: () => getGitHubRateLimitRemaining(),
}))
vi.mock('~/lib/github/client.server', () => ({
  getGitHubRequestCount: () => getGitHubRequestCount(),
}))
vi.mock('~/lib/repository-code-delivery/assessment-snapshots.server', () => ({
  ingestRepositoryDeliveryAssessmentSnapshots: (...args: unknown[]) =>
    ingestRepositoryDeliveryAssessmentSnapshots(...args),
}))
vi.mock('~/lib/logger.server', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { GitHubRateLimitSafetyBufferReachedError } from '~/lib/repository-code-delivery/rate-limit.server'
import {
  CODE_DELIVERY_ASSESSMENT_SYNC_LIMIT,
  CODE_DELIVERY_SYNC_LIMIT,
  syncRepositoryCodeDeliveries,
  syncRepositoryCodeDeliveryAssessmentSnapshots,
} from '../code-delivery-sync.server'

const GROUNDS = { confirmed: true, baseSha: null, headSha: 'a'.repeat(40) }

describe('syncRepositoryCodeDeliveries', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getGitHubRateLimitRemaining.mockReturnValue(null)
    backfillWorkflowRunRepositoryIdsForCodeDeliveries.mockResolvedValue(0)
  })

  it('backfills repository IDs once before reading deployments awaiting registration', async () => {
    backfillWorkflowRunRepositoryIdsForCodeDeliveries.mockResolvedValue(1)
    getDeploymentIdsAwaitingCodeDelivery.mockImplementation(async () => {
      expect(backfillWorkflowRunRepositoryIdsForCodeDeliveries).toHaveBeenCalledTimes(1)
      return [3]
    })
    evaluateEstablishmentGrounds.mockResolvedValue(GROUNDS)
    establishCodeDeliveryForDeployment.mockResolvedValue({ outcome: 'linked', deliveryId: 1 })

    expect(await syncRepositoryCodeDeliveries()).toMatchObject({ linked: 1, failed: 0 })
  })

  it('does not register deliveries if repository backfill fails', async () => {
    backfillWorkflowRunRepositoryIdsForCodeDeliveries.mockRejectedValue(new Error('backfill failed'))

    await expect(syncRepositoryCodeDeliveries()).rejects.toThrow('backfill failed')
    expect(getDeploymentIdsAwaitingCodeDelivery).not.toHaveBeenCalled()
  })

  it('does nothing when no deployments are waiting', async () => {
    getDeploymentIdsAwaitingCodeDelivery.mockResolvedValue([])

    const counts = await syncRepositoryCodeDeliveries()

    expect(getDeploymentIdsAwaitingCodeDelivery).toHaveBeenCalledWith(CODE_DELIVERY_SYNC_LIMIT)
    expect(Object.values(counts).every((count) => count === 0)).toBe(true)
    expect(evaluateEstablishmentGrounds).not.toHaveBeenCalled()
  })

  it('defers registration when the GitHub rate-limit budget is already low', async () => {
    getGitHubRateLimitRemaining.mockReturnValue(5_000)

    await syncRepositoryCodeDeliveries()

    expect(backfillWorkflowRunRepositoryIdsForCodeDeliveries).not.toHaveBeenCalled()
    expect(getDeploymentIdsAwaitingCodeDelivery).not.toHaveBeenCalled()
  })

  it('leaves the rest of the batch queued if the GitHub rate-limit budget runs low', async () => {
    getDeploymentIdsAwaitingCodeDelivery.mockResolvedValue([3, 1])
    getGitHubRateLimitRemaining.mockReturnValue(5_001)
    evaluateEstablishmentGrounds.mockImplementation(async () => {
      getGitHubRateLimitRemaining.mockReturnValue(5_000)
      return GROUNDS
    })
    establishCodeDeliveryForDeployment.mockResolvedValue({ outcome: 'created', deliveryId: 1 })

    expect(await syncRepositoryCodeDeliveries()).toMatchObject({ created: 1, failed: 0 })
    expect(evaluateEstablishmentGrounds).toHaveBeenCalledExactlyOnceWith(3)
    expect(establishCodeDeliveryForDeployment).toHaveBeenCalledExactlyOnceWith(3, GROUNDS)
  })

  it('leaves the current deployment unmodified if GitHub lookups hit the reserve', async () => {
    getDeploymentIdsAwaitingCodeDelivery.mockResolvedValue([3, 1])
    evaluateEstablishmentGrounds.mockRejectedValue(new GitHubRateLimitSafetyBufferReachedError(5_000))

    expect(await syncRepositoryCodeDeliveries()).toMatchObject({ created: 0, unresolved: 0, failed: 0 })
    expect(evaluateEstablishmentGrounds).toHaveBeenCalledExactlyOnceWith(3)
    expect(establishCodeDeliveryForDeployment).not.toHaveBeenCalled()
  })

  it('evaluates grounds and establishes deployments in the given order', async () => {
    getDeploymentIdsAwaitingCodeDelivery.mockResolvedValue([3, 1, 2])
    evaluateEstablishmentGrounds.mockResolvedValue(GROUNDS)
    establishCodeDeliveryForDeployment.mockResolvedValue({ outcome: 'created', deliveryId: 1 })

    const counts = await syncRepositoryCodeDeliveries(10)

    expect(getDeploymentIdsAwaitingCodeDelivery).toHaveBeenCalledWith(10)
    expect(establishCodeDeliveryForDeployment.mock.calls.map((call) => call[0])).toEqual([3, 1, 2])
    expect(establishCodeDeliveryForDeployment).toHaveBeenCalledWith(3, GROUNDS)
    expect(counts.created).toBe(3)
  })

  it('counts each outcome and skips deployments without grounds', async () => {
    getDeploymentIdsAwaitingCodeDelivery.mockResolvedValue([1, 2, 3, 4])
    evaluateEstablishmentGrounds.mockResolvedValueOnce(null).mockResolvedValue(GROUNDS)
    establishCodeDeliveryForDeployment
      .mockResolvedValueOnce({ outcome: 'linked', deliveryId: 1 })
      .mockResolvedValueOnce({ outcome: 'unresolved', reason: 'ancestry_unknown' })
      .mockResolvedValueOnce({ outcome: 'stale_grounds' })

    const counts = await syncRepositoryCodeDeliveries()

    expect(counts).toMatchObject({ skipped: 1, linked: 1, unresolved: 1, stale_grounds: 1, failed: 0 })
    expect(establishCodeDeliveryForDeployment).toHaveBeenCalledTimes(3)
  })

  it('continues with the next deployment when one fails', async () => {
    getDeploymentIdsAwaitingCodeDelivery.mockResolvedValue([1, 2])
    evaluateEstablishmentGrounds.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(GROUNDS)
    establishCodeDeliveryForDeployment.mockResolvedValue({ outcome: 'created', deliveryId: 2 })

    const counts = await syncRepositoryCodeDeliveries()

    expect(counts).toMatchObject({ failed: 1, created: 1 })
    expect(establishCodeDeliveryForDeployment).toHaveBeenCalledWith(2, GROUNDS)
  })
})

describe('syncRepositoryCodeDeliveryAssessmentSnapshots', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getGitHubRateLimitRemaining.mockReturnValue(null)
    getGitHubRequestCount.mockReturnValue(0)
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValue([])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does nothing when the GitHub rate-limit safety buffer is reached', async () => {
    getGitHubRateLimitRemaining.mockReturnValue(5_000)

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(result).toMatchObject({ rateLimited: true, processed: 0 })
    expect(backfillRepositoryCodeDeliveryAssessmentSyncQueue).not.toHaveBeenCalled()
    expect(claimRepositoryCodeDeliveryAssessmentSyncCandidates).not.toHaveBeenCalled()
  })

  it('processes successive batches in order until no more deliveries are ready', async () => {
    claimRepositoryCodeDeliveryAssessmentSyncCandidates
      .mockResolvedValueOnce([{ deliveryId: 17 }, { deliveryId: 18 }])
      .mockResolvedValueOnce([{ deliveryId: 19 }])
    ingestRepositoryDeliveryAssessmentSnapshots.mockImplementation(async (deliveryId) => {
      if (deliveryId > 17) {
        expect(markRepositoryCodeDeliveryAssessmentSyncCompleted).toHaveBeenLastCalledWith(deliveryId - 1, 1)
      }
    })
    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(claimRepositoryCodeDeliveryAssessmentSyncCandidates.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [CODE_DELIVERY_ASSESSMENT_SYNC_LIMIT]),
    )
    expect(backfillRepositoryCodeDeliveryAssessmentSyncQueue).toHaveBeenCalledTimes(1)
    expect(backfillRepositoryCodeDeliveryAssessmentSyncQueue).toHaveBeenCalledBefore(
      claimRepositoryCodeDeliveryAssessmentSyncCandidates,
    )
    expect(ingestRepositoryDeliveryAssessmentSnapshots.mock.calls).toEqual([[17], [18], [19]])
    expect(result).toMatchObject({ processed: 3, completed: 3, failed: 0 })
  })

  it('releases only unstarted deliveries without scheduling retries when the time budget expires', async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValueOnce([
      { deliveryId: 17, hasPreviousCompletion: true },
      { deliveryId: 18, hasPreviousCompletion: true },
      { deliveryId: 19 },
    ])
    ingestRepositoryDeliveryAssessmentSnapshots.mockImplementation(async () => vi.advanceTimersByTime(60_000))

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(claimRepositoryCodeDeliveryAssessmentSyncCandidates).toHaveBeenCalledTimes(1)
    expect(ingestRepositoryDeliveryAssessmentSnapshots).toHaveBeenCalledExactlyOnceWith(17)
    expect(markRepositoryCodeDeliveryAssessmentSyncStarted).toHaveBeenCalledExactlyOnceWith(17)
    expect(markRepositoryCodeDeliveryAssessmentSyncStarted).toHaveBeenCalledBefore(
      ingestRepositoryDeliveryAssessmentSnapshots,
    )
    expect(releaseUnstartedRepositoryCodeDeliveryAssessmentSync).toHaveBeenCalledExactlyOnceWith([18, 19])
    expect(deferRepositoryCodeDeliveryAssessmentSync).not.toHaveBeenCalled()
    expect(markRepositoryCodeDeliveryAssessmentSyncFailed).not.toHaveBeenCalled()
    expect(result).toMatchObject({ processed: 1, completed: 1, failed: 0, rateLimited: false })
  })

  it('does not claim another batch after reaching the GitHub request budget', async () => {
    getGitHubRequestCount.mockReturnValue(1000)
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValueOnce([{ deliveryId: 17 }])
    ingestRepositoryDeliveryAssessmentSnapshots.mockImplementation(async () => {
      getGitHubRequestCount.mockReturnValue(1200)
    })

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(claimRepositoryCodeDeliveryAssessmentSyncCandidates).toHaveBeenCalledTimes(1)
    expect(deferRepositoryCodeDeliveryAssessmentSync).not.toHaveBeenCalled()
    expect(result).toMatchObject({ processed: 1, completed: 1, rateLimited: false })
  })

  it('schedules a retry when snapshot ingestion fails', async () => {
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValueOnce([{ deliveryId: 18 }])
    ingestRepositoryDeliveryAssessmentSnapshots.mockRejectedValue(new Error('GitHub unavailable'))

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(markRepositoryCodeDeliveryAssessmentSyncFailed).toHaveBeenCalledWith(18, 'GitHub unavailable')
    expect(markRepositoryCodeDeliveryAssessmentSyncCompleted).not.toHaveBeenCalled()
    expect(result).toMatchObject({ processed: 1, completed: 0, failed: 1 })
  })

  it('defers all claimed deliveries when the rate-limit buffer is reached during ingestion', async () => {
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValueOnce([{ deliveryId: 21 }, { deliveryId: 22 }])
    ingestRepositoryDeliveryAssessmentSnapshots.mockRejectedValue(new GitHubRateLimitSafetyBufferReachedError(5_000))

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(deferRepositoryCodeDeliveryAssessmentSync).toHaveBeenCalledTimes(2)
    expect(deferRepositoryCodeDeliveryAssessmentSync).toHaveBeenNthCalledWith(
      1,
      21,
      'GitHub rate limit safety buffer reached (5000 remaining)',
    )
    expect(deferRepositoryCodeDeliveryAssessmentSync).toHaveBeenNthCalledWith(
      2,
      22,
      'GitHub rate limit safety buffer reached (5000 remaining)',
    )
    expect(markRepositoryCodeDeliveryAssessmentSyncFailed).not.toHaveBeenCalled()
    expect(releaseUnstartedRepositoryCodeDeliveryAssessmentSync).not.toHaveBeenCalled()
    expect(claimRepositoryCodeDeliveryAssessmentSyncCandidates).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ rateLimited: true, failed: 0 })
  })

  it('defers only unstarted deliveries when a completed delivery reaches the rate-limit buffer', async () => {
    getGitHubRateLimitRemaining.mockReturnValue(5_001)
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValueOnce([
      { deliveryId: 21 },
      { deliveryId: 22 },
      { deliveryId: 23 },
    ])
    ingestRepositoryDeliveryAssessmentSnapshots.mockImplementation(async () => {
      getGitHubRateLimitRemaining.mockReturnValue(5_000)
    })

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(ingestRepositoryDeliveryAssessmentSnapshots).toHaveBeenCalledExactlyOnceWith(21)
    expect(markRepositoryCodeDeliveryAssessmentSyncCompleted).toHaveBeenCalledExactlyOnceWith(21, 1)
    expect(deferRepositoryCodeDeliveryAssessmentSync.mock.calls).toEqual([
      [22, 'GitHub rate limit safety buffer reached (5000 remaining)'],
      [23, 'GitHub rate limit safety buffer reached (5000 remaining)'],
    ])
    expect(releaseUnstartedRepositoryCodeDeliveryAssessmentSync).not.toHaveBeenCalled()
    expect(claimRepositoryCodeDeliveryAssessmentSyncCandidates).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ processed: 1, completed: 1, rateLimited: true, failed: 0 })
  })

  it('defers claimed deliveries when a GitHub helper swallows a rate-limit error', async () => {
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValueOnce([{ deliveryId: 24 }, { deliveryId: 25 }])
    ingestRepositoryDeliveryAssessmentSnapshots.mockImplementation(async () => {
      getGitHubRateLimitRemaining.mockReturnValue(0)
      throw new Error('GitHub compare data is unavailable')
    })

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(deferRepositoryCodeDeliveryAssessmentSync).toHaveBeenCalledTimes(2)
    expect(deferRepositoryCodeDeliveryAssessmentSync).toHaveBeenCalledWith(
      24,
      'GitHub rate limit safety buffer reached (0 remaining)',
    )
    expect(deferRepositoryCodeDeliveryAssessmentSync).toHaveBeenCalledWith(
      25,
      'GitHub rate limit safety buffer reached (0 remaining)',
    )
    expect(markRepositoryCodeDeliveryAssessmentSyncFailed).not.toHaveBeenCalled()
    expect(result).toMatchObject({ rateLimited: true, failed: 0 })
  })

  it('reports permanent failures separately from retryable failures', async () => {
    claimRepositoryCodeDeliveryAssessmentSyncCandidates.mockResolvedValueOnce([{ deliveryId: 23 }])
    ingestRepositoryDeliveryAssessmentSnapshots.mockRejectedValue(new Error('not found'))
    markRepositoryCodeDeliveryAssessmentSyncFailed.mockResolvedValue(true)

    const result = await syncRepositoryCodeDeliveryAssessmentSnapshots()

    expect(result).toMatchObject({ failed: 0, permanentlyFailed: 1 })
  })
})
