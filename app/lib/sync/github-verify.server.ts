import { getPendingBaselineAutoVerifyEligibleAppIds } from '~/db/application-repositories.server'
import {
  getDueAutomaticVerifications,
  recordAutomaticVerificationAttempt,
  recordInitialSiblingCandidate,
} from '~/db/automatic-verification.server'
import { pool } from '~/db/connection.server'
import {
  type DeploymentFilters,
  getAllDeployments,
  getDeploymentById,
  updateDeploymentFourEyes,
} from '~/db/deployments.server'
import { PrRawSnapshotUnicodeError } from '~/db/pr-raw-snapshot-diagnostics.server'
import {
  deferSiblingWork,
  getDueSiblingWaiters,
  getSiblingQueueStats,
  type SiblingWork,
  wakeChangedSiblingWaiters,
} from '~/db/sibling-verification.server'
import { isAppBlockedByRunningJob, VERIFICATION_DIFF_CONFLICT_GROUP } from '~/db/sync-jobs.server'
import { automaticChecksBasisSql, recordAutomaticChecksOutcome } from '~/db/verification-observations.server'
import { ndaDeploymentUrl } from '~/lib/audit-report-texts'
import { isDependabotUser } from '~/lib/dependabot'
import { isApprovedStatus, REVERIFIABLE_STATUSES, REVERIFIABLE_STATUSES_SQL } from '~/lib/four-eyes-status'
import { VALID_COMMIT_SHA_SQL } from '~/lib/git-constants'
import { getGitHubRateLimitRemaining } from '~/lib/github'
import { getGitHubRetryAt } from '~/lib/github/client.server'
import { getRepositoryIdentityById, parseWorkflowRunUrl, type WorkflowTriggerConfig } from '~/lib/github/git.server'
import { type DeploymentLogContext, getCurrentJobId, logger, runWithDeploymentLogContext } from '~/lib/logger.server'
import { refreshCommitChecksOnly, runVerification } from '~/lib/verification'
import { requiresAutomaticRetry } from '~/lib/verification/retry-policy'
import { runSiblingVerification, siblingDeferUntil } from '~/lib/verification/sibling-retry.server'
import {
  DeploymentCommitNotFoundError,
  type VerificationInput,
  type VerificationResult,
} from '~/lib/verification/types'
import { syncDeploymentCoauthors } from './commit-coauthor-sync.server'
import { autoLinkDependabotGoal, autoLinkGoalKeywords } from './goal-keyword-sync.server'

const RATE_LIMIT_SAFETY_BUFFER = 200

function deploymentLogContext(
  deployment: {
    id: number
    monitored_app_id: number
    team_slug: string
    environment_name: string
    app_name: string
    repository_id?: number | null
    repository_code_delivery_id?: number | null
    commit_sha: string | null
    github_pr_number: number | null
    four_eyes_status: string
    deployment_source?: string
    deployment_source_id?: string | null
    nais_deployment_id: string | null
  },
  operation: NonNullable<DeploymentLogContext['operation']>,
): DeploymentLogContext {
  return {
    operation,
    deployment_id: deployment.id,
    deployment_url: ndaDeploymentUrl(
      encodeURIComponent(deployment.team_slug),
      encodeURIComponent(deployment.environment_name),
      encodeURIComponent(deployment.app_name),
      deployment.id,
    ),
    deployment_source: deployment.deployment_source,
    deployment_source_id: deployment.deployment_source_id ?? deployment.nais_deployment_id,
    app_id: deployment.monitored_app_id,
    app_name: deployment.app_name,
    team_slug: deployment.team_slug,
    environment_name: deployment.environment_name,
    repository_id: deployment.repository_id ?? null,
    repository_code_delivery_id: deployment.repository_code_delivery_id ?? null,
    commit_sha: deployment.commit_sha,
    pr_number: deployment.github_pr_number,
    four_eyes_status: deployment.four_eyes_status,
  }
}

export const CHECKS_REVERIFY_GIVE_UP_MS = 24 * 60 * 60 * 1000
export const CHECKS_REVERIFY_LIMIT_PER_APP = 50
const ORDINARY_VERIFICATION_STATUSES = [...REVERIFIABLE_STATUSES, 'error']

interface PendingChecksRow {
  id: number
  commit_sha: string
  deployment_source: string
  github_repo_id: string | null
  detected_github_owner: string
  detected_github_repo_name: string
  claim_github_owner: string
  claim_github_repo_name: string
  github_pr_number: number | null
  trigger_url: string | null
  workflow_trigger_config: WorkflowTriggerConfig | null
  checks_basis: string
  checks_retry_count: number
}

export async function reverifyPendingChecks(
  monitoredAppId: number,
  limit: number = CHECKS_REVERIFY_LIMIT_PER_APP,
): Promise<{ fetched: number; errors: number }> {
  const giveUpBefore = new Date(Date.now() - CHECKS_REVERIFY_GIVE_UP_MS)

  const { rows } = await pool.query<PendingChecksRow>(
    `SELECT d.id, d.commit_sha,
            CASE WHEN d.deployment_source = 'nais_apply' THEN r.github_owner ELSE d.detected_github_owner END
              AS detected_github_owner,
            CASE WHEN d.deployment_source = 'nais_apply' THEN r.github_repo_name ELSE d.detected_github_repo_name END
              AS detected_github_repo_name,
            d.detected_github_owner AS claim_github_owner,
            d.detected_github_repo_name AS claim_github_repo_name,
            d.deployment_source, r.github_repo_id,
            d.github_pr_number,
            d.trigger_url, d.workflow_trigger_config,
            ${automaticChecksBasisSql} AS checks_basis, d.automatic_checks_retry_count AS checks_retry_count
     FROM deployments d
     JOIN monitored_applications ma ON ma.id = d.monitored_app_id
     LEFT JOIN repositories r ON r.id = d.repository_id
     WHERE d.monitored_app_id = $1
       AND (d.deployment_source != 'nais_apply' OR (d.repository_id IS NOT NULL AND r.id IS NOT NULL))
       AND d.commit_checks_checked_at IS NULL
       AND d.detected_github_owner IS NOT NULL
       AND d.detected_github_repo_name IS NOT NULL
       AND ${VALID_COMMIT_SHA_SQL}
       AND (
         (d.automatic_checks_basis = ${automaticChecksBasisSql} AND (
           d.automatic_checks_outcome = 'unfinished'
           OR d.automatic_checks_next_attempt_at <= now()
         ))
         OR (
           d.automatic_checks_basis IS NULL
           AND (d.four_eyes_status = 'pending_baseline'
                OR COALESCE(d.four_eyes_status, 'unknown') NOT IN (${REVERIFIABLE_STATUSES_SQL}))
           AND jsonb_path_exists(d.commit_checks_data, '$.checks[*] ? (@.status != "completed")')
         )
       )
       AND d.created_at > $2
     ORDER BY d.created_at ASC
     LIMIT $3`,
    [monitoredAppId, giveUpBefore, limit],
  )

  let fetched = 0
  let errors = 0
  const repositoryIdentityCache = new Map<string, Promise<Awaited<ReturnType<typeof getRepositoryIdentityById>>>>()

  for (const deployment of rows) {
    const rateLimitRemaining = getGitHubRateLimitRemaining()
    if (rateLimitRemaining !== null && rateLimitRemaining < RATE_LIMIT_SAFETY_BUFFER) {
      logger.warn(`⚠️  GitHub rate limit near exhaustion (${rateLimitRemaining} remaining), stopping checks reverify`)
      break
    }

    try {
      let owner = deployment.detected_github_owner
      let repo = deployment.detected_github_repo_name
      let triggerUrl = deployment.trigger_url
      if (deployment.deployment_source === 'nais_apply') {
        const githubRepoId = deployment.github_repo_id
        const numericGithubRepoId = Number(githubRepoId)
        let identityResolution = githubRepoId ? repositoryIdentityCache.get(githubRepoId) : undefined
        if (!identityResolution && githubRepoId && Number.isSafeInteger(numericGithubRepoId)) {
          identityResolution = getRepositoryIdentityById(numericGithubRepoId)
          repositoryIdentityCache.set(githubRepoId, identityResolution)
        }
        const identity = identityResolution ? await identityResolution : null
        if (!identity || String(identity.id) !== githubRepoId) {
          throw new Error(`Cannot resolve GitHub identity for Nais Apply deployment ${deployment.id}`)
        }
        owner = identity.owner
        repo = identity.name
        const parsedClaimRun = parseWorkflowRunUrl(
          triggerUrl,
          deployment.claim_github_owner,
          deployment.claim_github_repo_name,
        )
        if (parsedClaimRun) {
          triggerUrl = `https://github.com/${owner}/${repo}/actions/runs/${parsedClaimRun.runId}`
        }
      }
      const result = await refreshCommitChecksOnly(
        deployment.id,
        owner,
        repo,
        deployment.commit_sha,
        deployment.github_pr_number,
        triggerUrl,
        deployment.workflow_trigger_config,
        undefined,
        deployment.deployment_source === 'nais_apply' ? (deployment.github_repo_id ?? undefined) : undefined,
        true,
      )
      if (result.outcome) {
        await recordAutomaticChecksOutcome(
          deployment.id,
          deployment.checks_basis,
          result.outcome,
          deployment.checks_retry_count,
          getGitHubRetryAt(),
          result.commitChecks,
        )
      }
      fetched++
    } catch (error) {
      errors++
      if (deployment.checks_basis) {
        await recordAutomaticChecksOutcome(
          deployment.id,
          deployment.checks_basis,
          'technical_error',
          deployment.checks_retry_count,
          getGitHubRetryAt(),
        )
      }
      logger.error(`❌ Error refreshing pending checks for deployment ${deployment.id}:`, error)
    }

    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  return { fetched, errors }
}

export async function verifyDeploymentsFourEyes(
  { automatic = false, ...filters }: DeploymentFilters & { limit?: number; automatic?: boolean } = {},
  blockingCandidates: SiblingWork[] = [],
): Promise<{
  verified: number
  failed: number
  skipped: number
  remaining: number
}> {
  logger.info(`🔍 Starting GitHub verification for deployments (limit: ${filters?.limit})`)

  const deploymentsToVerify = await getAllDeployments({
    ...filters,
    only_missing_four_eyes: true,
    per_page: 10000, // Get all deployments, not just first 20
  })

  const needsVerification = deploymentsToVerify.filter(
    (d) =>
      !isApprovedStatus(d.four_eyes_status ?? '') &&
      d.four_eyes_status !== 'pending_sibling_resolution' &&
      d.four_eyes_status !== 'legacy' &&
      ORDINARY_VERIFICATION_STATUSES.includes(d.four_eyes_status ?? ''),
  )

  let pendingBaselineEligibleAppIds: Set<number> | null = null
  const pendingBaselines = needsVerification.filter((d) => d.four_eyes_status === 'pending_baseline')
  if (!automatic && pendingBaselines.length > 0) {
    const appIds = [...new Set(pendingBaselines.map((d) => d.monitored_app_id))]
    pendingBaselineEligibleAppIds = await getPendingBaselineAutoVerifyEligibleAppIds(appIds)
  }

  const due = automatic
    ? await getDueAutomaticVerifications(
        needsVerification
          .filter(
            (d) =>
              d.commit_sha &&
              (d.commit_sha.startsWith('refs/') ||
                (d.default_branch &&
                  d.detected_github_owner &&
                  d.detected_github_repo_name &&
                  (d.deployment_source !== 'nais_apply' || d.repository_id != null))),
          )
          .map(({ id }) => id),
      )
    : null
  const filtered = needsVerification.filter((d) =>
    due
      ? due.has(d.id)
      : d.four_eyes_status !== 'pending_baseline' || pendingBaselineEligibleAppIds?.has(d.monitored_app_id),
  )

  const prioritized = filtered.sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime() || a.id - b.id,
  )

  const toVerify = filters?.limit ? prioritized.slice(0, filters.limit) : prioritized

  logger.info(`📋 Found ${toVerify.length} deployments needing verification`)

  let verified = 0
  let failed = 0
  let skipped = 0
  let processedCount = 0
  let rateLimitHit = false

  for (const deployment of toVerify) {
    const rateLimitRemaining = getGitHubRateLimitRemaining()
    if (rateLimitRemaining !== null && rateLimitRemaining < RATE_LIMIT_SAFETY_BUFFER) {
      logger.warn(`⚠️  GitHub rate limit near exhaustion (${rateLimitRemaining} remaining), stopping verification run`)
      rateLimitHit = true
      break
    }

    processedCount++
    const deploymentReference =
      deployment.deployment_source_id ?? deployment.nais_deployment_id ?? String(deployment.id)
    const attempt = due
      ? (await getDueAutomaticVerifications([deployment.id], deployment)).get(deployment.id)
      : undefined
    if (due && !attempt) continue

    try {
      logger.info(`🔍 Verifying deployment ${deploymentReference}...`)

      if (!deployment.commit_sha) {
        logger.info(`⏭️  Skipping deployment without commit SHA: ${deploymentReference}`)
        skipped++
        continue
      }

      if (deployment.commit_sha.startsWith('refs/')) {
        logger.info(
          `⚠️  Invalid commit SHA (ref instead of SHA): ${deployment.commit_sha} - marking as legacy for manual lookup`,
        )
        await updateDeploymentFourEyes(
          deployment.id,
          {
            fourEyesStatus: 'legacy',
            githubPrNumber: null,
            githubPrUrl: null,
          },
          { changeSource: 'sync' },
        )
        skipped++
        continue
      }

      if (!deployment.default_branch) {
        skipped++
        continue
      }

      if (
        await isAppBlockedByRunningJob(deployment.monitored_app_id, VERIFICATION_DIFF_CONFLICT_GROUP, getCurrentJobId())
      ) {
        logger.info(
          `⏳ Skipping deployment ${deploymentReference} — a reverify or refresh job is currently running for its app or repository`,
        )
        skipped++
        continue
      }

      const { commit_sha: commitSha, default_branch: defaultBranch } = deployment
      let input: VerificationInput | undefined
      const result = await runWithDeploymentLogContext(deploymentLogContext(deployment, 'verify_deployment'), () =>
        verifySingleDeployment(
          deployment.id,
          commitSha,
          `${deployment.detected_github_owner}/${deployment.detected_github_repo_name}`,
          deployment.environment_name,
          deployment.trigger_url,
          defaultBranch,
          deployment.monitored_app_id,
          deployment.commit_coauthor_usernames != null,
          attempt
            ? (fetched) => {
                input = fetched
              }
            : undefined,
        ),
      )

      if (result === 'commit_not_found') {
        if (attempt && deployment.four_eyes_status) {
          await recordAutomaticVerificationAttempt(deployment.id, deployment.four_eyes_status, attempt, false)
        }
        skipped++
        continue
      }

      if (attempt) {
        const status = result ?? deployment.four_eyes_status
        if (status) {
          if (status === 'pending_sibling_resolution' && input?.previousDeployment) {
            await recordInitialSiblingCandidate(deployment.id, input.previousDeployment.id)
          }
          const retry = !result || !input || requiresAutomaticRetry(result, input)
          const retryAfter = retry ? getGitHubRetryAt() : null
          const predecessor = input?.automaticPreviousDeploymentId
          await recordAutomaticVerificationAttempt(
            deployment.id,
            status,
            attempt,
            retry,
            retryAfter,
            predecessor,
            input?.previousDeploymentRateLimited,
          )
        }
      }

      if (result && result !== 'error') {
        verified++

        try {
          const freshDeployment = await getDeploymentById(deployment.id)
          if (freshDeployment) {
            const commitInfos = extractCommitInfos(freshDeployment as Parameters<typeof extractCommitInfos>[0])
            if (commitInfos.length > 0) {
              await autoLinkGoalKeywords(
                freshDeployment.id,
                freshDeployment.team_slug,
                freshDeployment.monitored_app_id,
                commitInfos,
              )
            }

            const prCreator = (freshDeployment as { github_pr_data?: { creator?: { username?: string } } | null })
              .github_pr_data?.creator?.username
            if (isDependabotUser(prCreator)) {
              await autoLinkDependabotGoal(
                freshDeployment.id,
                freshDeployment.team_slug,
                freshDeployment.monitored_app_id,
                new Date(freshDeployment.created_at),
              )
            }
          }
        } catch (e) {
          logger.warn(`⚠️  Goal auto-linking failed for deployment ${deployment.id}`, {
            error: e instanceof Error ? e.message : String(e),
            stack: e instanceof Error ? e.stack : undefined,
          })
        }
      } else {
        skipped++
      }

      await new Promise((resolve) => setTimeout(resolve, 100))
    } catch (error) {
      logger.error(`❌ Error verifying deployment ${deployment.nais_deployment_id}:`, error)
      failed++

      if (error instanceof Error && error.message.includes('rate limit')) {
        if (attempt && deployment.four_eyes_status) {
          await recordAutomaticVerificationAttempt(
            deployment.id,
            deployment.four_eyes_status,
            attempt,
            true,
            getGitHubRetryAt(),
          )
        }
        logger.warn('⚠️  GitHub rate limit reached, stopping verification run')
        rateLimitHit = true
        break
      }
    }
  }

  const siblingStats = { woken: 0, applied: 0, unchanged: 0, stale: 0, deferred: 0, waiters: 0, candidates: 0 }
  if (filters?.monitored_app_id) {
    const siblingStartedAt = Date.now()
    if (!automatic) siblingStats.woken = await wakeChangedSiblingWaiters(filters.monitored_app_id)
    const waiters = automatic
      ? await getDueSiblingWaiters(filters.monitored_app_id, true)
      : await getDueSiblingWaiters(filters.monitored_app_id)
    const queueStats = await getSiblingQueueStats(filters.monitored_app_id)
    const dbDurationMs = Date.now() - siblingStartedAt
    if (queueStats.unavailable > 0) {
      logger.warn('Sibling waiters require metadata resolution or explicit admin action', {
        monitoredAppId: filters.monitored_app_id,
        unavailable: queueStats.unavailable,
      })
    }
    for (const { work, candidate } of [
      ...waiters.map((work) => ({ work, candidate: false })),
      ...blockingCandidates
        .filter((work) => work.monitored_app_id === filters.monitored_app_id)
        .map((work) => ({ work, candidate: true })),
    ]) {
      const attempt = automatic ? (await getDueAutomaticVerifications([work.id])).get(work.id) : undefined
      if (automatic && !attempt) continue
      const remainingQuota = getGitHubRateLimitRemaining()
      if (
        (remainingQuota !== null && remainingQuota < RATE_LIMIT_SAFETY_BUFFER) ||
        (await isAppBlockedByRunningJob(work.monitored_app_id, VERIFICATION_DIFF_CONFLICT_GROUP, getCurrentJobId()))
      ) {
        if (attempt) {
          await recordAutomaticVerificationAttempt(
            work.id,
            work.four_eyes_status,
            attempt,
            false,
            getGitHubRetryAt(),
            undefined,
            true,
          )
        } else {
          await deferSiblingWork(work, candidate, siblingDeferUntil(work, false))
        }
        siblingStats.deferred++
        continue
      }
      if (candidate) siblingStats.candidates++
      else siblingStats.waiters++
      await runWithDeploymentLogContext(
        {
          ...deploymentLogContext(work, 'verify_sibling'),
          sibling_verification_role: candidate ? 'blocking_candidate' : 'waiter',
        },
        async () => {
          try {
            const outcome = attempt
              ? await runSiblingVerification(work, candidate, attempt)
              : await runSiblingVerification(work, candidate)
            siblingStats[outcome]++
          } catch (error) {
            logger.error('Sibling verification attempt failed', { deploymentId: work.id, error })
            if (attempt) {
              await recordAutomaticVerificationAttempt(
                work.id,
                work.four_eyes_status,
                attempt,
                true,
                getGitHubRetryAt(),
              )
            } else {
              await deferSiblingWork(work, candidate, siblingDeferUntil(work), true)
            }
            siblingStats.deferred++
          }
        },
      )
    }
    logger.info('Sibling verification cycle complete', {
      monitoredAppId: filters.monitored_app_id,
      ...siblingStats,
      ...queueStats,
      dbDurationMs,
      durationMs: Date.now() - siblingStartedAt,
    })
    verified += siblingStats.applied + siblingStats.unchanged
    try {
      await syncDeploymentCoauthors(filters.monitored_app_id)
    } catch (error) {
      logger.warn('Could not sync deployment coauthors', { monitoredAppId: filters.monitored_app_id, error })
    }
  }

  const remaining = Math.max(0, filtered.length - processedCount)

  logger.info(`✅ Verification complete:`, {
    verified,
    failed,
    skipped,
    remaining,
    rateLimitHit,
  })

  return {
    verified,
    failed,
    skipped,
    remaining,
  }
}

async function verifySingleDeployment(
  deploymentId: number,
  commitSha: string,
  repository: string,
  environmentName: string,
  triggerUrl?: string | null,
  baseBranch: string = 'main',
  monitoredAppId?: number,
  trackCoauthors = false,
  onInput?: (input: VerificationInput) => void,
): Promise<VerificationResult['status'] | 'commit_not_found' | null> {
  if (!monitoredAppId) {
    logger.warn(`⚠️  verifySingleDeployment requires monitoredAppId`)
    return null
  }

  try {
    const result = await runVerification(deploymentId, {
      commitSha,
      repository,
      environmentName,
      baseBranch,
      monitoredAppId,
      triggerUrl,
      ...(trackCoauthors ? { trackCoauthors } : {}),
      ...(onInput ? { onInput, skipMissingCommit: true } : {}),
    })

    return result.status
  } catch (error) {
    if (error instanceof DeploymentCommitNotFoundError) {
      logger.info(error.message, { deployment_id: deploymentId })
      return 'commit_not_found'
    }
    const message = `❌ Error in verifySingleDeployment for deployment ${deploymentId}:`
    if (error instanceof PrRawSnapshotUnicodeError) {
      logger.error(message, {
        deployment_id: deploymentId,
        ...error.diagnostics,
        error: error.message,
        stack_trace: error.stack,
      })
    } else {
      logger.error(message, error)
    }

    if (error instanceof Error && error.message.includes('rate limit')) {
      logger.warn('⚠️  GitHub rate limit reached, stopping verification')
      throw error
    }

    return null
  }
}

export function extractCommitInfos(deployment: {
  title?: string | null
  created_at: string | Date
  unverified_commits?: Array<{ message?: string; date?: string }> | null
  github_pr_data?: {
    title?: string
    head_branch?: string
    commits?: Array<{ commit?: { message?: string }; message?: string; sha?: string; date?: string }>
  } | null
}): Array<{ message: string; date: Date }> {
  const infos: Array<{ message: string; date: Date }> = []
  const deployDate = new Date(deployment.created_at)

  if (deployment.title) {
    infos.push({ message: deployment.title, date: deployDate })
  }

  if (deployment.github_pr_data?.head_branch) {
    infos.push({ message: deployment.github_pr_data.head_branch, date: deployDate })
  }

  if (Array.isArray(deployment.unverified_commits)) {
    for (const c of deployment.unverified_commits) {
      if (c.message) {
        infos.push({ message: c.message, date: c.date ? new Date(c.date) : deployDate })
      }
    }
  }

  if (deployment.github_pr_data?.commits) {
    for (const c of deployment.github_pr_data.commits) {
      const message = c.message ?? c.commit?.message
      if (message) {
        infos.push({ message, date: c.date ? new Date(c.date) : deployDate })
      }
    }
  }

  return infos
}
