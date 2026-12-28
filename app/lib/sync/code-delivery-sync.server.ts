import {
  backfillRepositoryCodeDeliveryAssessmentSyncQueue,
  claimRepositoryCodeDeliveryAssessmentSyncCandidates,
  deferRepositoryCodeDeliveryAssessmentSync,
  markRepositoryCodeDeliveryAssessmentSyncCompleted,
  markRepositoryCodeDeliveryAssessmentSyncFailed,
  markRepositoryCodeDeliveryAssessmentSyncStarted,
  REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION,
  releaseUnstartedRepositoryCodeDeliveryAssessmentSync,
} from '~/db/repository-code-delivery-assessment-sync.server'
import {
  type EstablishmentOutcome,
  establishCodeDeliveryForDeployment,
  getDeploymentIdsAwaitingCodeDelivery,
} from '~/db/repository-code-delivery-establishment.server'
import { backfillWorkflowRunRepositoryIdsForCodeDeliveries } from '~/db/workflow-run-repository-backfill-coverage.server'
import { getGitHubRateLimitRemaining } from '~/lib/github'
import { getGitHubRequestCount } from '~/lib/github/client.server'
import { logger } from '~/lib/logger.server'
import { ingestRepositoryDeliveryAssessmentSnapshots } from '~/lib/repository-code-delivery/assessment-snapshots.server'
import { evaluateEstablishmentGrounds } from '~/lib/repository-code-delivery/grounds.server'
import {
  assertGitHubRateLimitBudget,
  GitHubRateLimitSafetyBufferReachedError,
  isRepositoryCodeDeliveryRateLimitLow,
} from '~/lib/repository-code-delivery/rate-limit.server'

export const CODE_DELIVERY_SYNC_LIMIT = 100
export const CODE_DELIVERY_ASSESSMENT_SYNC_LIMIT = 10
const CODE_DELIVERY_ASSESSMENT_TIME_BUDGET_MS = 60_000
const CODE_DELIVERY_ASSESSMENT_REQUEST_BUDGET = 200

type AssessmentSyncStop = { reason: 'rate_limit'; message: string } | { reason: 'time_budget' | 'request_budget' }

export interface CodeDeliveryAssessmentSyncResult {
  processed: number
  completed: number
  failed: number
  permanentlyFailed: number
  rateLimited: boolean
}

export async function syncRepositoryCodeDeliveries(
  limit: number = CODE_DELIVERY_SYNC_LIMIT,
): Promise<Record<EstablishmentOutcome['outcome'] | 'failed', number>> {
  const counts = { skipped: 0, unresolved: 0, stale_grounds: 0, already_linked: 0, linked: 0, created: 0, failed: 0 }
  if (isRepositoryCodeDeliveryRateLimitLow(getGitHubRateLimitRemaining())) {
    logger.info('Repository code delivery registration deferred at GitHub rate limit safety buffer')
    return counts
  }

  const updated = await backfillWorkflowRunRepositoryIdsForCodeDeliveries()
  if (updated > 0) {
    logger.info('Repository IDs backfilled before code delivery registration', { updated })
  }
  const deploymentIds = await getDeploymentIdsAwaitingCodeDelivery(limit)

  for (const deploymentId of deploymentIds) {
    try {
      assertGitHubRateLimitBudget()
      const grounds = await evaluateEstablishmentGrounds(deploymentId)
      if (!grounds) {
        counts.skipped++
        continue
      }
      const result = await establishCodeDeliveryForDeployment(deploymentId, grounds)
      counts[result.outcome]++
    } catch (error) {
      if (error instanceof GitHubRateLimitSafetyBufferReachedError) {
        logger.info('Repository code delivery registration deferred at GitHub rate limit safety buffer', {
          reason: error.message,
        })
        break
      }
      counts.failed++
      logger.warn(`⚠️ Code delivery establishment failed for deployment ${deploymentId}`, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (deploymentIds.length > 0) {
    logger.info('📦 Repository code delivery sync complete', counts)
  }
  return counts
}

export async function syncRepositoryCodeDeliveryAssessmentSnapshots(
  limit: number = CODE_DELIVERY_ASSESSMENT_SYNC_LIMIT,
): Promise<CodeDeliveryAssessmentSyncResult> {
  const startedAt = performance.now()
  const initialRequestCount = getGitHubRequestCount()
  const result: CodeDeliveryAssessmentSyncResult = {
    processed: 0,
    completed: 0,
    failed: 0,
    permanentlyFailed: 0,
    rateLimited: false,
  }

  const getStop = (): AssessmentSyncStop | null => {
    const remaining = getGitHubRateLimitRemaining()
    if (isRepositoryCodeDeliveryRateLimitLow(remaining)) {
      return { reason: 'rate_limit', message: new GitHubRateLimitSafetyBufferReachedError(remaining).message }
    }
    if (performance.now() - startedAt >= CODE_DELIVERY_ASSESSMENT_TIME_BUDGET_MS) {
      return { reason: 'time_budget' }
    }
    if (getGitHubRequestCount() - initialRequestCount >= CODE_DELIVERY_ASSESSMENT_REQUEST_BUDGET) {
      return { reason: 'request_budget' }
    }
    return null
  }

  let batches = 0
  let stop = getStop()
  if (!stop) {
    await backfillRepositoryCodeDeliveryAssessmentSyncQueue()
    stop = getStop()
  }
  while (!stop) {
    const candidates = await claimRepositoryCodeDeliveryAssessmentSyncCandidates(limit)
    if (candidates.length === 0) break
    batches++

    for (const [index, candidate] of candidates.entries()) {
      stop = getStop()
      if (!stop) {
        result.processed++
        try {
          if (candidate.hasPreviousCompletion) {
            await markRepositoryCodeDeliveryAssessmentSyncStarted(candidate.deliveryId)
          }
          await ingestRepositoryDeliveryAssessmentSnapshots(candidate.deliveryId)
          await markRepositoryCodeDeliveryAssessmentSyncCompleted(
            candidate.deliveryId,
            REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION,
          )
          result.completed++
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const currentRateLimit = getGitHubRateLimitRemaining()
          if (error instanceof GitHubRateLimitSafetyBufferReachedError) {
            stop = { reason: 'rate_limit', message }
          } else if (isRepositoryCodeDeliveryRateLimitLow(currentRateLimit)) {
            stop = {
              reason: 'rate_limit',
              message: new GitHubRateLimitSafetyBufferReachedError(currentRateLimit).message,
            }
          } else {
            const permanentlyFailed = await markRepositoryCodeDeliveryAssessmentSyncFailed(
              candidate.deliveryId,
              message,
            )
            if (permanentlyFailed) result.permanentlyFailed++
            else result.failed++
            logger.warn(
              `⚠️ Repository delivery assessment snapshot ingestion failed for delivery ${candidate.deliveryId}`,
              {
                error: message,
                permanentlyFailed,
              },
            )
          }
        }
      }

      if (stop) {
        const remainingIds = candidates.slice(index).map(({ deliveryId }) => deliveryId)
        if (stop.reason === 'rate_limit') {
          const { message } = stop
          await Promise.all(
            remainingIds.map((deliveryId) => deferRepositoryCodeDeliveryAssessmentSync(deliveryId, message)),
          )
        } else {
          await releaseUnstartedRepositoryCodeDeliveryAssessmentSync(remainingIds)
        }
        break
      }
    }
    stop ??= getStop()
  }

  result.rateLimited = stop?.reason === 'rate_limit'
  if (batches > 0 || stop) {
    logger.info('📚 Repository code delivery assessment snapshot sync complete', {
      ...result,
      batches,
      stopReason: stop?.reason ?? 'queue_empty',
      durationMs: Math.round(performance.now() - startedAt),
      githubRequests: getGitHubRequestCount() - initialRequestCount,
    })
  }
  return result
}
