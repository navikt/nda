import { metrics } from '@opentelemetry/api'
import { readMonitoringMetrics } from '~/db/monitoring-metrics.server'
import { logger } from './logger.server'

const REFRESH_INTERVAL_MS = 5 * 60 * 1000

export function startMonitoringMetrics(): void {
  const meter = metrics.getMeter('deployment-audit')
  const monitoredApplications = meter.createObservableGauge('nda_monitored_applications', {
    description: 'Active monitored Nais applications, counted per team, environment and application',
  })
  const repositoryCodeDeliveries = meter.createObservableGauge('nda_repository_code_deliveries', {
    description: 'Registered repository code deliveries',
  })
  const repositorySnapshotsCompleted = meter.createObservableGauge('nda_repository_snapshots_completed', {
    description: 'Code deliveries with snapshot download completed for the current assessment version',
  })
  const repositorySnapshotsPermanentlyFailed = meter.createObservableGauge(
    'nda_repository_snapshots_permanently_failed',
    {
      description: 'Code deliveries without current snapshots whose download has permanently failed',
    },
  )
  const repositoryDeploymentsWithoutCodeDelivery = meter.createObservableGauge(
    'nda_repository_deployments_without_code_delivery',
    { description: 'Deployments assigned to a repository but not linked to a code delivery' },
  )
  const deploymentsWithoutKeyResult = meter.createObservableGauge('nda_deployments_without_key_result', {
    description: 'Deployments in the audit period without an active link to a key result',
  })
  const refreshedTimestamp = meter.createObservableGauge('nda_monitoring_snapshot_timestamp_seconds', {
    description: 'Unix timestamp of the last successful monitoring snapshot',
  })

  let snapshot: { counts: Awaited<ReturnType<typeof readMonitoringMetrics>>; timestamp: number } | undefined

  meter.addBatchObservableCallback(
    (result) => {
      if (!snapshot) return
      const { counts, timestamp } = snapshot
      result.observe(monitoredApplications, counts.monitoredApplications)
      result.observe(repositoryCodeDeliveries, counts.repositoryCodeDeliveries)
      result.observe(repositorySnapshotsCompleted, counts.repositorySnapshotsCompleted)
      result.observe(repositorySnapshotsPermanentlyFailed, counts.repositorySnapshotsPermanentlyFailed)
      result.observe(repositoryDeploymentsWithoutCodeDelivery, counts.repositoryDeploymentsWithoutCodeDelivery)
      result.observe(deploymentsWithoutKeyResult, counts.deploymentsWithoutKeyResult)
      result.observe(refreshedTimestamp, timestamp)
    },
    [
      monitoredApplications,
      repositoryCodeDeliveries,
      repositorySnapshotsCompleted,
      repositorySnapshotsPermanentlyFailed,
      repositoryDeploymentsWithoutCodeDelivery,
      deploymentsWithoutKeyResult,
      refreshedTimestamp,
    ],
  )

  async function refresh(): Promise<void> {
    try {
      const counts = await readMonitoringMetrics()
      snapshot = { counts, timestamp: Math.floor(Date.now() / 1000) }
    } catch (error) {
      logger.warn('Failed to refresh monitoring metrics', { error })
    } finally {
      setTimeout(refresh, REFRESH_INTERVAL_MS).unref()
    }
  }

  void refresh()
}
