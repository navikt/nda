import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startMonitoringMetrics } from '../monitoring-metrics.server'

const { readMonitoringMetrics, readRepositoryFourEyesMetrics, addBatchObservableCallback, warn } = vi.hoisted(() => ({
  readMonitoringMetrics: vi.fn(),
  readRepositoryFourEyesMetrics: vi.fn(),
  addBatchObservableCallback:
    vi.fn<(callback: (result: { observe: (name: string, value: number) => void }) => void) => void>(),
  warn: vi.fn(),
}))

vi.mock('~/db/monitoring-metrics.server', () => ({ readMonitoringMetrics, readRepositoryFourEyesMetrics }))
vi.mock('../logger.server', () => ({ logger: { warn } }))
vi.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: () => ({
      createObservableGauge: (name: string) => name,
      addBatchObservableCallback,
    }),
  },
}))

const counts = {
  monitoredApplications: 3,
  registeredDeployments: 17,
  repositoryCodeDeliveries: 5,
  repositorySnapshotsCompleted: 2,
  repositorySnapshotsPermanentlyFailed: 0,
  repositoryDeploymentsWithoutCodeDelivery: 7,
  deploymentsWithoutKeyResult: 11,
  deploymentsInAuditPeriod: 15,
  appDeploymentsWithoutFourEyes: 8,
  appDeploymentsWithResolvedFourEyes: 12,
}
const repositoryCounts = { withoutFourEyes: 6, withResolvedFourEyes: 10 }

function observeMetrics() {
  const observe = vi.fn()
  addBatchObservableCallback.mock.calls[0][0]({ observe })
  return observe.mock.calls
}

describe('monitoring metrics', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    readMonitoringMetrics.mockReset()
    readRepositoryFourEyesMetrics.mockReset().mockResolvedValue(repositoryCounts)
    addBatchObservableCallback.mockClear()
    warn.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('publishes no observations until the first read and serves cached counts without querying again', async () => {
    readMonitoringMetrics.mockResolvedValue(counts)
    startMonitoringMetrics()

    expect(observeMetrics()).toEqual([])
    await vi.advanceTimersByTimeAsync(0)
    expect(observeMetrics()).toEqual([
      ['nda_monitored_applications', 3],
      ['nda_registered_deployments', 17],
      ['nda_repository_code_deliveries', 5],
      ['nda_repository_snapshots_completed', 2],
      ['nda_repository_snapshots_permanently_failed', 0],
      ['nda_repository_deployments_without_code_delivery', 7],
      ['nda_deployments_without_key_result', 11],
      ['nda_deployments_in_audit_period', 15],
      ['nda_app_deployments_without_four_eyes', 8],
      ['nda_app_deployments_with_resolved_four_eyes', 12],
      ['nda_monitoring_snapshot_timestamp_seconds', Date.now() / 1000],
      ['nda_repository_deployments_without_four_eyes', 6],
      ['nda_repository_deployments_with_resolved_four_eyes', 10],
      ['nda_repository_four_eyes_snapshot_timestamp_seconds', Date.now() / 1000],
    ])
    expect(readMonitoringMetrics).toHaveBeenCalledTimes(1)
  })

  it('keeps the previous counts and timestamp on failure, then refreshes on the next interval', async () => {
    readMonitoringMetrics
      .mockResolvedValueOnce(counts)
      .mockRejectedValueOnce(new Error('Database unavailable'))
      .mockResolvedValueOnce({ ...counts, repositorySnapshotsCompleted: 4 })
    startMonitoringMetrics()
    await vi.advanceTimersByTimeAsync(0)
    const firstObservations = observeMetrics()

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(warn).toHaveBeenCalledOnce()
    expect(observeMetrics()).toEqual(firstObservations)

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(observeMetrics()).toContainEqual(['nda_repository_snapshots_completed', 4])
    expect(observeMetrics()).toContainEqual(['nda_monitoring_snapshot_timestamp_seconds', Date.now() / 1000])
  })

  it('keeps the repository count and its own timestamp on failure without stalling app metrics', async () => {
    readMonitoringMetrics.mockResolvedValue(counts)
    readRepositoryFourEyesMetrics
      .mockResolvedValueOnce(repositoryCounts)
      .mockRejectedValueOnce(new Error('Repository evidence unavailable'))
      .mockResolvedValueOnce({ withoutFourEyes: 0, withResolvedFourEyes: 11 })
    startMonitoringMetrics()
    await vi.advanceTimersByTimeAsync(0)
    const firstTimestamp = Date.now() / 1000

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    expect(warn).toHaveBeenCalledOnce()
    expect(observeMetrics()).toContainEqual(['nda_repository_deployments_without_four_eyes', 6])
    expect(observeMetrics()).toContainEqual(['nda_repository_deployments_with_resolved_four_eyes', 10])
    expect(observeMetrics()).toContainEqual(['nda_repository_four_eyes_snapshot_timestamp_seconds', firstTimestamp])
    expect(observeMetrics()).toContainEqual(['nda_monitoring_snapshot_timestamp_seconds', Date.now() / 1000])

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    expect(observeMetrics()).toContainEqual(['nda_repository_deployments_without_four_eyes', 0])
    expect(observeMetrics()).toContainEqual(['nda_repository_deployments_with_resolved_four_eyes', 11])
    expect(observeMetrics()).toContainEqual(['nda_repository_four_eyes_snapshot_timestamp_seconds', Date.now() / 1000])
  })
})
