import { pool } from './connection.server'
import { REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION } from './repository-code-delivery-assessment-sync.server'
import { effectiveAuditStartYearSql } from './repository-settings-sql'

interface MonitoringMetricsSnapshot {
  monitoredApplications: number
  repositoryCodeDeliveries: number
  repositorySnapshotsCompleted: number
  repositorySnapshotsPermanentlyFailed: number
  repositoryDeploymentsWithoutCodeDelivery: number
  deploymentsWithoutKeyResult: number
}

export async function readMonitoringMetrics(): Promise<MonitoringMetricsSnapshot> {
  const { rows } = await pool.query<MonitoringMetricsSnapshot>(
    `WITH app_audit_periods AS MATERIALIZED (
       SELECT ma.id, make_date(${effectiveAuditStartYearSql('ma')}, 1, 1) AS starts_at
       FROM monitored_applications ma
     )
     SELECT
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
         AS "repositoryDeploymentsWithoutCodeDelivery",
       (SELECT CAST(count(*) AS double precision)
        FROM deployments d
        JOIN app_audit_periods audit ON audit.id = d.monitored_app_id
        WHERE (audit.starts_at IS NULL OR d.created_at >= audit.starts_at)
          AND NOT EXISTS (
            SELECT 1 FROM deployment_goal_links link
            WHERE link.deployment_id = d.id AND link.is_active AND link.key_result_id IS NOT NULL
          )) AS "deploymentsWithoutKeyResult"
     FROM repository_code_deliveries delivery
     LEFT JOIN repository_code_delivery_assessment_sync sync ON sync.delivery_id = delivery.id`,
    [REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION],
  )
  return rows[0]
}
