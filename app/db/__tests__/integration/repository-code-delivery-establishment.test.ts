import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { REPOSITORY_REGISTRATION_SYNC_ADVISORY_LOCK_KEY, withSyncClient } from '~/db/connection.server'
import * as grounds from '~/lib/repository-code-delivery/grounds.server'
import { syncRepositoryCodeDeliveries } from '~/lib/sync/code-delivery-sync.server'
import * as naisSync from '~/lib/sync/nais-sync.server'
import { syncNewDeploymentsWithLock } from '~/lib/sync/scheduler.server'
import { getRepositoryDeploymentsPaginated } from '../../deployment-repository-list.server'
import { getDeploymentRepositoryView } from '../../deployment-repository-view.server'
import { linkDeploymentToRepositoryCodeDelivery } from '../../repository-code-deliveries.server'
import {
  establishCodeDeliveryForDeployment,
  getDeploymentIdsAwaitingCodeDelivery,
  getEstablishmentContext,
} from '../../repository-code-delivery-establishment.server'
import { seedApp, seedApplicationRepository, seedDeployment, seedRepository, truncateAllTables } from './helpers'

const SHA_100 = '1'.repeat(40)
const SHA_101 = '2'.repeat(40)
const SHA_102 = '3'.repeat(40)

let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
})

afterAll(async () => {
  await pool.end()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await truncateAllTables(pool)
})

async function createRepository(options: { tracking?: boolean; githubRepoId?: string } = {}) {
  const githubRepoId = options.githubRepoId ?? '900'
  const repositoryId = await seedRepository(pool, {
    githubRepoId,
    githubOwner: 'navikt',
    githubRepoName: `repo-${githubRepoId}`,
  })
  await pool.query('UPDATE repositories SET code_delivery_tracking = $1 WHERE id = $2', [
    options.tracking ?? true,
    repositoryId,
  ])
  return repositoryId
}

async function createApp(name: string) {
  return seedApp(pool, { teamSlug: 'team-fjord', appName: name, environment: 'prod-gcp' })
}

async function linkApp(appId: number, githubRepoId = '900', status: 'active' | 'historical' = 'active') {
  await seedApplicationRepository(pool, {
    monitoredAppId: appId,
    githubOwner: 'navikt',
    githubRepo: `repo-${githubRepoId}`,
    githubRepoId,
    status,
  })
}

async function setHistoryCheckpoint(appId: number, before = new Date('2099-01-01T00:00:00Z')) {
  await pool.query('UPDATE monitored_applications SET nais_history_complete_before = $2 WHERE id = $1', [appId, before])
}

async function createDeployment(options: {
  appId: number
  appName: string
  repositoryId: number | null
  commitSha: string | null
  createdAt?: Date
}) {
  const deploymentId = await seedDeployment(pool, {
    monitoredAppId: options.appId,
    teamSlug: 'team-fjord',
    appName: options.appName,
    environment: 'prod-gcp',
    commitSha: options.commitSha,
    createdAt: options.createdAt,
  })
  await pool.query('UPDATE deployments SET repository_id = $1 WHERE id = $2', [options.repositoryId, deploymentId])
  return deploymentId
}

async function confirmed(deploymentId: number, baseSha: string | null = null) {
  const { rows } = await pool.query<{ commit_sha: string }>('SELECT commit_sha FROM deployments WHERE id = $1', [
    deploymentId,
  ])
  return { confirmed: true, baseSha, headSha: rows[0]?.commit_sha ?? SHA_100 } as const
}

async function establish(deploymentId: number, baseSha: string | null = null) {
  return establishCodeDeliveryForDeployment(deploymentId, await confirmed(deploymentId, baseSha))
}

async function establishUnresolved(
  deploymentId: number,
  reason: 'ancestry_unknown' | 'ancestry_diverged' | 'ancestry_behind' | 'source_unauthorized' | 'source_unknown',
) {
  const { headSha } = await confirmed(deploymentId)
  return establishCodeDeliveryForDeployment(deploymentId, { confirmed: false, reason, headSha })
}

async function getDeliveries(repositoryId: number) {
  const { rows } = await pool.query<{ id: number; base_sha: string; head_sha: string }>(
    'SELECT id, base_sha, head_sha FROM repository_code_deliveries WHERE repository_id = $1 ORDER BY id',
    [repositoryId],
  )
  return rows
}

async function getUnresolved(deploymentId: number) {
  const { rows } = await pool.query<{ reason: string; resolved_at: Date | null }>(
    'SELECT reason, resolved_at FROM repository_code_delivery_unresolved WHERE deployment_id = $1',
    [deploymentId],
  )
  return rows[0] ?? null
}

async function getLinkedDeliveryId(deploymentId: number) {
  const { rows } = await pool.query<{ repository_code_delivery_id: number | null }>(
    'SELECT repository_code_delivery_id FROM deployments WHERE id = $1',
    [deploymentId],
  )
  return rows[0].repository_code_delivery_id
}

describe('syncRepositoryCodeDeliveries while Nais sync is running', () => {
  it('registers only confirmed history and waits for an older deployment before locking the next interval', async () => {
    const repositoryId = await createRepository()
    const firstApp = await createApp('app-fjord')
    const secondApp = await createApp('app-fjell')
    await linkApp(firstApp)
    await linkApp(secondApp)
    await setHistoryCheckpoint(firstApp)
    await setHistoryCheckpoint(secondApp, new Date('2020-01-02T00:00:00Z'))
    await createDeployment({
      appId: firstApp,
      appName: 'app-fjord',
      repositoryId,
      commitSha: SHA_100,
      createdAt: new Date('2020-01-01T00:00:00Z'),
    })
    const newest = await createDeployment({
      appId: firstApp,
      appName: 'app-fjord',
      repositoryId,
      commitSha: SHA_102,
      createdAt: new Date('2020-01-04T00:00:00Z'),
    })

    vi.spyOn(grounds, 'evaluateEstablishmentGrounds').mockImplementation(async (deploymentId) => {
      const context = await getEstablishmentContext(deploymentId)
      return context && { confirmed: true, baseSha: context.latestDeliveryHeadSha, headSha: context.headSha }
    })
    const register = () =>
      withSyncClient(() => syncRepositoryCodeDeliveries(1), REPOSITORY_REGISTRATION_SYNC_ADVISORY_LOCK_KEY)
    vi.spyOn(naisSync, 'syncNewDeploymentsFromNais').mockImplementation(async () => {
      expect(await register()).toMatchObject({ created: 1, failed: 0 })
      expect(await getLinkedDeliveryId(newest)).toBeNull()
      return { newCount: 0, alertsCreated: 0, stoppedEarly: false }
    })
    vi.spyOn(naisSync, 'syncNaisApplyActivityFromNais').mockImplementation(async () => {
      await createDeployment({
        appId: secondApp,
        appName: 'app-fjell',
        repositoryId,
        commitSha: SHA_101,
        createdAt: new Date('2020-01-03T00:00:00Z'),
      })
      expect(await register()).toMatchObject({ created: 0, failed: 0 })
      expect(await getLinkedDeliveryId(newest)).toBeNull()
      return 1
    })

    const result = await withSyncClient(() =>
      syncNewDeploymentsWithLock(secondApp, 'team-fjord', 'prod-gcp', 'app-fjell'),
    )
    expect(result).toMatchObject({ success: true, result: { naisSourcesComplete: true } })
    expect(await register()).toMatchObject({ created: 2, failed: 0 })
    expect(await getDeliveries(repositoryId)).toEqual([
      expect.objectContaining({ base_sha: SHA_100, head_sha: SHA_100 }),
      expect.objectContaining({ base_sha: SHA_100, head_sha: SHA_101 }),
      expect.objectContaining({ base_sha: SHA_101, head_sha: SHA_102 }),
    ])
  })
})

describe('establishCodeDeliveryForDeployment', () => {
  it('uses the head as base for the first delivery of a repository', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })

    const result = await establish(deploymentId)

    expect(result.outcome).toBe('created')
    expect(await getDeliveries(repositoryId)).toEqual([
      expect.objectContaining({ base_sha: SHA_100, head_sha: SHA_100 }),
    ])
    expect(await getLinkedDeliveryId(deploymentId)).not.toBeNull()
  })

  it('chains deliveries across apps in the same repository', async () => {
    const repositoryId = await createRepository()
    const appA = await createApp('app-a')
    const appB = await createApp('app-b')
    const a100 = await createDeployment({ appId: appA, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const b101 = await createDeployment({ appId: appB, appName: 'app-b', repositoryId, commitSha: SHA_101 })
    const a102 = await createDeployment({ appId: appA, appName: 'app-a', repositoryId, commitSha: SHA_102 })
    const b102 = await createDeployment({ appId: appB, appName: 'app-b', repositoryId, commitSha: SHA_102 })

    await establish(a100)
    await establish(b101, SHA_100)
    const first102 = await establish(a102, SHA_101)
    const second102 = await establish(b102, SHA_101)

    expect(await getDeliveries(repositoryId)).toEqual([
      expect.objectContaining({ base_sha: SHA_100, head_sha: SHA_100 }),
      expect.objectContaining({ base_sha: SHA_100, head_sha: SHA_101 }),
      expect.objectContaining({ base_sha: SHA_101, head_sha: SHA_102 }),
    ])
    expect(first102.outcome).toBe('created')
    expect(second102.outcome).toBe('linked')
    expect(await getLinkedDeliveryId(a102)).toBe(await getLinkedDeliveryId(b102))
    const { rows: queuedDeliveries } = await pool.query<{ delivery_id: number }>(
      `SELECT delivery_id
       FROM repository_code_delivery_assessment_sync
       ORDER BY delivery_id`,
    )
    const expectedDeliveryIds = (await Promise.all([a100, b101, a102].map(getLinkedDeliveryId)))
      .filter((id): id is number => id !== null)
      .sort((a, b) => a - b)
    expect(expectedDeliveryIds).toHaveLength(3)
    expect(queuedDeliveries.map((row) => row.delivery_id)).toEqual(expectedDeliveryIds)
  })

  it('does not move progress back on rollback to a known SHA', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const ids = []
    for (const sha of [SHA_100, SHA_101, SHA_102, SHA_100]) {
      ids.push(await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: sha }))
    }
    const bases = [null, SHA_100, SHA_101, SHA_102]
    for (const [index, id] of ids.entries()) {
      await establish(id, bases[index])
    }

    const sha103 = '4'.repeat(40)
    const next = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: sha103 })
    await establish(next, SHA_102)

    const deliveries = await getDeliveries(repositoryId)
    expect(deliveries).toHaveLength(4)
    expect(deliveries[3]).toEqual(expect.objectContaining({ base_sha: SHA_102, head_sha: sha103 }))
    expect(await getLinkedDeliveryId(ids[3])).toBe(await getLinkedDeliveryId(ids[0]))
  })

  it('keeps a delivery without code approval as base for the next delivery', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const first = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const second = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_101 })

    await establish(first)
    await establish(second, SHA_100)

    expect((await getDeliveries(repositoryId))[1]).toEqual(expect.objectContaining({ base_sha: SHA_100 }))
  })

  it('creates one delivery when the same SHA is established concurrently', async () => {
    const repositoryId = await createRepository()
    const appA = await createApp('app-a')
    const appB = await createApp('app-b')
    const a = await createDeployment({ appId: appA, appName: 'app-a', repositoryId, commitSha: SHA_101 })
    const b = await createDeployment({ appId: appB, appName: 'app-b', repositoryId, commitSha: SHA_101 })

    const results = await Promise.all([establish(a), establish(b)])

    expect(results.map((result) => result.outcome).sort()).toEqual(['created', 'linked'])
    expect(await getDeliveries(repositoryId)).toHaveLength(1)
    expect(await getLinkedDeliveryId(a)).toBe(await getLinkedDeliveryId(b))
  })

  it('does not chain from an unverified chronological predecessor when different SHAs race', async () => {
    const repositoryId = await createRepository()
    const appA = await createApp('app-a')
    const appB = await createApp('app-b')
    const a = await createDeployment({ appId: appA, appName: 'app-a', repositoryId, commitSha: SHA_101 })
    const b = await createDeployment({ appId: appB, appName: 'app-b', repositoryId, commitSha: SHA_102 })

    const results = await Promise.all([establish(a), establish(b)])

    expect(results[0].outcome).toBe('created')
    expect(['created', 'stale_grounds']).toContain(results[1].outcome)
    if (results[1].outcome === 'stale_grounds') {
      expect(await getLinkedDeliveryId(b)).toBeNull()
    } else {
      expect((await getDeliveries(repositoryId)).find((delivery) => delivery.head_sha === SHA_102)?.base_sha).toBe(
        SHA_102,
      )
    }
  })

  it('keeps newer progress when an older delivery is inserted later', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('glad-fjord-api')
    const current = await createDeployment({
      appId,
      appName: 'glad-fjord-api',
      repositoryId,
      commitSha: SHA_102,
      createdAt: new Date('2026-10-03T10:00:00Z'),
    })
    await establish(current)
    const locked = (await getDeliveries(repositoryId))[0]
    const older = await createDeployment({
      appId,
      appName: 'glad-fjord-api',
      repositoryId,
      commitSha: SHA_100,
      createdAt: new Date('2026-10-01T10:00:00Z'),
    })
    await linkApp(appId)
    await setHistoryCheckpoint(appId)
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toContain(older)
    expect((await getEstablishmentContext(older))?.latestDeliveryHeadSha).toBeNull()
    await establish(older)
    const next = await createDeployment({
      appId,
      appName: 'glad-fjord-api',
      repositoryId,
      commitSha: SHA_101,
      createdAt: new Date('2026-10-04T10:00:00Z'),
    })
    expect((await getEstablishmentContext(next))?.latestDeliveryHeadSha).toBe(SHA_102)
    expect(await establish(next, SHA_102)).toMatchObject({ outcome: 'created', baseSha: SHA_102 })
    expect((await getDeliveries(repositoryId)).find((delivery) => delivery.id === locked.id)).toEqual(locked)
  })

  it('rejects grounds confirmed for a different head SHA than the deployment has', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const grounds = await confirmed(deploymentId)
    await pool.query('UPDATE deployments SET commit_sha = $1 WHERE id = $2', [SHA_101, deploymentId])

    expect(await establishCodeDeliveryForDeployment(deploymentId, grounds)).toEqual({ outcome: 'stale_grounds' })
    expect(await getDeliveries(repositoryId)).toEqual([])
    expect(await getLinkedDeliveryId(deploymentId)).toBeNull()
  })

  it('rejects unresolved grounds evaluated for a different head SHA than the deployment has', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    await pool.query('UPDATE deployments SET commit_sha = $1 WHERE id = $2', [SHA_101, deploymentId])

    const result = await establishCodeDeliveryForDeployment(deploymentId, {
      confirmed: false,
      reason: 'ancestry_unknown',
      headSha: SHA_100,
    })

    expect(result).toEqual({ outcome: 'stale_grounds' })
    expect(await getUnresolved(deploymentId)).toBeNull()
  })

  it('rejects stale head grounds before linking to an existing delivery', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const first = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const second = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    await establish(first)
    const grounds = await confirmed(second)
    await pool.query('UPDATE deployments SET commit_sha = $1 WHERE id = $2', [SHA_101, second])

    expect(await establishCodeDeliveryForDeployment(second, grounds)).toEqual({ outcome: 'stale_grounds' })
    expect(await getLinkedDeliveryId(second)).toBeNull()
  })

  it('rejects grounds confirmed against an outdated base', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const first = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const second = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_101 })
    const third = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_102 })
    await establish(first)
    await establish(second, SHA_100)

    expect(await establish(third, SHA_100)).toEqual({
      outcome: 'stale_grounds',
    })
    expect(await getDeliveries(repositoryId)).toHaveLength(2)
  })

  it('registers deployments even when the legacy tracking flag is false', async () => {
    const repositoryId = await createRepository({ tracking: false })
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })

    const result = await establish(deploymentId)

    expect(result).toMatchObject({ outcome: 'created', deliveryId: expect.any(Number) })
    expect(await getLinkedDeliveryId(deploymentId)).toEqual(expect.any(Number))
  })

  it('skips deployments without repository identity', async () => {
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId: null, commitSha: SHA_100 })

    expect(await establish(deploymentId)).toEqual({
      outcome: 'skipped',
      reason: 'missing_repository',
    })
  })

  it.each([null, 'abc123'])('skips deployments without a full commit SHA (%s)', async (commitSha) => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha })

    expect(await establish(deploymentId)).toEqual({
      outcome: 'skipped',
      reason: 'missing_commit_sha',
    })
    expect(await getDeliveries(repositoryId)).toEqual([])
  })

  it.each([
    'ancestry_unknown',
    'ancestry_diverged',
    'ancestry_behind',
    'source_unauthorized',
    'source_unknown',
  ] as const)('does not create or link when grounds are unresolved (%s)', async (reason) => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const established = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const unresolved = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_101 })
    await establish(established)

    expect(await establishUnresolved(unresolved, reason)).toEqual({
      outcome: 'unresolved',
      reason,
    })
    expect(await getDeliveries(repositoryId)).toHaveLength(1)
    expect(await getLinkedDeliveryId(unresolved)).toBeNull()
    expect(await getUnresolved(unresolved)).toEqual({ reason, resolved_at: null })
  })

  it('does not let an unresolved deployment block a later confirmed deployment of the same SHA', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const first = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const second = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })

    await establishUnresolved(first, 'source_unauthorized')
    const result = await establish(second)

    expect(result.outcome).toBe('created')
    expect(await getLinkedDeliveryId(first)).toBeNull()
    expect(await getLinkedDeliveryId(second)).not.toBeNull()
    expect(await getUnresolved(first)).toEqual({ reason: 'source_unauthorized', resolved_at: null })
    expect(await getUnresolved(second)).toBeNull()
  })

  it('updates the reason when the same deployment is unresolved again', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })

    await establishUnresolved(deploymentId, 'ancestry_unknown')
    await establishUnresolved(deploymentId, 'ancestry_diverged')

    expect(await getUnresolved(deploymentId)).toEqual({ reason: 'ancestry_diverged', resolved_at: null })
  })

  it('marks an unresolved deployment as resolved once it is linked', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    await establishUnresolved(deploymentId, 'ancestry_unknown')

    await establish(deploymentId)

    const unresolved = await getUnresolved(deploymentId)
    expect(unresolved?.reason).toBe('ancestry_unknown')
    expect(unresolved?.resolved_at).not.toBeNull()
  })

  it('marks an unresolved deployment as resolved when linked through the public link function', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const first = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const second = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const created = await establish(first)
    await establishUnresolved(second, 'ancestry_unknown')

    await linkDeploymentToRepositoryCodeDelivery(second, (created as { deliveryId: number }).deliveryId)

    expect((await getUnresolved(second))?.resolved_at).not.toBeNull()
  })

  it('marks an unresolved deployment as resolved when it is already linked', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    await establish(deploymentId)
    await pool.query(
      `INSERT INTO repository_code_delivery_unresolved (deployment_id, reason) VALUES ($1, 'ancestry_unknown')`,
      [deploymentId],
    )

    expect((await establish(deploymentId)).outcome).toBe('already_linked')

    expect((await getUnresolved(deploymentId))?.resolved_at).not.toBeNull()
  })

  it('does not register unresolved for skipped deployments', async () => {
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId: null, commitSha: SHA_100 })

    await establishUnresolved(deploymentId, 'ancestry_unknown')

    expect(await getUnresolved(deploymentId)).toBeNull()
  })

  it('does not register unresolved for stale grounds', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })

    await establishCodeDeliveryForDeployment(deploymentId, { confirmed: true, baseSha: SHA_101, headSha: SHA_100 })

    expect(await getUnresolved(deploymentId)).toBeNull()
  })

  it('is idempotent for an already linked deployment', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const first = await establish(deploymentId)

    const second = await establish(deploymentId)

    expect(first.outcome).toBe('created')
    expect(second).toEqual({ outcome: 'already_linked', deliveryId: (first as { deliveryId: number }).deliveryId })
    expect(await getDeliveries(repositoryId)).toHaveLength(1)
  })

  it('revalidates an existing link and rejects a link that no longer matches the deployment', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const deploymentId = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    await establish(deploymentId)
    await pool.query('UPDATE deployments SET commit_sha = $1 WHERE id = $2', [SHA_101, deploymentId])

    await expect(establish(deploymentId)).rejects.toThrow('full head SHA')
  })

  it('keeps delivery chains separate per repository', async () => {
    const repositoryA = await createRepository({ githubRepoId: '901' })
    const repositoryB = await createRepository({ githubRepoId: '902' })
    const appId = await createApp('app-a')
    const a = await createDeployment({ appId, appName: 'app-a', repositoryId: repositoryA, commitSha: SHA_100 })
    const b = await createDeployment({ appId, appName: 'app-a', repositoryId: repositoryB, commitSha: SHA_101 })

    await establish(a)
    await establish(b)

    expect(await getDeliveries(repositoryB)).toEqual([
      expect.objectContaining({ base_sha: SHA_101, head_sha: SHA_101 }),
    ])
  })

  it('rejects unknown deployments', async () => {
    await expect(establish(999999)).rejects.toThrow('was not found')
  })
})

describe('getEstablishmentContext', () => {
  it('returns repository coordinates, latest delivery head and whether the head has a delivery', async () => {
    const repositoryId = await createRepository()
    await pool.query(`UPDATE repositories SET default_branch = 'main' WHERE id = $1`, [repositoryId])
    const appId = await createApp('app-a')
    const first = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const second = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_101 })
    await establish(first)

    expect(await getEstablishmentContext(second)).toEqual({
      repositoryId,
      githubOwner: 'navikt',
      githubRepoName: 'repo-900',
      githubRepoId: 900,
      defaultBranch: 'main',
      headSha: SHA_101,
      latestDeliveryHeadSha: SHA_100,
      headHasDelivery: false,
    })
    expect((await getEstablishmentContext(first))?.headHasDelivery).toBe(true)
  })

  it('reads the context regardless of the legacy flag but requires a repository and a full SHA', async () => {
    const repositoryId = await createRepository({ tracking: false })
    const appId = await createApp('app-a')
    const eligible = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const noRepository = await createDeployment({ appId, appName: 'app-a', repositoryId: null, commitSha: SHA_100 })
    const shortSha = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: 'abc123' })

    expect(await getEstablishmentContext(eligible)).toMatchObject({ repositoryId, headSha: SHA_100 })
    expect(await getEstablishmentContext(noRepository)).toBeNull()
    expect(await getEstablishmentContext(shortSha)).toBeNull()
  })
})

describe('deployment repository comparison', () => {
  it('filters repository coverage before pagination without reusing application status or linking candidates', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('glad-fjord-api')
    const anchor = await createDeployment({ appId, appName: 'glad-fjord-api', repositoryId, commitSha: SHA_100 })
    await establish(anchor)
    const incomplete = await createDeployment({ appId, appName: 'glad-fjord-api', repositoryId, commitSha: SHA_101 })
    await establish(incomplete, SHA_100)
    const unlinked = await createDeployment({ appId, appName: 'glad-fjord-api', repositoryId, commitSha: SHA_100 })
    await pool.query('UPDATE deployments SET four_eyes_status = $1 WHERE monitored_app_id = $2', ['approved', appId])
    const filters = { monitored_app_ids: [appId], four_eyes_status: 'error', per_page: 1, page: 1 }

    const missing = await getRepositoryDeploymentsPaginated(filters, 'missing_link')
    expect(missing.deployments.map((deployment) => deployment.id)).toEqual([unlinked])
    expect(missing.total).toBe(1)
    expect(await getLinkedDeliveryId(unlinked)).toBeNull()
    const pending = await getRepositoryDeploymentsPaginated(filters, 'incomplete')
    expect(pending.deployments.map((deployment) => deployment.id)).toEqual([incomplete])
    expect(pending.repositorySummaries[incomplete]).toEqual({
      status: 'incomplete',
      range: { baseSha: SHA_100, headSha: SHA_101 },
    })
    const shaFiltered = await getRepositoryDeploymentsPaginated({ ...filters, commit_sha: SHA_101 })
    expect(shaFiltered.total).toBe(1)
    expect(shaFiltered.repositorySummaries[incomplete].status).toBe('incomplete')
  })

  it('reads stored links across applications without linking an exact SHA candidate during GET', async () => {
    const repositoryId = await createRepository()
    const firstApp = await createApp('glad-fjord-api')
    const secondApp = await createApp('glad-fjord-web')
    const firstDeployment = await createDeployment({
      appId: firstApp,
      appName: 'glad-fjord-api',
      repositoryId,
      commitSha: SHA_100,
    })
    const secondDeployment = await createDeployment({
      appId: secondApp,
      appName: 'glad-fjord-web',
      repositoryId,
      commitSha: SHA_100,
    })
    await establish(firstDeployment)
    const candidate = await getDeploymentRepositoryView(secondDeployment, null, secondApp)
    expect(candidate?.link).toMatchObject({ state: 'missing', candidate: { headSha: SHA_100 } })
    expect(await getLinkedDeliveryId(secondDeployment)).toBeNull()
    expect(await getDeploymentRepositoryView(secondDeployment, null, firstApp)).toBeNull()

    await establish(secondDeployment)
    const linked = await getDeploymentRepositoryView(secondDeployment, null, secondApp)
    expect(linked?.link).toMatchObject({
      state: 'linked',
      assessment: { status: 'no_changes' },
      deploymentCount: 2,
      canApprove: false,
    })
    expect(await getDeliveries(repositoryId)).toHaveLength(1)
    expect(await getLinkedDeliveryId(secondDeployment)).toBe(await getLinkedDeliveryId(firstDeployment))
  })

  it('uses current application identities without changing historical repository links', async () => {
    const repositoryId = await createRepository()
    const firstApp = await createApp('glad-fjord-api')
    const secondApp = await createApp('glad-fjord-web')
    const firstDeployment = await createDeployment({
      appId: firstApp,
      appName: 'glad-fjord-api',
      repositoryId,
      commitSha: SHA_100,
    })
    const secondDeployment = await createDeployment({
      appId: secondApp,
      appName: 'glad-fjord-web',
      repositoryId,
      commitSha: SHA_100,
    })
    await establish(firstDeployment)
    await establish(secondDeployment)
    await pool.query(
      `UPDATE monitored_applications
       SET team_slug = $1, environment_name = $2, app_name = $3 WHERE id = $4`,
      ['team-elv', 'dev-gcp', 'rask-elv-api', firstApp],
    )
    await pool.query('UPDATE monitored_applications SET app_name = $1 WHERE id = $2', ['rask-elv-web', secondApp])

    const data = await getDeploymentRepositoryView(firstDeployment, null, firstApp)
    expect(data?.deployment).toMatchObject({
      teamSlug: 'team-elv',
      environmentName: 'dev-gcp',
      appName: 'rask-elv-api',
    })
    expect(data?.repository?.id).toBe(repositoryId)
    expect(data?.link).toMatchObject({
      state: 'linked',
      deployments: expect.arrayContaining([
        expect.objectContaining({
          id: firstDeployment,
          teamSlug: 'team-elv',
          environmentName: 'dev-gcp',
          appName: 'rask-elv-api',
        }),
        expect.objectContaining({
          id: secondDeployment,
          teamSlug: 'team-fjord',
          environmentName: 'prod-gcp',
          appName: 'rask-elv-web',
        }),
      ]),
    })
  })
})

describe('getDeploymentIdsAwaitingCodeDelivery', () => {
  const DAY = 24 * 60 * 60 * 1000

  it('invalidates only the affected repo when a newly linked app lacks a checkpoint', async () => {
    const boundary = new Date('2026-12-29T08:00:00Z')
    const repositoryId = await createRepository()
    const otherRepositoryId = await createRepository({ githubRepoId: '901' })
    const appId = await createApp('app-a')
    const newAppId = await createApp('app-b')
    const inactiveAppId = await createApp('inactive-app')
    await pool.query('UPDATE monitored_applications SET is_active = FALSE WHERE id = $1', [inactiveAppId])
    await linkApp(appId)
    await linkApp(appId, '901')
    await linkApp(inactiveAppId, '900', 'historical')
    await setHistoryCheckpoint(appId, boundary)

    const before = new Date(boundary.getTime() - 1)
    const candidate = await createDeployment({
      appId,
      appName: 'app-a',
      repositoryId,
      commitSha: SHA_100,
      createdAt: before,
    })
    const other = await createDeployment({
      appId,
      appName: 'app-a',
      repositoryId: otherRepositoryId,
      commitSha: SHA_100,
      createdAt: before,
    })
    await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_101, createdAt: boundary })
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([candidate, other])

    await linkApp(newAppId, '900', 'historical')
    const older = await createDeployment({
      appId: newAppId,
      appName: 'app-b',
      repositoryId,
      commitSha: SHA_102,
      createdAt: new Date(before.getTime() - 1),
    })
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([other])
    expect(
      await establishCodeDeliveryForDeployment(candidate, await confirmed(candidate), {
        requireCompleteNaisHistory: true,
      }),
    ).toEqual({ outcome: 'stale_grounds' })

    await setHistoryCheckpoint(newAppId, before)
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([older, other])

    await setHistoryCheckpoint(newAppId, boundary)
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([older, candidate, other])
  })

  it('does not use a repo without monitored links or cross a pending Apply event for that repo', async () => {
    const boundary = new Date('2026-12-29T08:00:00Z')
    const activityAt = new Date('2026-12-29T07:00:00Z')
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    const candidate = await createDeployment({
      appId,
      appName: 'app-a',
      repositoryId,
      commitSha: SHA_100,
      createdAt: activityAt,
    })
    await setHistoryCheckpoint(appId, boundary)
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([])
    await linkApp(appId)
    await pool.query(
      `INSERT INTO nais_apply_activity_events (
         monitored_app_id, activity_log_id, created_at, actor, message, resource_name, team_slug, github_actor_claims,
         changed_fields, materialized_at, materialization_retry_at
       ) VALUES ($1, 'apply-retry', $2, 'actor', 'message', 'app-a', 'team-fjord', '{"repositoryID":"900"}',
         '[]', NOW(), NOW())`,
      [appId, activityAt],
    )
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([])
    await pool.query(
      'UPDATE nais_apply_activity_events SET materialization_retry_at = NULL WHERE monitored_app_id = $1',
      [appId],
    )
    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([candidate])
  })

  it('returns historical and new unlinked full-SHA deployments across repositories in creation order per repository', async () => {
    const repositoryId = await createRepository()
    const legacy = await createRepository({ tracking: false, githubRepoId: '901' })
    const appId = await createApp('app-a')
    await linkApp(appId)
    await linkApp(appId, '901')
    await setHistoryCheckpoint(appId)
    const old = await createDeployment({
      appId,
      appName: 'app-a',
      repositoryId,
      commitSha: SHA_100,
      createdAt: new Date(Date.now() - 2 * DAY),
    })

    const later = await createDeployment({
      appId,
      appName: 'app-a',
      repositoryId,
      commitSha: SHA_102,
      createdAt: new Date(Date.now() + 2000),
    })
    const earlier = await createDeployment({
      appId,
      appName: 'app-a',
      repositoryId,
      commitSha: SHA_101,
      createdAt: new Date(Date.now() + 1000),
    })
    const linked = await createDeployment({
      appId,
      appName: 'app-a',
      repositoryId,
      commitSha: SHA_101,
      createdAt: new Date(Date.now() + 3000),
    })
    await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: 'abc123' })
    const fromLegacy = await createDeployment({ appId, appName: 'app-a', repositoryId: legacy, commitSha: SHA_100 })
    await establish(linked)

    const ids = await getDeploymentIdsAwaitingCodeDelivery(100)

    expect(ids).toEqual([old, earlier, later, fromLegacy])
    expect(await getDeploymentIdsAwaitingCodeDelivery(2, [old, earlier])).toEqual([later, fromLegacy])
  })

  it('respects the limit', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    await linkApp(appId)
    await setHistoryCheckpoint(appId)
    for (const [index, sha] of [SHA_100, SHA_101, SHA_102].entries()) {
      await createDeployment({
        appId,
        appName: 'app-a',
        repositoryId,
        commitSha: sha,
        createdAt: new Date(Date.now() + index * 1000),
      })
    }

    expect(await getDeploymentIdsAwaitingCodeDelivery(2)).toHaveLength(2)
  })

  it('excludes open unresolved deployments but retries stale unknown ones', async () => {
    const repositoryId = await createRepository()
    const appId = await createApp('app-a')
    await linkApp(appId)
    await setHistoryCheckpoint(appId)
    const diverged = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_100 })
    const unknownFresh = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_101 })
    const unknownStale = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_102 })
    const sourceUnknownStale = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_102 })
    const unauthorized = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_102 })
    const behind = await createDeployment({ appId, appName: 'app-a', repositoryId, commitSha: SHA_102 })
    await pool.query(
      `INSERT INTO repository_code_delivery_unresolved (deployment_id, reason, updated_at) VALUES
        ($1, 'ancestry_diverged', now() - interval '3 hours'),
        ($2, 'ancestry_unknown', now()),
        ($3, 'ancestry_unknown', now() - interval '3 hours'),
        ($4, 'source_unknown', now() - interval '3 hours'),
        ($5, 'source_unauthorized', now() - interval '3 hours'),
        ($6, 'ancestry_behind', now() - interval '3 hours')`,
      [diverged, unknownFresh, unknownStale, sourceUnknownStale, unauthorized, behind],
    )

    expect(await getDeploymentIdsAwaitingCodeDelivery(100)).toEqual([unknownStale, sourceUnknownStale])
  })
})
