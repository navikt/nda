import { pool } from './connection.server'

interface ChecksArchiveCandidate {
  id: number
  githubRepoId: string
  sha: string
}

export async function getDeploymentsDueForChecksArchive(limit: number): Promise<ChecksArchiveCandidate[]> {
  const { rows } = await pool.query<ChecksArchiveCandidate>(
    `SELECT d.id, r.github_repo_id AS "githubRepoId", lower(d.commit_sha) AS sha
     FROM deployments d
     JOIN repositories r ON r.id = d.repository_id
     WHERE d.checks_archive_due_at <= now()
       AND d.repository_id IS NOT NULL
       AND d.commit_sha ~ '^[0-9a-fA-F]{40}$'
     ORDER BY d.checks_archive_due_at, d.id
     LIMIT $1`,
    [limit],
  )
  return rows
}

export async function saveDeploymentChecksArchive(
  deploymentIds: number[],
  githubRepoId: string,
  sha: string,
  observedAt: Date,
  checks: unknown[],
  maxObservations: number,
): Promise<void> {
  await pool.query(
    `WITH matching AS MATERIALIZED (
       SELECT d.id
       FROM deployments d
       JOIN repositories r ON r.id = d.repository_id
       WHERE d.id = ANY($1::int[])
         AND r.github_repo_id = $2
         AND lower(d.commit_sha) = $3
         AND d.checks_archive_due_at IS NOT NULL
       FOR UPDATE OF d
     ), snapshot AS (
       INSERT INTO github_deployment_checks_archive (github_repo_id, sha, fetched_at, data)
       SELECT $2::bigint, $3::text, $4::timestamptz, $5::jsonb
       WHERE EXISTS (SELECT 1 FROM matching)
       RETURNING id
     )
     UPDATE deployments d
     SET checks_archive_snapshot_id = snapshot.id,
         checks_archive_observations = d.checks_archive_observations + 1,
         checks_archive_due_at = CASE WHEN d.checks_archive_observations + 1 < $6 THEN now() + interval '1 hour' END
     FROM matching, snapshot
     WHERE d.id = matching.id`,
    [deploymentIds, githubRepoId, sha, observedAt, JSON.stringify(checks), maxObservations],
  )
}

export async function deferDeploymentChecksArchive(deploymentIds: number[]): Promise<void> {
  await pool.query(
    `UPDATE deployments
     SET checks_archive_due_at = now() + interval '1 hour'
     WHERE id = ANY($1::int[]) AND checks_archive_due_at IS NOT NULL`,
    [deploymentIds],
  )
}
