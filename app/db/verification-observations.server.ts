import type { CommitChecksOutcome } from '~/lib/verification/retry-policy'
import { technicalVerificationRetryMinutes } from '~/lib/verification/retry-policy'
import type { VerificationInput } from '~/lib/verification/types'
import { pool } from './connection.server'

export interface BranchObservation {
  owner: string
  repo: string
  githubRepoId: string | null
  commitSha: string
  branch: string
  outcome: boolean | 'missing'
}

export interface VerificationPrLookup {
  prNumber: number | null
  mismatchedBaseBranches: string[]
  mismatchedPrNumbers: number[]
}

export async function getVerificationPrLookup(
  githubRepoId: string | number,
  sha: string,
  baseBranch: string,
): Promise<VerificationPrLookup | null> {
  const { rows } = await pool.query<{ result: VerificationPrLookup }>(
    'SELECT result FROM verification_pr_lookups WHERE github_repo_id = $1 AND commit_sha = lower($2) AND base_branch = $3',
    [githubRepoId, sha, baseBranch],
  )
  return rows[0]?.result ?? null
}

export async function saveVerificationPrLookup(
  githubRepoId: string | number,
  sha: string,
  baseBranch: string,
  result: VerificationPrLookup,
): Promise<void> {
  await pool.query(
    `INSERT INTO verification_pr_lookups VALUES ($1, lower($2), $3, $4)
     ON CONFLICT (github_repo_id, commit_sha, base_branch) DO UPDATE SET result = EXCLUDED.result`,
    [githubRepoId, sha, baseBranch, JSON.stringify(result)],
  )
}

export async function saveBranchObservation(id: number, observation: BranchObservation): Promise<void> {
  await pool.query(
    `UPDATE deployments SET automatic_branch_observation = $2::jsonb WHERE id = $1 AND commit_sha = $3`,
    [id, JSON.stringify(observation), observation.commitSha],
  )
}

export async function hasMissingVerificationCommit(
  githubRepoId: string,
  headSha: string,
  sha: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    'SELECT 1 FROM verification_missing_commits WHERE github_repo_id = $1 AND head_sha = lower($2) AND commit_sha = lower($3)',
    [githubRepoId, headSha, sha],
  )
  return Boolean(rowCount)
}

export async function saveMissingVerificationCommit(githubRepoId: string, headSha: string, sha: string): Promise<void> {
  await pool.query(
    'INSERT INTO verification_missing_commits VALUES ($1, lower($2), lower($3)) ON CONFLICT DO NOTHING',
    [githubRepoId, headSha, sha],
  )
}

export const automaticChecksBasisSql = `md5(jsonb_build_array(d.commit_sha, d.repository_id, d.trigger_url,
  d.detected_github_owner, d.detected_github_repo_name,
  (SELECT jsonb_build_array(r.github_repo_id, r.github_owner, r.github_repo_name) FROM repositories r
   WHERE r.id = d.repository_id))::text)`

export async function recordAutomaticChecksOutcome(
  id: number,
  basis: string,
  outcome: CommitChecksOutcome,
  retryCount: number,
  retryAfter?: Date | null,
  checks?: VerificationInput['commitChecks'],
): Promise<void> {
  const delay = outcome === 'technical_error' ? technicalVerificationRetryMinutes(retryCount) : null
  await pool.query(
    `UPDATE deployments d SET automatic_checks_basis = $2, automatic_checks_outcome = $3,
         automatic_checks_retry_count = $4,
         automatic_checks_next_attempt_at = CASE WHEN $5::int IS NOT NULL
           THEN GREATEST(clock_timestamp() + $5::int * interval '1 minute', $6::timestamptz) END,
         commit_checks_data = CASE WHEN $7::jsonb IS NOT NULL OR $3 = 'definitive'
           OR (d.automatic_checks_basis IS NOT NULL AND d.automatic_checks_basis != $2)
           THEN $7::jsonb ELSE d.commit_checks_data END,
         commit_checks_checked_at = CASE WHEN $3 = 'definitive' THEN now()
           WHEN d.automatic_checks_basis IS NOT NULL AND d.automatic_checks_basis != $2 THEN NULL
           ELSE d.commit_checks_checked_at END
     WHERE d.id = $1 AND ${automaticChecksBasisSql} = $2`,
    [
      id,
      basis,
      outcome,
      delay !== null ? retryCount + 1 : outcome === 'technical_error' ? retryCount : 0,
      delay,
      retryAfter ?? null,
      checks ? JSON.stringify(checks) : null,
    ],
  )
}
