import { metrics } from '@opentelemetry/api'
import { readMonitoringMetrics, readRepositoryFourEyesMetrics } from '~/db/monitoring-metrics.server'
import { logger } from './logger.server'

const REFRESH_INTERVAL_MS = 5 * 60 * 1000
const REPOSITORY_APPROVAL_REFRESH_INTERVAL_MS = 30 * 60 * 1000

function startSnapshotRefresh<T>(read: () => Promise<T>, interval: number, errorMessage: string) {
  let snapshot: { value: T; timestamp: number } | undefined

  async function refresh(): Promise<void> {
    try {
      const value = await read()
      snapshot = { value, timestamp: Math.floor(Date.now() / 1000) }
    } catch (error) {
      logger.warn(errorMessage, { error })
    } finally {
      setTimeout(refresh, interval).unref()
    }
  }

  void refresh()
  return () => snapshot
}

export function startMonitoringMetrics(): void {
  const meter = metrics.getMeter('deployment-audit')
  const monitoredApplications = meter.createObservableGauge('nda_monitored_applications', {
    description: 'Active monitored Nais applications, counted per team, environment and application',
  })
  const registeredDeployments = meter.createObservableGauge('nda_registered_deployments', {
    description: 'All deployments currently registered in NDA, counted once per deployment',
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
  const deploymentsInAuditPeriod = meter.createObservableGauge('nda_deployments_in_audit_period', {
    description: 'Deployments in the same audit period as the key-result link count',
  })
  const appDeploymentsWithoutFourEyes = meter.createObservableGauge('nda_app_deployments_without_four_eyes', {
    description: 'Deployments in the audit period with a confirmed lack of current approval in the application view',
  })
  const appDeploymentsWithResolvedFourEyes = meter.createObservableGauge(
    'nda_app_deployments_with_resolved_four_eyes',
    { description: 'Deployments in the application audit period with approval or a confirmed lack of approval' },
  )
  const repositoryDeploymentsWithoutFourEyes = meter.createObservableGauge(
    'nda_repository_deployments_without_four_eyes',
    { description: 'Deployments in the audit period with uncovered commits in the repository view' },
  )
  const repositoryDeploymentsWithResolvedFourEyes = meter.createObservableGauge(
    'nda_repository_deployments_with_resolved_four_eyes',
    { description: 'Deployments in the repository audit period with an approved or unapproved code delivery' },
  )
  const refreshedTimestamp = meter.createObservableGauge('nda_monitoring_snapshot_timestamp_seconds', {
    description: 'Unix timestamp of the last successful monitoring snapshot',
  })
  const repositoryApprovalTimestamp = meter.createObservableGauge(
    'nda_repository_four_eyes_snapshot_timestamp_seconds',
    {
      description: 'Unix timestamp of the last successful repository approval count',
    },
  )
  const getSnapshot = startSnapshotRefresh(
    readMonitoringMetrics,
    REFRESH_INTERVAL_MS,
    'Failed to refresh monitoring metrics',
  )
  const getRepositoryApprovalSnapshot = startSnapshotRefresh(
    readRepositoryFourEyesMetrics,
    REPOSITORY_APPROVAL_REFRESH_INTERVAL_MS,
    'Failed to refresh repository four-eyes metrics',
  )

  meter.addBatchObservableCallback(
    (result) => {
      const snapshot = getSnapshot()
      if (snapshot) {
        const { value: counts, timestamp } = snapshot
        result.observe(monitoredApplications, counts.monitoredApplications)
        result.observe(registeredDeployments, counts.registeredDeployments)
        result.observe(repositoryCodeDeliveries, counts.repositoryCodeDeliveries)
        result.observe(repositorySnapshotsCompleted, counts.repositorySnapshotsCompleted)
        result.observe(repositorySnapshotsPermanentlyFailed, counts.repositorySnapshotsPermanentlyFailed)
        result.observe(repositoryDeploymentsWithoutCodeDelivery, counts.repositoryDeploymentsWithoutCodeDelivery)
        result.observe(deploymentsWithoutKeyResult, counts.deploymentsWithoutKeyResult)
        result.observe(deploymentsInAuditPeriod, counts.deploymentsInAuditPeriod)
        result.observe(appDeploymentsWithoutFourEyes, counts.appDeploymentsWithoutFourEyes)
        result.observe(appDeploymentsWithResolvedFourEyes, counts.appDeploymentsWithResolvedFourEyes)
        result.observe(refreshedTimestamp, timestamp)
      }
      const repositoryApproval = getRepositoryApprovalSnapshot()
      if (repositoryApproval) {
        result.observe(repositoryDeploymentsWithoutFourEyes, repositoryApproval.value.withoutFourEyes)
        result.observe(repositoryDeploymentsWithResolvedFourEyes, repositoryApproval.value.withResolvedFourEyes)
        result.observe(repositoryApprovalTimestamp, repositoryApproval.timestamp)
      }
    },
    [
      monitoredApplications,
      registeredDeployments,
      repositoryCodeDeliveries,
      repositorySnapshotsCompleted,
      repositorySnapshotsPermanentlyFailed,
      repositoryDeploymentsWithoutCodeDelivery,
      deploymentsWithoutKeyResult,
      deploymentsInAuditPeriod,
      appDeploymentsWithoutFourEyes,
      appDeploymentsWithResolvedFourEyes,
      refreshedTimestamp,
      repositoryDeploymentsWithoutFourEyes,
      repositoryDeploymentsWithResolvedFourEyes,
      repositoryApprovalTimestamp,
    ],
  )
}
