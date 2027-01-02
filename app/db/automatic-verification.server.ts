import { ROOT_APPROVED_STATUSES_SQL } from '~/lib/four-eyes-status'
import { technicalVerificationRetryMinutes } from '~/lib/verification/retry-policy'
import { pool } from './connection.server'
import {
  nearbyApprovedDeploymentSql,
  PREVIOUS_DEPLOYMENT_MAX_PAGES,
  PREVIOUS_DEPLOYMENT_PAGE_SIZE,
  previousDeploymentCandidateSql,
} from './previous-deployment-sql'
import { repositoryDeploymentSql } from './repository-deployment-sql'
import { effectiveDefaultBranchSql } from './repository-settings-sql'

export interface AutomaticVerificationAttempt {
  basis: string
  retryCount: number
}

interface VerificationDispatchSnapshot {
  four_eyes_status: string | null
  commit_sha: string | null
  trigger_url: string | null
  detected_github_owner: string | null
  detected_github_repo_name: string | null
  default_branch?: string | null
}

const targetInputsSql = `target.commit_sha, target.created_at, target.deployment_source, target.trigger_url,
  target.detected_github_owner, target.detected_github_repo_name, target.repository_id,
  ${effectiveDefaultBranchSql('ma')},
  link.id, link.github_repo_id, link.status, link.redirects_to_owner, link.redirects_to_repo,
  repo.id, repo.github_owner, repo.github_repo_name, repo.default_branch,
  settings.id, settings.audit_start_year, settings.implicit_approval_mode`

const currentBasisSql = (predecessor: string) => `(
       SELECT target.id, target.four_eyes_status, target.automatic_verification_basis,
              target.automatic_verification_status, target.automatic_verification_retry_count,
              target.automatic_verification_next_attempt_at,
              jsonb_build_array(target.four_eyes_status, target.commit_sha, target.trigger_url,
                target.detected_github_owner, target.detected_github_repo_name, ${effectiveDefaultBranchSql('ma')})
                AS dispatch_snapshot,
              target.sibling_wait_basis,
              root.id AS root_id,
              sibling_history.candidate_id AS historical_sibling_candidate_id,
              (target.sibling_wait_basis->>'commitSha' = target.commit_sha
               AND target.sibling_wait_basis->>'repositoryId' = repo.id::text
               AND target.sibling_wait_basis->>'configuredBaseBranch' = ${effectiveDefaultBranchSql('ma')}
               AND target.sibling_wait_basis->>'auditStartYear' IS NOT DISTINCT FROM settings.audit_start_year::text
               AND target.sibling_wait_basis->>'implicitApprovalMode' = COALESCE(settings.implicit_approval_mode, 'off')
               AND target.sibling_wait_basis->>'repositoryStatus' = COALESCE(link.status, 'unknown')
               AND (target.sibling_wait_basis->>'candidateStatus' IN (${ROOT_APPROVED_STATUSES_SQL}))
                   IS NOT DISTINCT FROM (sibling.four_eyes_status IN (${ROOT_APPROVED_STATUSES_SQL}))
               AND sibling.commit_sha = target.commit_sha
               AND EXISTS (
                 SELECT 1 FROM deployments d WHERE d.id = sibling.id
                   AND ${previousDeploymentCandidateSql('repo.id', 'target.created_at, target.id')}
               )) AS same_sibling_basis,
              md5(jsonb_build_array(${targetInputsSql}, candidates.legacy_basis, nearby.legacy_basis)::text)
                AS legacy_basis,
              '2:' || md5(jsonb_build_array(${targetInputsSql}, candidates.basis, nearby.basis, root.id)::text)
                AS basis
       FROM deployments target
       JOIN monitored_applications ma ON ma.id = target.monitored_app_id
       LEFT JOIN deployments predecessor ON predecessor.id = ${predecessor}
       LEFT JOIN deployments sibling ON sibling.id = target.sibling_wait_candidate_id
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
       LEFT JOIN LATERAL (
         SELECT d.id AS candidate_id
         FROM verification_runs vr
         JOIN deployments d ON d.id::text = vr.result->'siblingSource'->>'deploymentId'
         WHERE target.four_eyes_status = 'pending_sibling_resolution'
           AND target.sibling_wait_candidate_id IS NULL
           AND target.automatic_verification_basis IS NULL
           AND vr.deployment_id = target.id AND vr.status = target.four_eyes_status
           AND vr.result->>'comparisonCommitHeadSha' = target.commit_sha
           AND d.commit_sha = target.commit_sha AND d.monitored_app_id != target.monitored_app_id
           AND ${previousDeploymentCandidateSql('repo.id', 'target.created_at, target.id')}
         ORDER BY vr.run_at DESC, vr.id DESC LIMIT 1
       ) sibling_history ON true
       LEFT JOIN repositories settings ON settings.id = COALESCE(target.repository_id, (
         SELECT r.id FROM application_repositories ar
         LEFT JOIN repositories r ON r.github_repo_id = ar.github_repo_id
         WHERE ar.monitored_app_id = target.monitored_app_id AND ar.status = 'active'
         ORDER BY ar.created_at DESC, ar.id DESC
         LIMIT 1
       ))
       LEFT JOIN LATERAL (
         SELECT md5(jsonb_agg(jsonb_build_array(id, commit_sha, created_at, monitored_app_id)
                             ORDER BY created_at DESC, id DESC)::text) AS basis,
                CASE WHEN target.automatic_verification_basis NOT LIKE '2:%' THEN
                  md5(jsonb_agg(jsonb_build_array(id, commit_sha, created_at, four_eyes_status)
                               ORDER BY created_at DESC, id DESC)::text) END AS legacy_basis
         FROM (
           SELECT d.id, d.commit_sha, d.created_at, d.monitored_app_id, d.four_eyes_status
           FROM deployments d
           WHERE repo.id IS NOT NULL
             AND ${previousDeploymentCandidateSql('repo.id', 'target.created_at, target.id')}
             AND (predecessor.id IS NULL OR (d.created_at, d.id) >= (predecessor.created_at, predecessor.id))
           ORDER BY d.created_at DESC, d.id DESC
           LIMIT ${PREVIOUS_DEPLOYMENT_PAGE_SIZE * PREVIOUS_DEPLOYMENT_MAX_PAGES}
         ) considered
       ) candidates ON true
       LEFT JOIN LATERAL (
         SELECT d.id FROM deployments d
         WHERE repo.id IS NOT NULL
           AND d.commit_sha = target.commit_sha
           AND (d.created_at, d.id) < (target.created_at, target.id)
           AND d.four_eyes_status IN (${ROOT_APPROVED_STATUSES_SQL})
           AND ${repositoryDeploymentSql('repo.id')}
         ORDER BY d.created_at, d.id LIMIT 1
       ) root ON true
       LEFT JOIN LATERAL (
         SELECT md5(jsonb_agg(jsonb_build_array(d.id, d.commit_sha, d.created_at)
                             ORDER BY d.created_at DESC, d.id DESC)::text) AS basis,
                CASE WHEN target.automatic_verification_basis NOT LIKE '2:%' THEN
                  md5(jsonb_agg(jsonb_build_array(d.id, d.commit_sha, d.created_at, d.four_eyes_status)
                               ORDER BY d.created_at DESC, d.id DESC)::text) END AS legacy_basis
         FROM deployments d
         WHERE repo.id IS NOT NULL
           AND ${nearbyApprovedDeploymentSql('repo.id', {
             id: 'target.id',
             appId: 'target.monitored_app_id',
             createdAt: 'target.created_at',
           })}
       ) nearby ON true
       WHERE target.id = ANY($1::int[])
     )`

export async function getDueAutomaticVerifications(
  deploymentIds: number[],
  expected?: VerificationDispatchSnapshot,
): Promise<Map<number, AutomaticVerificationAttempt>> {
  if (!deploymentIds.length) return new Map()

  const { rows } = await pool.query<{ id: number; basis: string; retry_count: number }>(
    `WITH current_basis AS MATERIALIZED ${currentBasisSql('target.automatic_verification_predecessor_id')},
     seeded AS (
       UPDATE deployments d
       SET automatic_verification_basis = c.basis,
           automatic_verification_status = c.four_eyes_status,
           automatic_verification_retry_count = 0,
           automatic_verification_next_attempt_at = NULL,
           sibling_wait_candidate_id = COALESCE(d.sibling_wait_candidate_id, c.historical_sibling_candidate_id)
       FROM current_basis c
       WHERE d.id = c.id
         AND d.four_eyes_status IS NOT DISTINCT FROM c.four_eyes_status
         AND d.automatic_verification_basis IS NOT DISTINCT FROM c.automatic_verification_basis
         AND COALESCE(c.automatic_verification_basis, '') NOT LIKE '2:%'
         AND ((c.four_eyes_status = 'pending_baseline' AND c.automatic_verification_basis IS NULL AND c.root_id IS NULL)
              OR c.four_eyes_status = 'unverified_commits'
              OR (c.four_eyes_status = 'pending_sibling_resolution' AND c.root_id IS NULL
                  AND (c.sibling_wait_basis->>'decision' IS NULL OR c.same_sibling_basis))
              OR (c.automatic_verification_basis = c.legacy_basis
                  AND c.automatic_verification_status IS NOT DISTINCT FROM c.four_eyes_status
                  AND c.automatic_verification_next_attempt_at IS NULL))
       RETURNING d.id
     )
     SELECT id, basis,
            CASE WHEN basis = automatic_verification_basis
                      AND four_eyes_status IS NOT DISTINCT FROM automatic_verification_status
                 THEN automatic_verification_retry_count ELSE 0 END AS retry_count
     FROM current_basis
     WHERE id NOT IN (SELECT id FROM seeded)
       AND ($2::jsonb IS NULL OR dispatch_snapshot = $2)
       AND (basis IS DISTINCT FROM automatic_verification_basis
        OR four_eyes_status IS DISTINCT FROM automatic_verification_status
        OR automatic_verification_next_attempt_at <= now())`,
    [
      deploymentIds,
      expected
        ? JSON.stringify([
            expected.four_eyes_status,
            expected.commit_sha,
            expected.trigger_url,
            expected.detected_github_owner,
            expected.detected_github_repo_name,
            expected.default_branch ?? null,
          ])
        : null,
    ],
  )
  return new Map(rows.map(({ id, basis, retry_count }) => [id, { basis, retryCount: retry_count }]))
}

export async function recordInitialSiblingCandidate(deploymentId: number, candidateId: number): Promise<void> {
  await pool.query(
    `UPDATE deployments SET sibling_wait_candidate_id = $2
     WHERE id = $1 AND four_eyes_status = 'pending_sibling_resolution'`,
    [deploymentId, candidateId],
  )
}

export async function recordAutomaticVerificationAttempt(
  deploymentId: number,
  status: string,
  { basis, retryCount }: AutomaticVerificationAttempt,
  retry: boolean,
  retryAfter?: Date | null,
  predecessorId?: number | null,
  deferredWithoutAttempt = false,
): Promise<void> {
  const delayMinutes = deferredWithoutAttempt ? 15 : retry ? technicalVerificationRetryMinutes(retryCount) : null
  if (predecessorId !== undefined && !retry && !deferredWithoutAttempt) {
    await pool.query(
      `WITH previous AS ${currentBasisSql('target.automatic_verification_predecessor_id')},
            next AS ${currentBasisSql('$4::integer')}
       UPDATE deployments d
       SET automatic_verification_basis = next.basis, automatic_verification_status = $3,
           automatic_verification_retry_count = 0, automatic_verification_next_attempt_at = NULL,
           automatic_verification_predecessor_id = $4
       FROM previous, next
       WHERE d.id = previous.id AND d.id = next.id
         AND previous.basis = $2 AND d.four_eyes_status = $3`,
      [[deploymentId], basis, status, predecessorId],
    )
    return
  }
  await pool.query(
    `UPDATE deployments
     SET automatic_verification_basis = $2, automatic_verification_status = $3,
         automatic_verification_retry_count = $4,
         automatic_verification_next_attempt_at = CASE WHEN $5::int IS NOT NULL
           THEN GREATEST(clock_timestamp() + $5::int * interval '1 minute', $6::timestamptz) END
     WHERE id = $1 AND four_eyes_status = $3`,
    [
      deploymentId,
      basis,
      status,
      deferredWithoutAttempt ? retryCount : delayMinutes !== null ? retryCount + 1 : retry ? retryCount : 0,
      delayMinutes,
      retryAfter ?? null,
    ],
  )
}
