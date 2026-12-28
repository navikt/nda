import type { Pool, PoolClient } from 'pg'
import { pool } from './connection.server'

interface ChecksArchiveCandidate {
  id: number
  githubRepoId: string
  sha: string
  reusableSnapshotId: number | null
}

export async function getDeploymentsDueForChecksArchive(limit: number): Promise<ChecksArchiveCandidate[]> {
  const { rows } = await pool.query<ChecksArchiveCandidate>(
    `WITH candidates AS MATERIALIZED (
       SELECT d.id, r.github_repo_id, lower(d.commit_sha) AS sha, d.created_at, d.checks_archive_due_at
       FROM deployments d
       JOIN repositories r ON r.id = d.repository_id
       WHERE d.checks_archive_due_at <= now()
         AND d.repository_id IS NOT NULL
         AND d.commit_sha ~ '^[0-9a-fA-F]{40}$'
       ORDER BY d.checks_archive_due_at, d.id
       LIMIT $1
     )
     SELECT d.id, d.github_repo_id AS "githubRepoId", d.sha,
            CASE WHEN s.is_definitive AND s.data <> '[]'::jsonb AND s.fetched_at >= d.created_at
                 THEN s.id END AS "reusableSnapshotId"
     FROM candidates d
     LEFT JOIN LATERAL (
       SELECT id, fetched_at, is_definitive, data
       FROM github_checks_raw_snapshots
       WHERE deployment_archive AND github_repo_id = d.github_repo_id AND sha = d.sha
       ORDER BY fetched_at DESC, id DESC
       LIMIT 1
     ) s ON TRUE
     ORDER BY d.checks_archive_due_at, d.id`,
    [limit],
  )
  return rows
}

export async function updateDeploymentsChecksArchive(
  deploymentIds: number[],
  githubRepoId: string,
  sha: string,
  observation: { snapshotId: number; maxObservations: number } | null,
  db: Pool | PoolClient = pool,
): Promise<void> {
  await db.query(
    `UPDATE deployments d
     SET checks_archive_snapshot_id = COALESCE($4::int, d.checks_archive_snapshot_id),
         checks_archive_observations = d.checks_archive_observations + ($4::int IS NOT NULL)::int,
         checks_archive_due_at = CASE
           WHEN $4::int IS NULL OR d.checks_archive_observations + 1 < $5::int THEN now() + interval '1 hour'
         END
     FROM repositories r
     WHERE r.id = d.repository_id AND r.github_repo_id = $2
       AND lower(d.commit_sha) = $3 AND d.id = ANY($1::int[]) AND d.checks_archive_due_at <= now()`,
    [deploymentIds, githubRepoId, sha, observation?.snapshotId ?? null, observation?.maxObservations ?? null],
  )
}
