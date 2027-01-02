import { pool } from './connection.server'
import {
  nearbyApprovedDeploymentSql,
  PREVIOUS_DEPLOYMENT_MAX_PAGES,
  PREVIOUS_DEPLOYMENT_PAGE_SIZE,
  previousDeploymentCandidateSql,
} from './previous-deployment-sql'
import { effectiveDefaultBranchSql } from './repository-settings-sql'

interface AutomaticVerificationAttempt {
  basis: string
  retryCount: number
}

export async function getDueAutomaticVerifications(
  deploymentIds: number[],
): Promise<Map<number, AutomaticVerificationAttempt>> {
  if (!deploymentIds.length) return new Map()

  const { rows } = await pool.query<{ id: number; basis: string; retry_count: number }>(
    `WITH current_basis AS MATERIALIZED (
       SELECT target.id, target.four_eyes_status, target.automatic_verification_basis,
              target.automatic_verification_status, target.automatic_verification_retry_count,
              target.automatic_verification_next_attempt_at,
              md5(jsonb_build_array(
                target.commit_sha, target.created_at, target.deployment_source, target.trigger_url,
                target.detected_github_owner, target.detected_github_repo_name, target.repository_id,
                ${effectiveDefaultBranchSql('ma')},
                link.id, link.github_repo_id, link.status, link.redirects_to_owner, link.redirects_to_repo,
                repo.id, repo.github_owner, repo.github_repo_name, repo.default_branch,
                settings.id, settings.audit_start_year, settings.implicit_approval_mode, candidates.basis,
                nearby.basis
              )::text) AS basis
       FROM deployments target
       JOIN monitored_applications ma ON ma.id = target.monitored_app_id
       LEFT JOIN LATERAL (
         SELECT ar.id, ar.github_repo_id, ar.status, ar.redirects_to_owner, ar.redirects_to_repo
         FROM application_repositories ar
         WHERE ar.monitored_app_id = target.monitored_app_id
           AND (
             (target.repository_id IS NULL AND ar.github_owner = target.detected_github_owner
               AND ar.github_repo_name = target.detected_github_repo_name)
             OR (ar.github_repo_id = (SELECT github_repo_id FROM repositories WHERE id = target.repository_id)
                 AND ar.status IN ('active', 'historical'))
           )
         ORDER BY (ar.status = 'active') DESC, ar.created_at DESC, ar.id DESC
         LIMIT 1
       ) link ON true
       LEFT JOIN repositories repo ON repo.github_repo_id = link.github_repo_id
       LEFT JOIN repositories settings ON settings.id = COALESCE(target.repository_id, (
         SELECT r.id FROM application_repositories ar
         LEFT JOIN repositories r ON r.github_repo_id = ar.github_repo_id
         WHERE ar.monitored_app_id = target.monitored_app_id AND ar.status = 'active'
         ORDER BY ar.created_at DESC, ar.id DESC
         LIMIT 1
       ))
       LEFT JOIN LATERAL (
         SELECT md5(jsonb_agg(jsonb_build_array(id, commit_sha, created_at, four_eyes_status)
                             ORDER BY created_at DESC, id DESC)::text) AS basis
         FROM (
           SELECT d.id, d.commit_sha, d.created_at, d.four_eyes_status
           FROM deployments d
           WHERE repo.id IS NOT NULL
             AND ${previousDeploymentCandidateSql('repo.id', 'target.created_at, target.id')}
           ORDER BY d.created_at DESC, d.id DESC
           LIMIT ${PREVIOUS_DEPLOYMENT_PAGE_SIZE * PREVIOUS_DEPLOYMENT_MAX_PAGES}
         ) considered
       ) candidates ON true
       LEFT JOIN LATERAL (
         SELECT md5(jsonb_agg(jsonb_build_array(d.id, d.commit_sha, d.created_at, d.four_eyes_status)
                             ORDER BY d.created_at DESC, d.id DESC)::text) AS basis
         FROM deployments d
         WHERE repo.id IS NOT NULL
           AND ${nearbyApprovedDeploymentSql('repo.id', {
             id: 'target.id',
             appId: 'target.monitored_app_id',
             createdAt: 'target.created_at',
           })}
       ) nearby ON true
       WHERE target.id = ANY($1::int[])
     ), seeded_baselines AS (
       UPDATE deployments d
       SET automatic_verification_basis = c.basis,
           automatic_verification_status = c.four_eyes_status
       FROM current_basis c
       WHERE d.id = c.id
         AND c.four_eyes_status = 'pending_baseline'
         AND d.four_eyes_status = c.four_eyes_status
         AND d.automatic_verification_basis IS NULL
       RETURNING d.id
     )
     SELECT id, basis,
            CASE WHEN basis = automatic_verification_basis
                      AND four_eyes_status IS NOT DISTINCT FROM automatic_verification_status
                 THEN automatic_verification_retry_count ELSE 0 END AS retry_count
     FROM current_basis
     WHERE id NOT IN (SELECT id FROM seeded_baselines)
       AND (basis IS DISTINCT FROM automatic_verification_basis
            OR four_eyes_status IS DISTINCT FROM automatic_verification_status
            OR automatic_verification_next_attempt_at <= now())`,
    [deploymentIds],
  )
  return new Map(rows.map(({ id, basis, retry_count }) => [id, { basis, retryCount: retry_count }]))
}

export async function recordAutomaticVerificationAttempt(
  deploymentId: number,
  status: string,
  { basis, retryCount }: AutomaticVerificationAttempt,
  retry: boolean,
): Promise<void> {
  const delayMinutes = retry && retryCount < 3 ? 15 * 2 ** retryCount : null
  await pool.query(
    `UPDATE deployments
     SET automatic_verification_basis = $2, automatic_verification_status = $3,
         automatic_verification_retry_count = $4,
         automatic_verification_next_attempt_at = clock_timestamp() + $5::int * interval '1 minute'
     WHERE id = $1 AND four_eyes_status = $3`,
    [deploymentId, basis, status, retry ? Math.min(retryCount + 1, 3) : 0, delayMinutes],
  )
}
