import {
  backfillRepositoryCodeDeliveryAssessmentSyncQueue,
  claimRepositoryCodeDeliveryAssessmentSyncCandidates,
  deferRepositoryCodeDeliveryAssessmentSync,
  markRepositoryCodeDeliveryAssessmentSyncCompleted,
  markRepositoryCodeDeliveryAssessmentSyncFailed,
  REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION,
  type RepositoryCodeDeliveryAssessmentSyncCandidate,
} from '~/db/repository-code-delivery-assessment-sync.server'
import {
  type EstablishmentOutcome,
  establishCodeDeliveryForDeployment,
  getDeploymentIdsAwaitingCodeDelivery,
} from '~/db/repository-code-delivery-establishment.server'
import { backfillWorkflowRunRepositoryIdsForCodeDeliveries } from '~/db/workflow-run-repository-backfill-coverage.server'
import { getGitHubRateLimitRemaining } from '~/lib/github'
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
const CODE_DELIVERY_REGISTRATION_TIME_BUDGET_MS = 60_000
const CODE_DELIVERY_ASSESSMENT_TIME_BUDGET_MS = 60_000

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
  const startedAt = performance.now()
  const withinBudget = () => performance.now() - startedAt < CODE_DELIVERY_REGISTRATION_TIME_BUDGET_MS
  const attemptedIds: number[] = []
  let batches = 0

  registration: while (withinBudget()) {
    try {
      assertGitHubRateLimitBudget()
      const deploymentIds = await getDeploymentIdsAwaitingCodeDelivery(limit, [...attemptedIds])
      if (deploymentIds.length === 0) break
      batches++

      for (const deploymentId of deploymentIds) {
        if (!withinBudget()) break registration
        assertGitHubRateLimitBudget()
        attemptedIds.push(deploymentId)
        try {
          const grounds = await evaluateEstablishmentGrounds(deploymentId)
          if (!grounds) {
            counts.skipped++
            continue
          }
          const result = await establishCodeDeliveryForDeployment(deploymentId, grounds, {
            requireCompleteNaisHistory: true,
          })
          counts[result.outcome]++
        } catch (error) {
          if (error instanceof GitHubRateLimitSafetyBufferReachedError) throw error
          counts.failed++
          logger.warn(`⚠️ Code delivery establishment failed for deployment ${deploymentId}`, {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    } catch (error) {
      if (!(error instanceof GitHubRateLimitSafetyBufferReachedError)) throw error
      logger.info('Repository code delivery registration deferred at GitHub rate limit safety buffer', {
        reason: error.message,
      })
      break
    }
  }

  if (batches > 0) {
    logger.info('📦 Repository code delivery sync complete', {
      ...counts,
      batches,
      durationMs: Math.round(performance.now() - startedAt),
    })
  }
  return counts
}

export async function syncRepositoryCodeDeliveryAssessmentSnapshots(
  limit: number = CODE_DELIVERY_ASSESSMENT_SYNC_LIMIT,
): Promise<CodeDeliveryAssessmentSyncResult> {
  const startedAt = performance.now()
  const result: CodeDeliveryAssessmentSyncResult = {
    processed: 0,
    completed: 0,
    failed: 0,
    permanentlyFailed: 0,
    rateLimited: false,
  }
  const remaining = getGitHubRateLimitRemaining()
  if (isRepositoryCodeDeliveryRateLimitLow(remaining)) {
    result.rateLimited = true
    logger.info('📚 Repository code delivery assessment snapshot sync skipped at GitHub rate limit safety buffer', {
      remaining,
    })
    return result
  }

  await backfillRepositoryCodeDeliveryAssessmentSyncQueue()

  let batches = 0
  do {
    if (isRepositoryCodeDeliveryRateLimitLow(getGitHubRateLimitRemaining())) {
      result.rateLimited = true
      break
    }
    const candidates = await claimRepositoryCodeDeliveryAssessmentSyncCandidates(limit)
    if (candidates.length === 0) break

    batches++
    await syncAssessmentBatch(candidates, result)
  } while (!result.rateLimited && performance.now() - startedAt < CODE_DELIVERY_ASSESSMENT_TIME_BUDGET_MS)

  if (batches > 0 || result.rateLimited) {
    logger.info('📚 Repository code delivery assessment snapshot sync complete', {
      ...result,
      batches,
      durationMs: Math.round(performance.now() - startedAt),
    })
  }
  return result
}

async function syncAssessmentBatch(
  candidates: RepositoryCodeDeliveryAssessmentSyncCandidate[],
  result: CodeDeliveryAssessmentSyncResult,
): Promise<void> {
  for (const [index, candidate] of candidates.entries()) {
    try {
      assertGitHubRateLimitBudget()
      result.processed++
      await ingestRepositoryDeliveryAssessmentSnapshots(candidate.deliveryId)
      await markRepositoryCodeDeliveryAssessmentSyncCompleted(
        candidate.deliveryId,
        REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION,
      )
      result.completed++
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const currentRateLimit = getGitHubRateLimitRemaining()
      if (
        error instanceof GitHubRateLimitSafetyBufferReachedError ||
        isRepositoryCodeDeliveryRateLimitLow(currentRateLimit)
      ) {
        const reason =
          error instanceof GitHubRateLimitSafetyBufferReachedError
            ? message
            : `GitHub rate limit safety buffer reached (${currentRateLimit} remaining)`
        await deferRepositoryCodeDeliveryAssessmentSync(candidate.deliveryId, reason)
        await Promise.all(
          candidates
            .slice(index + 1)
            .map(({ deliveryId }) => deferRepositoryCodeDeliveryAssessmentSync(deliveryId, reason)),
        )
        result.rateLimited = true
        break
      }
      const permanentlyFailed = await markRepositoryCodeDeliveryAssessmentSyncFailed(candidate.deliveryId, message)
      if (permanentlyFailed) result.permanentlyFailed++
      else result.failed++
      logger.warn(`⚠️ Repository delivery assessment snapshot ingestion failed for delivery ${candidate.deliveryId}`, {
        error: message,
        permanentlyFailed,
      })
    }
  }
}
