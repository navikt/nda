import type { ManualReportDeployment } from '~/lib/audit-report-manual-deployments'
import { MANUAL_TRIGGER_EVENTS } from '~/lib/workflow-trigger-label'
import { AUDIT_START_YEAR_FILTER } from '../audit-start-year'
import { pool } from '../connection.server'
import { repositoryDeploymentSql } from '../repository-deployment-sql'

const manualEventsSql = MANUAL_TRIGGER_EVENTS.map((event) => `'${event}'`).join(', ')

export const MANUAL_REPORT_TRIGGER_JOIN = `
  LEFT JOIN LATERAL (
    SELECT CASE
      WHEN d.workflow_trigger_config ->> 'triggerEvent' IN (${manualEventsSql})
        THEN d.workflow_trigger_config ->> 'triggerEvent'
      WHEN latest.event IN (${manualEventsSql}) THEN latest.event
    END AS event
    FROM (SELECT regexp_match(d.trigger_url,
      '^https://github[.]com/([^/?#]+)/([^/?#]+)/actions/runs/([0-9]{1,16})(?:[/?#].*)?$', 'i') AS parts) url
    LEFT JOIN LATERAL (
      SELECT CASE WHEN count(DISTINCT linked.id) = 1 THEN min(linked.github_repo_id) END AS github_repo_id
      FROM application_repositories link
      JOIN repositories linked ON linked.github_repo_id = link.github_repo_id
      WHERE d.repository_id IS NULL
        AND link.monitored_app_id = d.monitored_app_id
        AND link.github_owner = d.detected_github_owner
        AND link.github_repo_name = d.detected_github_repo_name
        AND link.status IN ('active', 'historical')
        AND ${repositoryDeploymentSql('linked.id')}
    ) legacy ON url.parts[3] IS NOT NULL
    LEFT JOIN LATERAL (
      SELECT s.data ->> 'event' AS event
      FROM github_workflow_runs_raw_snapshots s
      WHERE s.github_repo_id = COALESCE(r.github_repo_id, legacy.github_repo_id)
        AND s.run_id = url.parts[3]::bigint
        AND s.data ->> 'id' = s.run_id::text
        AND s.data -> 'repository' ->> 'id' = s.github_repo_id::text
        AND (substring(d.trigger_url FROM '/attempts/([0-9]+)(?:[/?#]|$)') IS NULL
          OR s.data ->> 'run_attempt' = ltrim(substring(d.trigger_url FROM '/attempts/([0-9]+)(?:[/?#]|$)'), '0'))
      ORDER BY s.fetched_at DESC, s.id DESC LIMIT 1
    ) latest ON lower(url.parts[1]) = lower(d.detected_github_owner)
      AND lower(url.parts[2]) = lower(d.detected_github_repo_name)
  ) manual_trigger ON true`

export function toManualReportDeployment(row: {
  id: number
  created_at: Date
  manual_trigger_event?: string | null
  trigger_url?: string | null
}): ManualReportDeployment[] {
  if (!row.manual_trigger_event) return []
  const githubRunUrl = row.trigger_url?.match(
    /^(https:\/\/github[.]com\/[a-z0-9-]+\/[a-z0-9_.-]+\/actions\/runs\/[1-9]\d*(?:\/attempts\/[1-9]\d*)?)(?:\/job\/[1-9]\d*)?\/?(?:[?#].*)?$/i,
  )?.[1]
  return [
    {
      id: row.id,
      date: row.created_at.toISOString(),
      triggerEvent: row.manual_trigger_event,
      ...(githubRunUrl ? { githubRunUrl } : {}),
    },
  ]
}

export async function hasManualReportDeployments(appId: number, start: Date, end: Date): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM deployments d
     JOIN monitored_applications ma ON ma.id = d.monitored_app_id
     LEFT JOIN repositories r ON r.id = d.repository_id
     ${MANUAL_REPORT_TRIGGER_JOIN}
     WHERE d.monitored_app_id = $1 AND d.created_at >= $2 AND d.created_at < $3::timestamptz + interval '1 millisecond'
       AND ma.environment_name IN ('prod-fss', 'prod-gcp')
       AND ${AUDIT_START_YEAR_FILTER}
       AND manual_trigger.event IS NOT NULL
     LIMIT 1`,
    [appId, start, end],
  )
  return Boolean(rowCount)
}
