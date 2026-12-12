import { pool } from '~/db/connection.server'
import { notApprovedWhereClause } from '~/lib/four-eyes-status'
import {
  GITHUB_RATE_LIMIT_SAFETY_BUFFER,
  getGitHubRateLimitError,
  getGitHubRateLimitRemaining,
} from '~/lib/github/client.server'
import { collectCommitCoauthors } from '~/lib/github/commit-coauthors.server'
import { logger } from '~/lib/logger.server'
import type { CommitCoauthorLookup } from '~/lib/verification/types'

const COAUTHOR_SYNC_LIMIT = 50
const COAUTHOR_MAX_ATTEMPTS = 3

function hasGitHubQuota(requests = 1): boolean {
  const remaining = getGitHubRateLimitRemaining()
  return remaining === null || remaining >= GITHUB_RATE_LIMIT_SAFETY_BUFFER + requests
}

function isGraphQLRateLimitError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'errors' in error &&
    Array.isArray(error.errors) &&
    error.errors.some(
      (entry: unknown) =>
        typeof entry === 'object' && entry !== null && 'type' in entry && entry.type === 'RATE_LIMITED',
    )
  )
}

export async function syncDeploymentCoauthors(monitoredAppId: number): Promise<void> {
  if (!hasGitHubQuota()) return

  const { rows } = await pool.query<{ id: number; commit_sha: string; lookup: CommitCoauthorLookup }>(
    `SELECT d.id, d.commit_sha, pending.lookup
     FROM deployments d
     JOIN LATERAL (
       SELECT vr.result->'coauthorLookup' AS lookup
       FROM verification_runs vr
       WHERE vr.deployment_id = d.id
         AND vr.result->>'comparisonCommitHeadSha' = d.commit_sha
         AND vr.result ? 'coauthorLookup'
       ORDER BY vr.run_at DESC, vr.id DESC
       LIMIT 1
     ) pending ON true
     WHERE d.monitored_app_id = $1
       AND d.commit_coauthor_usernames IS NOT NULL
       AND d.commit_coauthors_checked_at IS NULL
       AND d.commit_coauthor_attempts < $2
       AND ${notApprovedWhereClause('d.four_eyes_status')}
     ORDER BY d.commit_coauthor_attempts, d.created_at, d.id
     LIMIT $3`,
    [monitoredAppId, COAUTHOR_MAX_ATTEMPTS, COAUTHOR_SYNC_LIMIT],
  )

  for (const deployment of rows) {
    if (!hasGitHubQuota()) break
    const { id, commit_sha: commitSha, lookup } = deployment
    let usernames: string[] | null
    try {
      usernames = await collectCommitCoauthors(lookup, hasGitHubQuota)
    } catch (error) {
      logger.warn('GitHub commit coauthor lookup failed', { deploymentId: id, error })
      if (isGraphQLRateLimitError(error) || getGitHubRateLimitError(error) || !hasGitHubQuota()) break
      await pool.query(
        `UPDATE deployments SET commit_coauthor_attempts = commit_coauthor_attempts + 1
         WHERE id = $1 AND commit_sha = $2 AND commit_coauthors_checked_at IS NULL`,
        [id, commitSha],
      )
      continue
    }

    if (usernames === null) break
    await pool.query(
      `UPDATE deployments SET commit_coauthor_usernames = $3, commit_coauthors_checked_at = now()
       WHERE id = $1 AND commit_sha = $2 AND commit_coauthors_checked_at IS NULL
         AND commit_coauthor_usernames IS NOT NULL AND ${notApprovedWhereClause('four_eyes_status')}`,
      [id, commitSha, usernames],
    )
  }
}
