import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  archiveChecksForNewDeployments,
  cleanupOldSnapshots,
  withSyncClient,
  getAllMonitoredApplications,
  getNaisHistoryRoundStart,
  advanceNaisHistoryWatermark,
  cleanupOldSyncJobs,
  naisHistoryLockKey,
  repositoryAssessmentLockKey,
  syncRepositoryCodeDeliveryAssessmentSnapshots,
  syncRepositoryCodeDeliveries,
  reverifyPendingChecks,
  verifyDeploymentsFourEyes,
  cacheCheckLogsWithLock,
  syncNaisApplyActivityFromNais,
  syncNewDeploymentsFromNais,
  withSyncLock,
  loggerError,
} = vi.hoisted(() => ({
  archiveChecksForNewDeployments: vi.fn(),
  cleanupOldSnapshots: vi.fn(),
  withSyncClient: vi.fn(),
  getAllMonitoredApplications: vi.fn(),
  getNaisHistoryRoundStart: vi.fn(),
  advanceNaisHistoryWatermark: vi.fn(),
  cleanupOldSyncJobs: vi.fn(),
  naisHistoryLockKey: 839_201_475,
  repositoryAssessmentLockKey: 839_201_473,
  syncRepositoryCodeDeliveryAssessmentSnapshots: vi.fn(),
  syncRepositoryCodeDeliveries: vi.fn(),
  reverifyPendingChecks: vi.fn(),
  verifyDeploymentsFourEyes: vi.fn(),
  cacheCheckLogsWithLock: vi.fn(),
  syncNaisApplyActivityFromNais: vi.fn(),
  syncNewDeploymentsFromNais: vi.fn(),
  withSyncLock: vi.fn(),
  loggerError: vi.fn(),
}))

vi.mock('~/db/connection.server', () => ({
  withSyncClient,
  NAIS_HISTORY_SYNC_ADVISORY_LOCK_KEY: naisHistoryLockKey,
  REPOSITORY_ASSESSMENT_SYNC_ADVISORY_LOCK_KEY: repositoryAssessmentLockKey,
}))
vi.mock('~/db/sibling-verification.server', () => ({
  getBlockingSiblingCandidates: vi.fn().mockResolvedValue([]),
  deferSiblingWork: vi.fn().mockResolvedValue(true),
}))
vi.mock('~/lib/verification/sibling-retry.server', () => ({
  siblingDeferUntil: vi.fn().mockReturnValue(new Date()),
}))
vi.mock('~/db/github-data.server', () => ({ cleanupOldSnapshots }))
vi.mock('~/db/monitored-applications.server', () => ({ getAllMonitoredApplications }))
vi.mock('~/db/nais-history-watermark.server', () => ({ advanceNaisHistoryWatermark, getNaisHistoryRoundStart }))
vi.mock('~/db/sync-jobs.server', () => ({ cleanupOldSyncJobs, SYNC_INTERVAL_MS: 1000 }))
vi.mock('~/lib/logger.server', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: loggerError },
}))
vi.mock('../code-delivery-sync.server', () => ({
  syncRepositoryCodeDeliveries,
  syncRepositoryCodeDeliveryAssessmentSnapshots,
}))
vi.mock('../deployment-checks-archive.server', () => ({ archiveChecksForNewDeployments }))
vi.mock('../github-verify.server', () => ({
  CHECKS_REVERIFY_LIMIT_PER_APP: 10,
  reverifyPendingChecks,
  verifyDeploymentsFourEyes,
}))
vi.mock('../log-cache-job.server', () => ({ cacheCheckLogsWithLock }))
vi.mock('../nais-sync.server', () => ({ syncNaisApplyActivityFromNais, syncNewDeploymentsFromNais }))
vi.mock('../with-sync-lock.server', () => ({ withSyncLock }))
vi.mock('~/lib/slack/client.server', () => ({ sendPendingDeployNotifications: vi.fn().mockResolvedValue(0) }))

import { deferSiblingWork, getBlockingSiblingCandidates } from '~/db/sibling-verification.server'
import { runNaisHistorySync, runPeriodicSync, startPeriodicSync, syncNewDeploymentsWithLock } from '../scheduler.server'

afterEach(() => {
  if (vi.isFakeTimers()) vi.clearAllTimers()
  vi.useRealTimers()
})

describe('syncNewDeploymentsWithLock', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getBlockingSiblingCandidates).mockResolvedValue([])
    vi.mocked(withSyncClient).mockImplementation(async (run) => run())
    vi.mocked(withSyncLock).mockImplementation(async (_type, _appId, _options, run) => ({
      success: true,
      result: await run(),
    }))
    vi.mocked(syncNewDeploymentsFromNais).mockResolvedValue({
      newCount: 2,
      alertsCreated: 0,
      stoppedEarly: false,
    })
    vi.mocked(syncNaisApplyActivityFromNais).mockResolvedValue(3)
    vi.mocked(getAllMonitoredApplications).mockResolvedValue([])
    vi.mocked(cleanupOldSyncJobs).mockResolvedValue(0)
    vi.mocked(cleanupOldSnapshots).mockResolvedValue({ counts: {}, truncated: false })
    vi.mocked(syncRepositoryCodeDeliveries).mockResolvedValue(undefined)
    vi.mocked(verifyDeploymentsFourEyes).mockResolvedValue({ verified: 0, failed: 0, skipped: 0, remaining: 0 })
    vi.mocked(reverifyPendingChecks).mockResolvedValue({ fetched: 0, errors: 0 })
    vi.mocked(cacheCheckLogsWithLock).mockResolvedValue({ cached: 0 })
  })

  it('runs legacy and Apply synchronization sequentially', async () => {
    const order: string[] = []
    vi.mocked(syncNewDeploymentsFromNais).mockImplementation(async () => {
      order.push('legacy')
      return { newCount: 2, alertsCreated: 0, stoppedEarly: false }
    })
    vi.mocked(syncNaisApplyActivityFromNais).mockImplementation(async () => {
      order.push('apply')
      return 3
    })

    const result = await syncNewDeploymentsWithLock(7, 'team', 'prod', 'app')

    expect(order).toEqual(['legacy', 'apply'])
    expect(result).toMatchObject({
      success: true,
      result: { newCount: 2, naisApplyActivityCount: 3 },
    })
  })

  it('attempts Apply synchronization even if legacy synchronization fails', async () => {
    const legacyError = new Error('legacy failed')
    vi.mocked(syncNewDeploymentsFromNais).mockRejectedValue(legacyError)

    await expect(syncNewDeploymentsWithLock(7, 'team', 'prod', 'app')).rejects.toBe(legacyError)

    expect(syncNaisApplyActivityFromNais).toHaveBeenCalledOnce()
  })

  it('continues with legacy results when Apply synchronization fails', async () => {
    vi.mocked(syncNaisApplyActivityFromNais).mockRejectedValue(new Error('Apply failed'))

    await expect(syncNewDeploymentsWithLock(7, 'team', 'prod', 'app')).resolves.toMatchObject({
      success: true,
      result: { newCount: 2, naisApplyActivityCount: 0 },
    })

    expect(loggerError).toHaveBeenCalledOnce()
  })

  it('advances the global watermark to the round start only after both sources finish for all apps', async () => {
    const startedAt = new Date('2026-12-29T08:00:00Z')
    getNaisHistoryRoundStart.mockResolvedValue(startedAt)
    getAllMonitoredApplications.mockResolvedValue([
      { id: 7, team_slug: 'team', environment_name: 'prod', app_name: 'app' },
      { id: 8, team_slug: 'team', environment_name: 'prod', app_name: 'other' },
    ])
    syncNaisApplyActivityFromNais.mockResolvedValue(0)
    let finishApply!: (count: number) => void
    const lastApply = new Promise<number>((resolve) => {
      finishApply = resolve
    })
    syncNaisApplyActivityFromNais.mockResolvedValueOnce(0).mockReturnValueOnce(lastApply)
    const run = runNaisHistorySync()

    await vi.waitFor(() => expect(syncNaisApplyActivityFromNais).toHaveBeenCalledWith(8))
    expect(advanceNaisHistoryWatermark).not.toHaveBeenCalled()
    finishApply(0)
    await run

    expect(withSyncClient).toHaveBeenCalledWith(expect.any(Function), naisHistoryLockKey)
    expect(advanceNaisHistoryWatermark).toHaveBeenCalledExactlyOnceWith(startedAt)
  })

  it.each(['deploy error', 'deploy missing', 'apply error', 'app locked'])(
    'does not advance the watermark after %s and still syncs the other apps',
    async (failure) => {
      getNaisHistoryRoundStart.mockResolvedValue(new Date())
      getAllMonitoredApplications.mockResolvedValue([
        { id: 7, team_slug: 'team', environment_name: 'prod', app_name: 'app' },
        { id: 8, team_slug: 'team', environment_name: 'prod', app_name: 'other' },
      ])
      if (failure === 'deploy error') syncNewDeploymentsFromNais.mockRejectedValueOnce(new Error(failure))
      if (failure === 'apply error') syncNaisApplyActivityFromNais.mockRejectedValueOnce(new Error(failure))
      if (failure === 'app locked') withSyncLock.mockResolvedValueOnce({ locked: true, success: false })
      if (failure === 'deploy missing') {
        syncNewDeploymentsFromNais.mockResolvedValueOnce({ newCount: 0, initialHistorySyncStatus: 'pending' })
      }

      await runNaisHistorySync()

      expect(advanceNaisHistoryWatermark).not.toHaveBeenCalled()
      expect(syncNaisApplyActivityFromNais).toHaveBeenCalledWith(8)
    },
  )

  it('continues verification without running Nais ingestion in the main cycle', async () => {
    vi.mocked(getAllMonitoredApplications).mockResolvedValue([
      { id: 7, team_slug: 'team', environment_name: 'prod', app_name: 'app' } as never,
    ])
    vi.useFakeTimers()

    const run = runPeriodicSync()
    await vi.runAllTimersAsync()
    await run

    expect(syncNaisApplyActivityFromNais).not.toHaveBeenCalled()
    expect(verifyDeploymentsFourEyes).toHaveBeenCalledWith({ monitored_app_id: 7, limit: 50 })
    expect(reverifyPendingChecks).toHaveBeenCalledWith(7, 10)
    expect(cacheCheckLogsWithLock).toHaveBeenCalledWith(7)
    expect(archiveChecksForNewDeployments).toHaveBeenCalledAfter(cacheCheckLogsWithLock)
    expect(archiveChecksForNewDeployments).toHaveBeenCalledBefore(cleanupOldSnapshots)
    expect(syncRepositoryCodeDeliveryAssessmentSnapshots).not.toHaveBeenCalled()
  })

  it('schedules repository assessments independently and reschedules after contention or failure', async () => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    let finishMain!: () => void
    const main = new Promise<void>((resolve) => {
      finishMain = resolve
    })
    let assessmentLockAttempts = 0
    withSyncClient.mockImplementation(async (run, lockKey) => {
      if (lockKey === undefined) return main
      if (lockKey === naisHistoryLockKey) return null
      expect(lockKey).toBe(repositoryAssessmentLockKey)
      return ++assessmentLockAttempts === 1 ? null : run()
    })
    const downloadError = new Error('download failed')
    syncRepositoryCodeDeliveryAssessmentSnapshots.mockRejectedValueOnce(downloadError).mockResolvedValue(undefined)

    try {
      startPeriodicSync()
      startPeriodicSync()
      await vi.advanceTimersByTimeAsync(10_000)

      expect(withSyncClient).toHaveBeenCalledTimes(3)
      expect(syncRepositoryCodeDeliveryAssessmentSnapshots).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(60_000)
      expect(syncRepositoryCodeDeliveryAssessmentSnapshots).toHaveBeenCalledOnce()
      expect(loggerError).toHaveBeenCalledWith(
        expect.stringContaining('assessment snapshot sync failed'),
        downloadError,
      )

      await vi.advanceTimersByTimeAsync(60_000)
      expect(syncRepositoryCodeDeliveryAssessmentSnapshots).toHaveBeenCalledTimes(2)
      expect(withSyncClient.mock.calls.filter(([, key]) => key === repositoryAssessmentLockKey)).toHaveLength(3)
    } finally {
      finishMain()
      await vi.advanceTimersByTimeAsync(0)
    }
  })

  it('selects candidates once globally and forwards them only to their app job', async () => {
    vi.mocked(getAllMonitoredApplications).mockResolvedValue([
      { id: 7, team_slug: 'team', environment_name: 'prod', app_name: 'app' } as never,
      { id: 8, team_slug: 'team', environment_name: 'prod', app_name: 'other' } as never,
    ])
    const candidate = { id: 70, monitored_app_id: 7 } as Awaited<
      ReturnType<typeof getBlockingSiblingCandidates>
    >[number]
    vi.mocked(getBlockingSiblingCandidates).mockResolvedValue([candidate])
    vi.useFakeTimers()
    const run = runPeriodicSync()
    await vi.runAllTimersAsync()
    await run
    expect(getBlockingSiblingCandidates).toHaveBeenCalledOnce()
    expect(verifyDeploymentsFourEyes).toHaveBeenCalledWith({ monitored_app_id: 7, limit: 50 }, [candidate])
    expect(verifyDeploymentsFourEyes).toHaveBeenCalledWith({ monitored_app_id: 8, limit: 50 })
  })

  it('defers selected candidates when their app verification lease is unavailable', async () => {
    vi.mocked(getAllMonitoredApplications).mockResolvedValue([
      { id: 7, team_slug: 'team', environment_name: 'prod', app_name: 'app' } as never,
    ])
    const candidate = { id: 70, monitored_app_id: 7 } as Awaited<
      ReturnType<typeof getBlockingSiblingCandidates>
    >[number]
    vi.mocked(getBlockingSiblingCandidates).mockResolvedValue([candidate])
    vi.mocked(withSyncLock).mockResolvedValue({ locked: true, success: false })
    vi.useFakeTimers()
    const run = runPeriodicSync()
    await vi.runAllTimersAsync()
    await run
    expect(deferSiblingWork).toHaveBeenCalledWith(candidate, true, expect.any(Date))
    expect(verifyDeploymentsFourEyes).not.toHaveBeenCalled()
  })
})
