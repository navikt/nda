import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { closePool, getPool } from '../../connection.server'
import { readMonitoringMetrics } from '../../monitoring-metrics.server'
import { REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION } from '../../repository-code-delivery-assessment-sync.server'
import { seedApp, seedDeployment, seedRepository, truncateAllTables } from './helpers'

afterEach(async () => {
  await truncateAllTables(getPool())
})

afterAll(closePool)

describe('monitoring metrics database snapshot', () => {
  it('returns numeric zeros when there is no monitoring data', async () => {
    expect(await readMonitoringMetrics()).toEqual({
      monitoredApplications: 0,
      repositoryCodeDeliveries: 0,
      repositorySnapshotsCompleted: 0,
      repositorySnapshotsPermanentlyFailed: 0,
      repositoryDeploymentsWithoutCodeDelivery: 0,
    })
  })

  it('counts current downloads and outstanding links without counting a shared delivery twice', async () => {
    const pool = getPool()
    const app = { teamSlug: 'team-a', appName: 'app-a', environment: 'prod-gcp' }
    const secondEnvironment = { ...app, environment: 'prod-fss' }
    const monitoredAppId = await seedApp(pool, app)
    const secondAppId = await seedApp(pool, secondEnvironment)
    await seedApp(pool, { ...app, appName: 'inactive-app', isActive: false })

    const repositoryId = await seedRepository(pool, {
      githubRepoId: '123',
      githubOwner: 'navikt',
      githubRepoName: 'repo-a',
    })

    async function createDelivery(head: string): Promise<number> {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO repository_code_deliveries (repository_id, base_sha, head_sha)
         VALUES ($1, $2, $3) RETURNING id`,
        [repositoryId, 'a'.repeat(40), head.repeat(40)],
      )
      return rows[0].id
    }

    const completed = await createDelivery('b')
    const outdated = await createDelivery('c')
    const failed = await createDelivery('d')
    const waiting = await createDelivery('e')
    await createDelivery('f')

    await pool.query(
      `INSERT INTO repository_code_delivery_assessment_sync
         (delivery_id, completed_at, completed_assessment_version, failed_permanently)
       VALUES ($1, now(), $5, false),
              ($2, now(), $5 - 1, false),
              ($3, NULL, $5 - 1, true),
              ($4, NULL, $5, false)`,
      [completed, outdated, failed, waiting, REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION],
    )

    const firstLinked = await seedDeployment(pool, { ...app, monitoredAppId, commitSha: 'b'.repeat(40) })
    const secondLinked = await seedDeployment(pool, {
      ...secondEnvironment,
      monitoredAppId: secondAppId,
      commitSha: 'b'.repeat(40),
    })
    const withoutLink = await seedDeployment(pool, { ...app, monitoredAppId, commitSha: null })
    await seedDeployment(pool, { ...app, monitoredAppId, commitSha: 'e'.repeat(40) })

    await pool.query(
      `UPDATE deployments SET repository_id = $1, repository_code_delivery_id = $2 WHERE id IN ($3, $4)`,
      [repositoryId, completed, firstLinked, secondLinked],
    )
    await pool.query('UPDATE deployments SET repository_id = $1 WHERE id = $2', [repositoryId, withoutLink])

    expect(await readMonitoringMetrics()).toEqual({
      monitoredApplications: 2,
      repositoryCodeDeliveries: 5,
      repositorySnapshotsCompleted: 1,
      repositorySnapshotsPermanentlyFailed: 1,
      repositoryDeploymentsWithoutCodeDelivery: 1,
    })
  })
})
