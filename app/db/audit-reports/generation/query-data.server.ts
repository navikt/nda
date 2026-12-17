import type { ManualReportDeployment } from '~/lib/audit-report-manual-deployments'
import { NON_DIFFABLE_STATUSES_SQL } from '~/lib/four-eyes-status'
import { LATEST_ACTIVE_REPOSITORY_LINK_SQL } from '../../application-repositories.server'
import { AUDIT_START_YEAR_FILTER } from '../../audit-start-year'
import { pool } from '../../connection.server'
import { getDeviationsForPeriod } from '../../deviations.server'
import { MANUAL_REPORT_TRIGGER_JOIN, toManualReportDeployment } from '../manual-deployments.server'
import type { AuditDeploymentRow, AuditGoalLinkEntry } from './types'

async function resolveLinkedRepository(monitoredAppId: number): Promise<string> {
  const result = await pool.query<{ github_owner: string; github_repo_name: string }>(
    `SELECT github_owner, github_repo_name
     FROM (${LATEST_ACTIVE_REPOSITORY_LINK_SQL}) latest
     WHERE monitored_app_id = $1`,
    [monitoredAppId],
  )
  const linked = result.rows[0]
  return linked ? `${linked.github_owner}/${linked.github_repo_name}` : 'unknown'
}

export async function getAuditReportData(
  monitoredAppId: number,
  periodStart: Date,
  periodEnd: Date,
): Promise<{
  app: { app_name: string; team_slug: string; environment_name: string; test_requirement: string }
  repository: string
  deployments: AuditDeploymentRow[]
  manualDeployments?: ManualReportDeployment[]
  manual_approvals: Array<{
    deployment_id: number
    comment_text: string
    slack_link: string
    approved_by: string
    approved_at: Date
  }>
  legacy_infos: Array<{
    deployment_id: number
    registered_by: string
  }>
  baseline_approvals: Array<{
    deployment_id: number
    changed_by: string | null
    created_at: Date
  }>
  admin_resets: Array<{
    deployment_id: number
    changed_by: string | null
    created_at: Date
    details: { reason?: string } | null
  }>
  deviations: Awaited<ReturnType<typeof getDeviationsForPeriod>>
  reviewer_counts: Map<string, number>
  user_mappings: Map<string, { display_name: string | null; nav_ident: string | null; github_username: string }>
  canonical_map: Map<string, string>
  goal_links_by_deployment: Map<number, AuditGoalLinkEntry[]>
}> {
  const startDate = periodStart
  const endDate = periodEnd

  const appResult = await pool.query(
    `SELECT app_name, team_slug, environment_name, test_requirement FROM monitored_applications WHERE id = $1`,
    [monitoredAppId],
  )
  if (appResult.rows.length === 0) {
    throw new Error(`App not found: ${monitoredAppId}`)
  }
  const app = appResult.rows[0]

  const deploymentsResult = await pool.query<
    AuditDeploymentRow & { manual_trigger_event: string | null; trigger_url: string | null }
  >(
    `SELECT 
       d.id,
       manual_trigger.event AS manual_trigger_event,
       d.trigger_url,
       d.nais_deployment_id,
       d.deployment_source,
       d.deployment_source_id,
       d.title,
       d.created_at,
       d.commit_sha,
       d.deployer_username,
       d.four_eyes_status,
       d.github_pr_number,
       d.github_pr_url,
       d.detected_github_owner,
       d.detected_github_repo_name,
       ma.team_slug,
       ma.environment_name,
       ma.app_name,
       -- Extract all APPROVED reviewer usernames from JSON as array
       (
         SELECT jsonb_agg(r->>'username')
         FROM jsonb_array_elements(d.github_pr_data->'reviewers') AS r
         WHERE r->>'state' = 'APPROVED'
       ) AS approved_by_usernames,
       -- Extract PR creator/author from JSON
       d.github_pr_data->'creator'->>'username' AS pr_author,
       -- Include unverified commits JSONB for report appendix
       d.unverified_commits,
       -- Commit SHAs bundled in this delivery, from the cached GitHub compare snapshot
       COALESCE(
         (
           SELECT ARRAY(SELECT jsonb_array_elements(cmp.data->'commits')->>'sha')
           FROM github_compare_raw_snapshots cmp
           WHERE d.deployment_source = 'nais_apply'
             AND cmp.github_repo_id = r.github_repo_id
             AND cmp.base_sha = COALESCE(latest_apply_verification.comparison_base_sha, (
               SELECT prev.commit_sha
               FROM deployments prev
               WHERE prev.monitored_app_id = d.monitored_app_id
                 AND prev.environment_name = ma.environment_name
                 AND prev.created_at < d.created_at
                 AND prev.commit_sha IS NOT NULL
                 AND prev.four_eyes_status NOT IN (${NON_DIFFABLE_STATUSES_SQL})
                 AND prev.commit_sha !~ '^refs/'
               ORDER BY prev.created_at DESC
               LIMIT 1
             ))
             AND cmp.head_sha = COALESCE(latest_apply_verification.comparison_head_sha, d.commit_sha)
           ORDER BY cmp.fetched_at DESC
           LIMIT 1
         ),
         CASE
           WHEN jsonb_typeof(latest_apply_verification.comparison_commit_shas) = 'array'
           THEN ARRAY(SELECT jsonb_array_elements_text(latest_apply_verification.comparison_commit_shas))
         END,
         (
           SELECT ARRAY(SELECT jsonb_array_elements(cmp.data->'commits')->>'sha')
           FROM github_compare_snapshots cmp
           WHERE d.deployment_source != 'nais_apply'
             AND cmp.owner = d.detected_github_owner
             AND cmp.repo = d.detected_github_repo_name
             AND cmp.head_sha = d.commit_sha
             AND cmp.base_sha = (
               SELECT prev.commit_sha
               FROM deployments prev
               WHERE prev.monitored_app_id = d.monitored_app_id
                 AND prev.environment_name = ma.environment_name
                 AND prev.created_at < d.created_at
                 AND prev.commit_sha IS NOT NULL
                 AND prev.four_eyes_status NOT IN (${NON_DIFFABLE_STATUSES_SQL})
                 AND prev.commit_sha !~ '^refs/'
               ORDER BY prev.created_at DESC
               LIMIT 1
             )
           ORDER BY cmp.fetched_at DESC
           LIMIT 1
         )
       ) AS delivery_commit_shas,
       -- Commit SHAs belonging to this deployment's PR, if any (raw snapshot preferred, legacy as fallback)
       COALESCE(
         (
           SELECT ARRAY(SELECT jsonb_array_elements(pr.data)->>'sha')
           FROM github_pr_raw_snapshots pr
           WHERE pr.pr_number = d.github_pr_number
             AND pr.data_type = 'commits'
             AND (
               d.deployment_source = 'nais_apply'
               OR (pr.owner = d.detected_github_owner AND pr.repo = d.detected_github_repo_name)
             )
             AND pr.github_repo_id = CASE
               WHEN d.deployment_source = 'nais_apply' THEN r.github_repo_id
               ELSE (
                 SELECT github_repo_id
                 FROM github_pr_raw_snapshots
                 WHERE owner = d.detected_github_owner
                   AND repo = d.detected_github_repo_name
                   AND pr_number = d.github_pr_number
                 ORDER BY fetched_at DESC
                 LIMIT 1
               )
             END
           ORDER BY pr.fetched_at DESC
           LIMIT 1
         ),
         (
           SELECT ARRAY(SELECT jsonb_array_elements(pr.data)->>'sha')
           FROM github_pr_snapshots pr
           WHERE d.deployment_source != 'nais_apply'
             AND pr.owner = d.detected_github_owner
             AND pr.repo = d.detected_github_repo_name
             AND pr.pr_number = d.github_pr_number
             AND pr.data_type = 'commits'
           ORDER BY pr.fetched_at DESC
           LIMIT 1
         )
       ) AS pr_commit_shas
     FROM deployments d
     JOIN monitored_applications ma ON d.monitored_app_id = ma.id
     LEFT JOIN repositories r ON r.id = d.repository_id
     ${MANUAL_REPORT_TRIGGER_JOIN}
     LEFT JOIN LATERAL (
       SELECT CASE
                WHEN vr.result->'comparisonRange'->>'headSha' = d.commit_sha
                 AND vr.result->'comparisonRange'->>'baseSha' ~ '^[0-9a-fA-F]{40}$'
                THEN vr.result->'comparisonRange'->>'baseSha'
              END AS comparison_base_sha,
              CASE
                WHEN vr.result->'comparisonRange'->>'headSha' = d.commit_sha
                 AND vr.result->'comparisonRange'->>'baseSha' ~ '^[0-9a-fA-F]{40}$'
                THEN vr.result->'comparisonRange'->>'headSha'
              END AS comparison_head_sha,
              CASE
                WHEN vr.result->>'comparisonCommitHeadSha' = d.commit_sha
                 AND jsonb_typeof(vr.result->'comparisonCommitShas') = 'array'
                THEN vr.result->'comparisonCommitShas'
              END AS comparison_commit_shas
       FROM verification_runs vr
       WHERE vr.deployment_id = d.id
       ORDER BY vr.run_at DESC, vr.id DESC
       LIMIT 1
     ) latest_apply_verification ON d.deployment_source = 'nais_apply'
     WHERE d.monitored_app_id = $1
       AND d.created_at >= $2
       AND d.created_at < $3::timestamptz + interval '1 millisecond'
       AND ma.environment_name IN ('prod-fss', 'prod-gcp')
       AND ${AUDIT_START_YEAR_FILTER}
     ORDER BY d.created_at ASC, d.id ASC`,
    [monitoredAppId, startDate, endDate],
  )
  const manualDeployments = deploymentsResult.rows.flatMap(toManualReportDeployment)
  const deployments = deploymentsResult.rows.filter((row) => !row.manual_trigger_event)

  const repository =
    deployments.length > 0
      ? `${deployments[0].detected_github_owner}/${deployments[0].detected_github_repo_name}`
      : await resolveLinkedRepository(monitoredAppId)

  const deploymentIds = deployments.map((d) => d.id)
  let manual_approvals: Array<{
    deployment_id: number
    comment_text: string
    slack_link: string
    approved_by: string
    approved_at: Date
  }> = []

  let legacy_infos: Array<{
    deployment_id: number
    registered_by: string
  }> = []

  let baseline_approvals: Array<{
    deployment_id: number
    changed_by: string | null
    created_at: Date
  }> = []

  let admin_resets: Array<{
    deployment_id: number
    changed_by: string | null
    created_at: Date
    details: { reason?: string } | null
  }> = []

  const reviewer_counts = new Map<string, number>()

  if (deploymentIds.length > 0) {
    const approvalsResult = await pool.query(
      `SELECT deployment_id, comment_text, slack_link, approved_by, approved_at
       FROM deployment_comments
       WHERE deployment_id = ANY($1) AND comment_type = 'manual_approval' AND deleted_at IS NULL
       ORDER BY approved_at ASC`,
      [deploymentIds],
    )
    manual_approvals = approvalsResult.rows

    const legacyInfoResult = await pool.query(
      `SELECT deployment_id, registered_by
       FROM deployment_comments
       WHERE deployment_id = ANY($1) AND comment_type = 'legacy_info' AND deleted_at IS NULL`,
      [deploymentIds],
    )
    legacy_infos = legacyInfoResult.rows

    const baselineApprovalResult = await pool.query<{
      deployment_id: number
      changed_by: string | null
      created_at: Date
    }>(
      `SELECT deployment_id, changed_by, created_at
       FROM deployment_status_history
       WHERE deployment_id = ANY($1) AND change_source = 'baseline_approval'
       ORDER BY created_at ASC`,
      [deploymentIds],
    )
    baseline_approvals = baselineApprovalResult.rows

    const reviewerCountsResult = await pool.query<{ username: string; review_count: number }>(
      `SELECT 
         r->>'username' AS username,
         COUNT(*)::int AS review_count
       FROM deployments d,
       LATERAL jsonb_array_elements(d.github_pr_data->'reviewers') AS r
       WHERE d.id = ANY($1)
         AND r->>'state' = 'APPROVED'
       GROUP BY r->>'username'`,
      [deploymentIds],
    )
    for (const row of reviewerCountsResult.rows) {
      reviewer_counts.set(row.username, row.review_count)
    }
  }

  const adminResetsResult = await pool.query<{
    deployment_id: number
    changed_by: string | null
    created_at: Date
    details: { reason?: string } | null
  }>(
    `SELECT dsh.deployment_id, dsh.changed_by, dsh.created_at, dsh.details
     FROM deployment_status_history dsh
     JOIN deployments d ON d.id = dsh.deployment_id
     LEFT JOIN repositories r ON r.id = d.repository_id
     ${MANUAL_REPORT_TRIGGER_JOIN}
     WHERE d.monitored_app_id = $1
       AND manual_trigger.event IS NULL
       AND dsh.change_source = 'admin_reset'
       AND dsh.created_at >= $2 AND dsh.created_at < $3::timestamptz + interval '1 millisecond'
     ORDER BY dsh.created_at ASC`,
    [monitoredAppId, startDate, endDate],
  )
  admin_resets = adminResetsResult.rows

  const identifiers = new Set<string>()
  for (const d of deployments) {
    if (d.deployer_username) identifiers.add(d.deployer_username)
    if (d.pr_author) identifiers.add(d.pr_author)
    if (d.approved_by_usernames) {
      for (const username of d.approved_by_usernames) {
        identifiers.add(username)
      }
    }
  }
  for (const a of manual_approvals) {
    if (a.approved_by) identifiers.add(a.approved_by)
  }
  for (const l of legacy_infos) {
    if (l.registered_by) identifiers.add(l.registered_by)
  }
  for (const b of baseline_approvals) {
    if (b.changed_by) identifiers.add(b.changed_by)
  }
  for (const r of admin_resets) {
    if (r.changed_by) identifiers.add(r.changed_by)
  }
  for (const username of reviewer_counts.keys()) {
    identifiers.add(username)
  }

  const userLookups = new Map<
    string,
    { display_name: string | null; nav_ident: string | null; github_username: string }
  >()
  const canonical_map = new Map<string, string>()

  if (identifiers.size > 0) {
    const identifierArray = Array.from(identifiers)
    const mappingsResult = await pool.query(
      `SELECT uga.github_username,
              u.display_name,
              uga.nav_ident
       FROM user_github_accounts uga
       LEFT JOIN users u ON u.nav_ident = uga.nav_ident AND u.deleted_at IS NULL
       WHERE uga.github_username = ANY($1) OR uga.nav_ident = ANY($2)`,
      [identifierArray.map((id) => id.toLowerCase()), identifierArray.map((id) => id.toUpperCase())],
    )
    for (const row of mappingsResult.rows) {
      userLookups.set(row.github_username, {
        display_name: row.display_name,
        nav_ident: row.nav_ident,
        github_username: row.github_username,
      })
      canonical_map.set(row.github_username, row.github_username)
      if (row.nav_ident) {
        canonical_map.set(row.nav_ident, row.github_username)
      }
    }
    const githubSet = new Set(mappingsResult.rows.map((r) => r.github_username))
    const navIdentMap = new Map<string, string>(
      mappingsResult.rows.filter((r) => r.nav_ident).map((r) => [r.nav_ident, r.github_username]),
    )
    for (const original of identifierArray) {
      const byGithub = githubSet.has(original.toLowerCase()) ? original.toLowerCase() : undefined
      if (byGithub) canonical_map.set(original, byGithub)
      const byNavIdent = navIdentMap.get(original.toUpperCase())
      if (byNavIdent) canonical_map.set(original, byNavIdent)
    }
  }

  const deviations = await getDeviationsForPeriod(monitoredAppId, startDate, endDate, {
    excludeManualDeployments: true,
  })

  const goal_links_by_deployment = new Map<
    number,
    Array<{ objective_title: string; key_result_title: string | null; team_name: string; period_label: string }>
  >()
  if (deploymentIds.length > 0) {
    const goalLinksResult = await pool.query<{
      deployment_id: number
      objective_title: string | null
      key_result_title: string | null
      team_name: string | null
      period_label: string | null
    }>(
      `SELECT dgl.deployment_id,
              COALESCE(bo.title, bo_via_kr.title) AS objective_title,
              bkr.title AS key_result_title,
              dt.name AS team_name,
              COALESCE(b.period_label, b_via_kr.period_label) AS period_label
       FROM deployment_goal_links dgl
       LEFT JOIN board_objectives bo ON bo.id = dgl.objective_id
       LEFT JOIN board_key_results bkr ON bkr.id = dgl.key_result_id
       LEFT JOIN board_objectives bo_via_kr ON bo_via_kr.id = bkr.objective_id
       LEFT JOIN boards b ON b.id = bo.board_id
       LEFT JOIN boards b_via_kr ON b_via_kr.id = bo_via_kr.board_id
       LEFT JOIN dev_teams dt ON dt.id = COALESCE(b.dev_team_id, b_via_kr.dev_team_id)
       WHERE dgl.deployment_id = ANY($1)
         AND dgl.is_active = true
         AND (dgl.objective_id IS NOT NULL OR dgl.key_result_id IS NOT NULL)
       ORDER BY dgl.deployment_id, dgl.created_at ASC`,
      [deploymentIds],
    )
    for (const row of goalLinksResult.rows) {
      if (!row.objective_title || !row.team_name || !row.period_label) {
        continue
      }
      if (!goal_links_by_deployment.has(row.deployment_id)) {
        goal_links_by_deployment.set(row.deployment_id, [])
      }
      goal_links_by_deployment.get(row.deployment_id)?.push({
        objective_title: row.objective_title,
        key_result_title: row.key_result_title,
        team_name: row.team_name,
        period_label: row.period_label,
      })
    }
  }

  return {
    app,
    repository,
    deployments,
    manualDeployments,
    manual_approvals,
    legacy_infos,
    baseline_approvals,
    admin_resets,
    reviewer_counts,
    user_mappings: userLookups,
    canonical_map,
    deviations,
    goal_links_by_deployment,
  }
}
