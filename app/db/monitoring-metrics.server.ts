import { chunk } from '~/lib/chunk'
import { APPROVED_STATUSES, isLegacyStatus, isUnverifiableStatus, NOT_APPROVED_STATUSES } from '~/lib/four-eyes-status'
import { pool, withTransaction } from './connection.server'
import { REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION } from './repository-code-delivery-assessment-sync.server'
import { getStoredRepositoryDeliveryAssessments } from './repository-delivery-assessments.server'
import { effectiveAuditStartYearSql } from './repository-settings-sql'

const APP_AUDIT_PERIODS = `WITH app_audit_periods AS MATERIALIZED (
  SELECT ma.id, make_date(${effectiveAuditStartYearSql('ma')}, 1, 1) AS starts_at
  FROM monitored_applications ma
)`

const DEPLOYMENT_IN_AUDIT_PERIOD = '(audit.starts_at IS NULL OR d.created_at >= audit.starts_at)'
const APP_MISSING_APPROVAL_STATUSES = NOT_APPROVED_STATUSES.filter(
  (status) => !isLegacyStatus(status) && !isUnverifiableStatus(status) && status !== 'error',
)

interface MonitoringMetricsSnapshot {
  monitoredApplications: number
  registeredDeployments: number
  repositoryCodeDeliveries: number
  repositorySnapshotsCompleted: number
  repositorySnapshotsPermanentlyFailed: number
  repositoryDeploymentsWithoutCodeDelivery: number
  deploymentsWithoutKeyResult: number
  deploymentsInAuditPeriod: number
  appDeploymentsWithoutFourEyes: number
  appDeploymentsWithResolvedFourEyes: number
}

export async function readMonitoringMetrics(): Promise<MonitoringMetricsSnapshot> {
  const { rows } = await pool.query<MonitoringMetricsSnapshot>(
    `${APP_AUDIT_PERIODS},
     audit_counts AS (
       SELECT
         CAST(count(*) AS double precision) AS "deploymentsInAuditPeriod",
         CAST(count(*) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM deployment_goal_links link
           WHERE link.deployment_id = d.id AND link.is_active AND link.key_result_id IS NOT NULL
         )) AS double precision) AS "deploymentsWithoutKeyResult",
         CAST(count(*) FILTER (WHERE d.four_eyes_status = ANY($2::text[])) AS double precision)
           AS "appDeploymentsWithoutFourEyes",
         CAST(count(*) FILTER (WHERE d.four_eyes_status = ANY($3::text[])) AS double precision)
           AS "appDeploymentsWithResolvedFourEyes"
       FROM deployments d
       JOIN app_audit_periods audit ON audit.id = d.monitored_app_id
       WHERE ${DEPLOYMENT_IN_AUDIT_PERIOD}
     )
     SELECT
       (SELECT CAST(count(*) AS double precision) FROM monitored_applications WHERE is_active)
         AS "monitoredApplications",
       (SELECT CAST(count(*) AS double precision) FROM deployments) AS "registeredDeployments",
       CAST(count(*) AS double precision) AS "repositoryCodeDeliveries",
       CAST(count(CASE WHEN sync.completed_at IS NOT NULL AND sync.completed_assessment_version >= $1 THEN 1 END)
         AS double precision) AS "repositorySnapshotsCompleted",
       CAST(count(CASE WHEN sync.failed_permanently
         AND (sync.completed_at IS NULL OR sync.completed_assessment_version < $1) THEN 1 END)
         AS double precision) AS "repositorySnapshotsPermanentlyFailed",
       (SELECT CAST(count(*) AS double precision) FROM deployments d
        WHERE d.repository_id IS NOT NULL AND d.repository_code_delivery_id IS NULL)
         AS "repositoryDeploymentsWithoutCodeDelivery",
       (SELECT "deploymentsWithoutKeyResult" FROM audit_counts),
       (SELECT "deploymentsInAuditPeriod" FROM audit_counts),
       (SELECT "appDeploymentsWithoutFourEyes" FROM audit_counts),
       (SELECT "appDeploymentsWithResolvedFourEyes" FROM audit_counts)
     FROM repository_code_deliveries delivery
     LEFT JOIN repository_code_delivery_assessment_sync sync ON sync.delivery_id = delivery.id`,
    [
      REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION,
      APP_MISSING_APPROVAL_STATUSES,
      [...APPROVED_STATUSES, ...APP_MISSING_APPROVAL_STATUSES],
    ],
  )
  return rows[0]
}

interface AssessedDeliveryCandidate {
  id: number
  repository_id: number
  base_sha: string
  head_sha: string
  deployment_count: number
}

export async function readRepositoryFourEyesMetrics() {
  const { rows } = await pool.query<AssessedDeliveryCandidate>(
    `SELECT cd.id, cd.repository_id, cd.base_sha, cd.head_sha, CAST(count(*) AS double precision) AS deployment_count
     FROM deployments d
     JOIN repositories r ON r.id = d.repository_id
     JOIN repository_code_deliveries cd ON cd.id = d.repository_code_delivery_id
       AND cd.repository_id = d.repository_id AND lower(cd.head_sha) = lower(d.commit_sha)
     WHERE d.created_at >= make_date(COALESCE(r.audit_start_year, 1), 1, 1)
       AND lower(cd.base_sha) <> lower(cd.head_sha)
     GROUP BY cd.id
     ORDER BY cd.repository_id, cd.id`,
  )
  const candidatesByRepository = new Map<number, AssessedDeliveryCandidate[]>()
  for (const candidate of rows) {
    const candidates = candidatesByRepository.get(candidate.repository_id) ?? []
    candidates.push(candidate)
    candidatesByRepository.set(candidate.repository_id, candidates)
  }

  const counts = { withoutFourEyes: 0, withResolvedFourEyes: 0 }
  for (const [repositoryId, candidates] of candidatesByRepository) {
    for (const batch of chunk(candidates, 100)) {
      const batchCounts = await withTransaction(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const { assessments } = await getStoredRepositoryDeliveryAssessments(client, repositoryId, batch)
        let withoutFourEyes = 0
        let withResolvedFourEyes = 0
        for (const delivery of batch) {
          const status = assessments.get(delivery.id)?.assessment.status
          if (status === 'not_approved') withoutFourEyes += delivery.deployment_count
          if (status === 'approved' || status === 'not_approved') withResolvedFourEyes += delivery.deployment_count
        }
        return { withoutFourEyes, withResolvedFourEyes }
      })
      counts.withoutFourEyes += batchCounts.withoutFourEyes
      counts.withResolvedFourEyes += batchCounts.withResolvedFourEyes
    }
  }
  return counts
}
