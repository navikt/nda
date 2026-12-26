import { pool } from './connection.server'

interface WorkflowRunKey {
  githubRepoId: number | string
  installationId: number
  runId: number
}

export async function isWorkflowRunLookupSuppressed(key: WorkflowRunKey): Promise<boolean> {
  const { rows } = await pool.query<{ suppressed: boolean }>(
    `SELECT EXISTS (
       SELECT FROM github_workflow_run_unavailable
       WHERE github_repo_id = $1 AND installation_id = $2 AND run_id = $3
         AND (retry_after IS NULL OR retry_after > clock_timestamp())
     ) AS suppressed`,
    [key.githubRepoId, key.installationId, key.runId],
  )
  return rows[0]?.suppressed ?? false
}

export async function recordWorkflowRunLookupSuccess(
  key: WorkflowRunKey,
  deploymentCreatedAt: Date,
  fetchedAt: Date,
): Promise<void> {
  await pool.query(
    `WITH cleared AS (
       DELETE FROM github_workflow_run_unavailable
       WHERE github_repo_id = $1 AND installation_id = $2 AND run_id = $3 AND last_not_found_at <= $5
     )
     INSERT INTO github_workflow_run_access
       (github_repo_id, installation_id, run_id, deployment_created_at, fetched_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (github_repo_id, installation_id, run_id) DO UPDATE SET
       deployment_created_at = EXCLUDED.deployment_created_at, fetched_at = EXCLUDED.fetched_at
     WHERE github_workflow_run_access.fetched_at <= EXCLUDED.fetched_at`,
    [key.githubRepoId, key.installationId, key.runId, deploymentCreatedAt, fetchedAt],
  )
}

export async function recordWorkflowRunNotFound(
  key: WorkflowRunKey,
  deploymentCreatedAt: Date,
  failedAt: Date,
): Promise<boolean> {
  const { rows } = await pool.query<{ stopped: boolean }>(
    `INSERT INTO github_workflow_run_unavailable
       (github_repo_id, installation_id, run_id, last_not_found_at, retry_after)
     VALUES ($1, $2, $3, $5, CASE
       WHEN $4::timestamptz <= $5::timestamptz - INTERVAL '365 days' AND EXISTS (
         SELECT FROM github_workflow_run_access
         WHERE github_repo_id = $1 AND installation_id = $2 AND run_id <> $3
           AND deployment_created_at > $4
           AND fetched_at BETWEEN $5::timestamptz - INTERVAL '7 days' AND $5
       ) THEN NULL
       ELSE $5::timestamptz + INTERVAL '1 day'
     END)
     ON CONFLICT (github_repo_id, installation_id, run_id) DO UPDATE SET
       last_not_found_at = EXCLUDED.last_not_found_at,
       retry_after = CASE WHEN github_workflow_run_unavailable.retry_after IS NOT NULL THEN EXCLUDED.retry_after END
     WHERE github_workflow_run_unavailable.last_not_found_at <= EXCLUDED.last_not_found_at
     RETURNING retry_after IS NULL AS stopped`,
    [key.githubRepoId, key.installationId, key.runId, deploymentCreatedAt, failedAt],
  )
  return rows[0]?.stopped ?? false
}
