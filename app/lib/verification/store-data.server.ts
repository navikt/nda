import type { PoolClient } from 'pg'
import { updateCommitPrVerification } from '~/db/commits.server'
import { pool } from '~/db/connection.server'
import { logStatusTransition } from '~/db/deployments.server'
import { saveVerificationRun } from '~/db/github-data.server'
import { PROTECTED_STATUSES_SQL } from '~/lib/four-eyes-status'
import { isFullCommitSha } from '~/lib/git-constants'
import type { buildGithubPrDataFromSnapshots } from './build-github-pr-data'
import { getCachedPrData } from './fetch-data/pr-data.server'
import type { CommitCoauthorLookup, StoredVerificationResult, VerificationInput, VerificationResult } from './types'

export async function storeVerificationResult(
  deploymentId: number,
  result: VerificationResult,
  snapshotIds: {
    prSnapshotIds: number[]
    commitSnapshotIds: number[]
  },
  input: Pick<
    VerificationInput,
    'commitSha' | 'previousDeployment' | 'previousDeploymentLookupFailed' | 'previousDeploymentRateLimited'
  > &
    Partial<Pick<VerificationInput, 'commitsBetween' | 'monitoredAppId'>>,
  changeSource?: string,
  commitCacheContext?: {
    repository: string
    commitsBetween: VerificationInput['commitsBetween']
    coauthorLookup?: CommitCoauthorLookup
  },
  storage?: {
    executor: Pick<PoolClient, 'query'>
    githubPrDataJson: string | null
  },
): Promise<{ verificationRunId: number }> {
  const storedResult: StoredVerificationResult = {
    ...result,
    ...(commitCacheContext?.coauthorLookup && { coauthorLookup: commitCacheContext.coauthorLookup }),
    comparisonRange:
      input.previousDeployment?.commitSha &&
      isFullCommitSha(input.previousDeployment.commitSha) &&
      isFullCommitSha(input.commitSha) &&
      !input.previousDeploymentLookupFailed &&
      !input.previousDeploymentRateLimited
        ? { baseSha: input.previousDeployment.commitSha, headSha: input.commitSha }
        : null,
    comparisonCommitHeadSha: input.commitSha,
    comparisonCommitShas: input.commitsBetween?.map(({ sha }) => sha) ?? [],
    siblingSource:
      input.monitoredAppId != null &&
      input.previousDeployment?.monitoredAppId != null &&
      input.previousDeployment.monitoredAppId !== input.monitoredAppId
        ? {
            deploymentId: input.previousDeployment.id,
            monitoredAppId: input.previousDeployment.monitoredAppId,
            status: input.previousDeployment.fourEyesStatus ?? null,
          }
        : undefined,
  }
  const verificationRunId = await saveVerificationRun(
    deploymentId,
    {
      status: result.status,
      result: storedResult,
    },
    snapshotIds,
    storage?.executor,
  )

  await updateDeploymentVerification(deploymentId, result, changeSource, storage)

  if (commitCacheContext) {
    await updateCommitCache(commitCacheContext.repository, result, commitCacheContext.commitsBetween)
  }

  return { verificationRunId }
}

export async function updateDeploymentVerification(
  deploymentId: number,
  result: VerificationResult,
  changeSource?: string,
  storage?: {
    executor: Pick<PoolClient, 'query'>
    githubPrDataJson: string | null
  },
): Promise<boolean> {
  if (result.status === 'manually_approved') return false
  if (result.status === 'legacy') return false

  const executor = storage?.executor ?? pool
  const githubPrDataJson = storage ? storage.githubPrDataJson : await prepareVerificationPrData(deploymentId, result)

  const current = await executor.query(`SELECT four_eyes_status FROM deployments WHERE id = $1`, [deploymentId])

  const updateResult = await executor.query(
    `UPDATE deployments
     SET 
       four_eyes_status = $1,
       github_pr_number = COALESCE($2, github_pr_number),
       github_pr_url = COALESCE($7, github_pr_url),
       unverified_commits = $4::jsonb,
       github_pr_data = COALESCE($5::jsonb, github_pr_data),
       title = COALESCE($6, $9, title),
       branch_name = COALESCE($8, branch_name),
       workflow_trigger_config = COALESCE($10::jsonb, workflow_trigger_config),
       commit_checks_data = COALESCE($11::jsonb, commit_checks_data),
       commit_checks_checked_at = CASE WHEN $12 THEN now() ELSE commit_checks_checked_at END,
       sibling_wait_candidate_id = CASE WHEN $13 THEN NULL ELSE sibling_wait_candidate_id END,
       sibling_wait_basis = CASE WHEN $13 THEN NULL ELSE sibling_wait_basis END,
       sibling_wait_checked_at = CASE WHEN $13 THEN clock_timestamp() ELSE sibling_wait_checked_at END,
       sibling_next_attempt_at = CASE
         WHEN $13 AND $1::varchar = 'pending_sibling_resolution' THEN clock_timestamp() + interval '15 minutes'
         WHEN $13 THEN NULL ELSE sibling_next_attempt_at END,
       sibling_refresh_after = CASE WHEN $13 THEN NULL ELSE sibling_refresh_after END,
       sibling_retry_count = CASE WHEN $13 THEN 0 ELSE sibling_retry_count END
     WHERE id = $3
       AND four_eyes_status NOT IN (${PROTECTED_STATUSES_SQL})`,
    [
      result.status,
      result.deployedPr?.number || null,
      deploymentId,
      result.unverifiedCommits.length > 0
        ? JSON.stringify(
            result.unverifiedCommits.map((c) => ({
              sha: c.sha,
              message: c.message,
              author: c.author,
              date: c.date,
              html_url: c.htmlUrl,
              pr_number: c.prNumber,
              reason: c.reason,
            })),
          )
        : null,
      githubPrDataJson,
      result.deployedPr?.title || null,
      result.deployedPr?.url || null,
      result.detectedBranchName ?? null,
      result.detectedTitle ?? null,
      result.workflowTrigger ? JSON.stringify(result.workflowTrigger) : null,
      result.commitChecks !== undefined ? JSON.stringify(result.commitChecks) : null,
      result.commitChecksAttempted ?? false,
      storage === undefined,
    ],
  )

  if (updateResult.rowCount && updateResult.rowCount > 0 && current.rows.length > 0) {
    const prev = current.rows[0]
    const newStatus = result.status
    if (prev.four_eyes_status !== newStatus) {
      await logStatusTransition(
        deploymentId,
        {
          fromStatus: prev.four_eyes_status,
          toStatus: newStatus,
          changeSource: changeSource || 'verification',
        },
        executor,
      )
    }
  }

  return Boolean(updateResult.rowCount && updateResult.rowCount > 0)
}

// Deliberately not gated by PROTECTED_STATUSES (unlike updateDeploymentVerification below): commit_checks_data
// is purely objective, single-source-of-truth data straight from GitHub's Checks API, and is only ever read
// for display (DeploymentDetailsGrid, PrDetailsAccordion, log-cache job) — never by four-eyes verification,
// status computation, or approval logic. Backfilling it for a manually approved/baseline/legacy deployment
// cannot change that deployment's approval status, so there's no reason to withhold the data.
export async function updateDeploymentCommitChecks(
  deploymentId: number,
  commitChecks: VerificationInput['commitChecks'],
  attempted = true,
  executor: Pick<PoolClient, 'query'> = pool,
): Promise<void> {
  // Nothing to persist: no data was fetched and there's no definitive attempt to record.
  if (!attempted && commitChecks === undefined) return

  await executor.query(
    `UPDATE deployments
     SET commit_checks_data = COALESCE($2::jsonb, commit_checks_data),
         commit_checks_checked_at = CASE WHEN $3 THEN now() ELSE commit_checks_checked_at END
     WHERE id = $1`,
    [deploymentId, commitChecks !== undefined ? JSON.stringify(commitChecks) : null, attempted],
  )
}

export async function prepareVerificationPrData(
  deploymentId: number,
  result: VerificationResult,
): Promise<string | null> {
  if (!result.deployedPr?.number) return null
  const data = await buildGithubPrDataFromSnapshotsForPr(result.deployedPr.number, deploymentId)
  return data ? JSON.stringify(data) : null
}

async function buildGithubPrDataFromSnapshotsForPr(
  prNumber: number,
  deploymentId: number,
): Promise<ReturnType<typeof buildGithubPrDataFromSnapshots> | null> {
  const deploymentResult = await pool.query(
    `SELECT CASE WHEN d.deployment_source = 'nais_apply' THEN r.github_owner ELSE d.detected_github_owner END AS owner,
            CASE WHEN d.deployment_source = 'nais_apply' THEN r.github_repo_name ELSE d.detected_github_repo_name END AS repo,
            d.github_pr_data, d.deployment_source, r.github_repo_id
     FROM deployments d
     LEFT JOIN repositories r ON r.id = d.repository_id
     WHERE d.id = $1`,
    [deploymentId],
  )
  if (deploymentResult.rows.length === 0) return null

  const {
    owner,
    repo,
    github_pr_data: existingPrData,
    deployment_source: deploymentSource,
    github_repo_id: githubRepoId,
  } = deploymentResult.rows[0]
  if (!owner || !repo) return null
  if (deploymentSource === 'nais_apply' && !githubRepoId) return null

  const cachedPrData = await getCachedPrData(
    owner,
    repo,
    prNumber,
    [],
    deploymentSource === 'nais_apply' ? githubRepoId : undefined,
  )
  if (!cachedPrData) return null

  const prData = { ...cachedPrData }

  const hasFreshChecks = prData.checks.length > 0
  const hasLegacyChecks = !!existingPrData?.checks && existingPrData.checks.length > 0
  if (!hasFreshChecks && hasLegacyChecks) {
    prData.checks = existingPrData.checks
    prData.checks_passed = existingPrData.checks_passed
    prData.checks_ref = existingPrData.checks_ref ?? null
  }

  return prData
}

export async function updateCommitCache(
  repository: string,
  result: VerificationResult,
  commitsBetween: VerificationInput['commitsBetween'],
): Promise<void> {
  const [owner, repo] = repository.split('/')
  if (!owner || !repo) return

  const unverifiedShas = new Set(result.unverifiedCommits.map((c) => c.sha))

  for (const unverified of result.unverifiedCommits) {
    await updateCommitPrVerification(
      owner,
      repo,
      unverified.sha,
      unverified.prNumber,
      null, // prTitle — not available in UnverifiedCommit
      null, // prUrl
      false,
      unverified.reason,
    )
  }

  for (const commit of commitsBetween) {
    if (unverifiedShas.has(commit.sha)) continue
    if (commit.isMergeCommit) continue

    await updateCommitPrVerification(
      owner,
      repo,
      commit.sha,
      commit.pr?.number ?? null,
      null, // prTitle
      null, // prUrl
      true,
      commit.pr ? 'in_approved_pr' : 'in_deployed_pr',
    )
  }
}
