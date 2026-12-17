import type { ManualReportDeployment } from '~/lib/audit-report-manual-deployments'
import { isApprovedStatus, isUnverifiableStatus } from '~/lib/four-eyes-status'
import { AUDIT_START_YEAR_FILTER } from '../audit-start-year'
import { pool } from '../connection.server'
import { findDeploymentIdsMissingApprover } from '../verification-diff.server'
import { MANUAL_REPORT_TRIGGER_JOIN, toManualReportDeployment } from './manual-deployments.server'

export interface AuditReadinessCheck {
  is_ready: boolean
  no_deployments: boolean
  total_deployments: number
  approved_count: number
  legacy_count: number
  unverifiable_count: number
  pending_count: number
  pending_deployments: Array<{
    id: number
    created_at: Date
    commit_sha: string | null
    deployer_username: string | null
    four_eyes_status: string
  }>
  unverifiable_deployments: Array<{
    id: number
    created_at: Date
    commit_sha: string | null
    deployer_username: string | null
    four_eyes_status: string
  }>
  missing_approver_count: number
  missing_approver_deployments: Array<{
    id: number
    created_at: Date
    commit_sha: string | null
    deployer_username: string | null
    four_eyes_status: string
  }>
  manual_trigger_count: number
  manualDeployments?: ManualReportDeployment[]
}

export async function checkAuditReadiness(
  monitoredAppId: number,
  periodStart: Date,
  periodEnd: Date,
): Promise<AuditReadinessCheck> {
  const startDate = periodStart
  const endDate = periodEnd

  const result = await pool.query<{
    id: number
    created_at: Date
    commit_sha: string | null
    deployer_username: string | null
    four_eyes_status: string
    environment_name: string
    manual_trigger_event: string | null
  }>(
    `SELECT d.id, d.created_at, d.commit_sha, d.deployer_username, d.four_eyes_status, ma.environment_name,
            manual_trigger.event AS manual_trigger_event
     FROM deployments d
     JOIN monitored_applications ma ON d.monitored_app_id = ma.id
     LEFT JOIN repositories r ON r.id = d.repository_id
     ${MANUAL_REPORT_TRIGGER_JOIN}
     WHERE d.monitored_app_id = $1
       AND d.created_at >= $2
       AND d.created_at < $3::timestamptz + interval '1 millisecond'
       AND ma.environment_name IN ('prod-fss', 'prod-gcp')
       AND ${AUDIT_START_YEAR_FILTER}
     ORDER BY d.created_at ASC, d.id ASC`,
    [monitoredAppId, startDate, endDate],
  )

  const manualTrigger = result.rows.filter((d) => d.manual_trigger_event)
  const deployments = result.rows.filter((d) => !d.manual_trigger_event)

  const approved = deployments.filter((d) => isApprovedStatus(d.four_eyes_status))
  const legacy = deployments.filter((d) => d.four_eyes_status === 'legacy')
  const unverifiable = deployments.filter((d) => isUnverifiableStatus(d.four_eyes_status))
  const pending = deployments.filter(
    (d) =>
      !isApprovedStatus(d.four_eyes_status) &&
      d.four_eyes_status !== 'legacy' &&
      !isUnverifiableStatus(d.four_eyes_status),
  )

  const approvedIds = approved.map((d) => d.id)
  let missingApprover: typeof approved = []

  if (approvedIds.length > 0) {
    const missingIds = await findDeploymentIdsMissingApprover(approvedIds)
    missingApprover = approved.filter((d) => missingIds.has(d.id))
  }

  return {
    is_ready: pending.length === 0 && unverifiable.length === 0 && missingApprover.length === 0,
    no_deployments: result.rows.length === 0,
    total_deployments: result.rows.length,
    approved_count: approved.length,
    legacy_count: legacy.length,
    unverifiable_count: unverifiable.length,
    pending_count: pending.length,
    pending_deployments: pending.slice(0, 10).map((d) => ({
      id: d.id,
      created_at: d.created_at,
      commit_sha: d.commit_sha,
      deployer_username: d.deployer_username,
      four_eyes_status: d.four_eyes_status,
    })),
    unverifiable_deployments: unverifiable.slice(0, 10).map((d) => ({
      id: d.id,
      created_at: d.created_at,
      commit_sha: d.commit_sha,
      deployer_username: d.deployer_username,
      four_eyes_status: d.four_eyes_status,
    })),
    missing_approver_count: missingApprover.length,
    missing_approver_deployments: missingApprover.slice(0, 10).map((d) => ({
      id: d.id,
      created_at: d.created_at,
      commit_sha: d.commit_sha,
      deployer_username: d.deployer_username,
      four_eyes_status: d.four_eyes_status,
    })),
    manual_trigger_count: manualTrigger.length,
    manualDeployments: manualTrigger.flatMap(toManualReportDeployment),
  }
}
