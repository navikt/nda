import { pool } from './connection.server'

interface WorkflowRunKey {
  githubRepoId: number | string
  installationId: number
  runId: number
}

export async function isWorkflowRunLookupSuppressed(key: WorkflowRunKey): Promise<boolean> {
  const { rows } = await pool.query<{ suppressed: boolean }>(
    `SELECT EXISTS (
       SELECT FROM github_workflow_run_lookup_state
       WHERE github_repo_id = $1 AND installation_id = $2 AND run_id = $3
         AND last_not_found_at IS NOT NULL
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
    `INSERT INTO github_workflow_run_lookup_state AS state
       (github_repo_id, installation_id, run_id, deployment_created_at, fetched_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (github_repo_id, installation_id, run_id) DO UPDATE SET
       deployment_created_at = GREATEST(state.deployment_created_at, EXCLUDED.deployment_created_at),
       fetched_at = GREATEST(state.fetched_at, EXCLUDED.fetched_at),
       last_not_found_at = CASE WHEN state.last_not_found_at > EXCLUDED.fetched_at THEN state.last_not_found_at END,
       retry_after = CASE WHEN state.last_not_found_at > EXCLUDED.fetched_at THEN state.retry_after END`,
    [key.githubRepoId, key.installationId, key.runId, deploymentCreatedAt, fetchedAt],
  )
}

export async function recordWorkflowRunNotFound(
  key: WorkflowRunKey,
  deploymentCreatedAt: Date,
  failedAt: Date,
): Promise<boolean> {
  const { rows } = await pool.query<{ stopped: boolean }>(
    `INSERT INTO github_workflow_run_lookup_state AS state
       (github_repo_id, installation_id, run_id, last_not_found_at, retry_after)
     VALUES ($1, $2, $3, $5, CASE
       WHEN $4::timestamptz <= $5::timestamptz - INTERVAL '365 days' AND EXISTS (
         SELECT FROM github_workflow_run_lookup_state
         WHERE github_repo_id = $1 AND installation_id = $2 AND run_id <> $3
           AND deployment_created_at > $4
           AND fetched_at BETWEEN $5::timestamptz - INTERVAL '7 days' AND $5
       ) THEN NULL
       ELSE $5::timestamptz + INTERVAL '1 day'
     END)
     ON CONFLICT (github_repo_id, installation_id, run_id) DO UPDATE SET
       last_not_found_at = EXCLUDED.last_not_found_at,
       retry_after = CASE
         WHEN state.last_not_found_at IS NOT NULL AND state.retry_after IS NULL THEN NULL
         ELSE EXCLUDED.retry_after
       END
     WHERE (state.fetched_at IS NULL OR state.fetched_at < EXCLUDED.last_not_found_at)
       AND (state.last_not_found_at IS NULL OR state.last_not_found_at <= EXCLUDED.last_not_found_at)
     RETURNING retry_after IS NULL AS stopped`,
    [key.githubRepoId, key.installationId, key.runId, deploymentCreatedAt, failedAt],
  )
  return rows[0]?.stopped ?? false
}
