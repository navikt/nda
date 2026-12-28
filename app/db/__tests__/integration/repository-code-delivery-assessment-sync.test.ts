import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  backfillRepositoryCodeDeliveryAssessmentSyncQueue,
  claimRepositoryCodeDeliveryAssessmentSyncCandidates,
  deferRepositoryCodeDeliveryAssessmentSync,
  enqueueRepositoryCodeDeliveryAssessmentSync,
  getRepositoryCodeDeliveryAssessmentSyncProgress,
  markRepositoryCodeDeliveryAssessmentAssociationCompleted,
  markRepositoryCodeDeliveryAssessmentStackParentsCompleted,
  markRepositoryCodeDeliveryAssessmentSyncCompleted,
  markRepositoryCodeDeliveryAssessmentSyncFailed,
  markRepositoryCodeDeliveryAssessmentSyncStarted,
  REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION,
  releaseUnstartedRepositoryCodeDeliveryAssessmentSync,
} from '../../repository-code-delivery-assessment-sync.server'
import { seedRepository, truncateAllTables } from './helpers'

const SHA_BASE = '1'.repeat(40)
const SHA_HEAD = '2'.repeat(40)

let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
})

afterAll(async () => {
  await pool.end()
})

afterEach(async () => {
  await truncateAllTables(pool)
})

async function createDelivery(): Promise<number> {
  const repositoryId = await seedRepository(pool, {
    githubRepoId: '900',
    githubOwner: 'navikt',
    githubRepoName: 'repo',
    defaultBranch: 'main',
  })
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO repository_code_deliveries (repository_id, base_sha, head_sha)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [repositoryId, SHA_BASE, SHA_HEAD],
  )
  return rows[0].id
}

describe('repository code delivery assessment sync queue', () => {
  it('claims pending and outdated deliveries in retry order under one batch limit', async () => {
    const laterDeliveryId = await createDelivery()
    const {
      rows: [repository],
    } = await pool.query<{ repository_id: number }>(
      'SELECT repository_id FROM repository_code_deliveries WHERE id = $1',
      [laterDeliveryId],
    )
    const {
      rows: [pending, outdated],
    } = await pool.query<{ id: number }>(
      `INSERT INTO repository_code_deliveries (repository_id, base_sha, head_sha)
       VALUES ($1, $2, $3), ($1, $2, $4) RETURNING id`,
      [repository.repository_id, SHA_BASE, '3'.repeat(40), '4'.repeat(40)],
    )
    await pool.query(
      `INSERT INTO repository_code_delivery_assessment_sync
         (delivery_id, next_attempt_at, completed_at, completed_assessment_version)
       VALUES ($1, now() - interval '1 hour', NULL, 0),
              ($2, now() - interval '2 hours', NULL, 0),
              ($3, now() - interval '3 hours', now() - interval '1 day', $4)`,
      [laterDeliveryId, pending.id, outdated.id, REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION - 1],
    )

    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(2)).toEqual([
      expect.objectContaining({ deliveryId: outdated.id, hasPreviousCompletion: true }),
      expect.objectContaining({ deliveryId: pending.id, hasPreviousCompletion: false }),
    ])
    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(2)).toEqual([
      expect.objectContaining({ deliveryId: laterDeliveryId }),
    ])
  })

  it('retries with backoff, defers rate-limited work, and stops after the attempt limit', async () => {
    const deliveryId = await createDelivery()
    await enqueueRepositoryCodeDeliveryAssessmentSync(pool, deliveryId)

    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([
      expect.objectContaining({ deliveryId }),
    ])
    expect(await markRepositoryCodeDeliveryAssessmentSyncFailed(deliveryId, 'transient')).toBe(false)

    const retryState = await pool.query<{
      attempt_count: number
      failed_permanently: boolean
      last_error: string
      next_attempt_at: Date
    }>(
      `SELECT attempt_count, failed_permanently, last_error, next_attempt_at
       FROM repository_code_delivery_assessment_sync
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(retryState.rows[0]).toMatchObject({ attempt_count: 1, failed_permanently: false, last_error: 'transient' })
    expect(retryState.rows[0].next_attempt_at.getTime()).toBeGreaterThan(Date.now())

    await pool.query(
      `UPDATE repository_code_delivery_assessment_sync
       SET attempt_count = 11, next_attempt_at = now()
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([
      expect.objectContaining({ deliveryId }),
    ])
    expect(await markRepositoryCodeDeliveryAssessmentSyncFailed(deliveryId, 'permanent')).toBe(true)
    await pool.query(
      `UPDATE repository_code_delivery_assessment_sync
       SET next_attempt_at = now()
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([])

    await enqueueRepositoryCodeDeliveryAssessmentSync(pool, deliveryId)
    const resetState = await pool.query<{ attempt_count: number; failed_permanently: boolean }>(
      `SELECT attempt_count, failed_permanently
       FROM repository_code_delivery_assessment_sync
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(resetState.rows[0]).toEqual({ attempt_count: 0, failed_permanently: false })

    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([
      expect.objectContaining({ deliveryId }),
    ])
    await deferRepositoryCodeDeliveryAssessmentSync(deliveryId, 'rate limit')
    const deferredState = await pool.query<{ attempt_count: number; locked_until: Date | null; last_error: string }>(
      `SELECT attempt_count, locked_until, last_error
       FROM repository_code_delivery_assessment_sync
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(deferredState.rows[0]).toMatchObject({ attempt_count: 0, locked_until: null, last_error: 'rate limit' })

    await pool.query(
      `UPDATE repository_code_delivery_assessment_sync
       SET next_attempt_at = now()
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)
    await pool.query(
      `UPDATE repository_code_delivery_assessment_sync
       SET completed_at = now(), locked_until = NULL
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([
      expect.objectContaining({ deliveryId }),
    ])
    const reclaimedState = await pool.query<{ completed_at: Date | null; completed_assessment_version: number }>(
      `SELECT completed_at, completed_assessment_version
       FROM repository_code_delivery_assessment_sync
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(reclaimedState.rows[0]).toMatchObject({ completed_at: expect.any(Date), completed_assessment_version: 0 })
    await markRepositoryCodeDeliveryAssessmentSyncStarted(deliveryId)
    const startedState = await pool.query<{ completed_at: Date | null; completed_assessment_version: number }>(
      `SELECT completed_at, completed_assessment_version
       FROM repository_code_delivery_assessment_sync
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(startedState.rows[0]).toEqual({ completed_at: null, completed_assessment_version: 0 })
    await markRepositoryCodeDeliveryAssessmentSyncCompleted(deliveryId, REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION)
    const completedState = await pool.query<{
      completed_at: Date | null
      completed_assessment_version: number
    }>(
      `SELECT completed_at, completed_assessment_version
       FROM repository_code_delivery_assessment_sync
       WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(completedState.rows[0].completed_at).not.toBeNull()
    expect(completedState.rows[0].completed_assessment_version).toBe(REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION)
    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([])
  })

  it('queues deliveries without a legacy tracking start date and keeps progress across rate-limit deferrals', async () => {
    const deliveryId = await createDelivery()

    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([])
    await backfillRepositoryCodeDeliveryAssessmentSyncQueue()
    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([
      expect.objectContaining({ deliveryId }),
    ])

    const sha = '3'.repeat(40)
    await markRepositoryCodeDeliveryAssessmentAssociationCompleted(deliveryId, sha, 17)
    await markRepositoryCodeDeliveryAssessmentStackParentsCompleted(deliveryId, 17, [18, 19])
    await deferRepositoryCodeDeliveryAssessmentSync(deliveryId, 'rate limit')

    const progress = await getRepositoryCodeDeliveryAssessmentSyncProgress(deliveryId)
    expect(progress).toEqual({
      completedAssociationSnapshotIds: { [sha]: 17 },
      completedPullRequestSnapshotIds: {},
      stackParentPullRequestNumbers: { 17: [18, 19] },
    })
  })

  it('releases an unstarted outdated delivery without changing its previous completion, error or retry time', async () => {
    const deliveryId = await createDelivery()
    await enqueueRepositoryCodeDeliveryAssessmentSync(pool, deliveryId)
    const {
      rows: [previous],
    } = await pool.query<{ next_attempt_at: Date; completed_at: Date }>(
      `UPDATE repository_code_delivery_assessment_sync
       SET attempt_count = 2, next_attempt_at = now() - interval '1 hour', last_error = 'previous failure',
           completed_at = now() - interval '1 day', completed_assessment_version = $2
       WHERE delivery_id = $1
       RETURNING next_attempt_at, completed_at`,
      [deliveryId, REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION - 1],
    )

    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([
      expect.objectContaining({ deliveryId }),
    ])
    await releaseUnstartedRepositoryCodeDeliveryAssessmentSync([deliveryId])

    const {
      rows: [released],
    } = await pool.query(
      `SELECT attempt_count, next_attempt_at, completed_at, last_error, locked_until
       FROM repository_code_delivery_assessment_sync WHERE delivery_id = $1`,
      [deliveryId],
    )
    expect(released).toEqual({
      attempt_count: 2,
      next_attempt_at: previous.next_attempt_at,
      completed_at: previous.completed_at,
      last_error: 'previous failure',
      locked_until: null,
    })
    expect(await claimRepositoryCodeDeliveryAssessmentSyncCandidates(1)).toEqual([
      expect.objectContaining({ deliveryId }),
    ])
  })
})
