import { pool } from './connection.server'
import { REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION } from './repository-code-delivery-assessment-sync.server'

interface MonitoringMetricsSnapshot {
  monitoredApplications: number
  repositoryCodeDeliveries: number
  repositorySnapshotsCompleted: number
  repositorySnapshotsPermanentlyFailed: number
  repositoryDeploymentsWithoutCodeDelivery: number
}

export async function readMonitoringMetrics(): Promise<MonitoringMetricsSnapshot> {
  const { rows } = await pool.query<MonitoringMetricsSnapshot>(
    `SELECT
       (SELECT CAST(count(*) AS double precision) FROM monitored_applications WHERE is_active)
         AS "monitoredApplications",
       CAST(count(*) AS double precision) AS "repositoryCodeDeliveries",
       CAST(count(CASE WHEN sync.completed_at IS NOT NULL AND sync.completed_assessment_version >= $1 THEN 1 END)
         AS double precision) AS "repositorySnapshotsCompleted",
       CAST(count(CASE WHEN sync.failed_permanently
         AND (sync.completed_at IS NULL OR sync.completed_assessment_version < $1) THEN 1 END)
         AS double precision) AS "repositorySnapshotsPermanentlyFailed",
       (SELECT CAST(count(*) AS double precision) FROM deployments d
        WHERE d.repository_id IS NOT NULL AND d.repository_code_delivery_id IS NULL)
         AS "repositoryDeploymentsWithoutCodeDelivery"
     FROM repository_code_deliveries delivery
     LEFT JOIN repository_code_delivery_assessment_sync sync ON sync.delivery_id = delivery.id`,
    [REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION],
  )
  return rows[0]
}
