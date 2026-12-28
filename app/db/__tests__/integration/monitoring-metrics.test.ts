import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { closePool, getPool } from '../../connection.server'
import { readMonitoringMetrics, readRepositoryFourEyesMetrics } from '../../monitoring-metrics.server'
import { REPOSITORY_CODE_DELIVERY_ASSESSMENT_VERSION } from '../../repository-code-delivery-assessment-sync.server'
import {
  seedApp,
  seedApplicationRepository,
  seedDeployment,
  seedDevTeam,
  seedRepository,
  seedSection,
  truncateAllTables,
} from './helpers'

afterEach(async () => {
  await truncateAllTables(getPool())
})

afterAll(closePool)

describe('monitoring metrics database snapshot', () => {
  it('returns numeric zeros when there is no monitoring data', async () => {
    expect(await readMonitoringMetrics()).toEqual({
      monitoredApplications: 0,
      registeredDeployments: 0,
      repositoryCodeDeliveries: 0,
      repositorySnapshotsCompleted: 0,
      repositorySnapshotsPermanentlyFailed: 0,
      repositoryDeploymentsWithoutCodeDelivery: 0,
      deploymentsWithoutKeyResult: 0,
      deploymentsInAuditPeriod: 0,
      appDeploymentsWithoutFourEyes: 0,
      appDeploymentsWithResolvedFourEyes: 0,
    })
    expect(await readRepositoryFourEyesMetrics()).toEqual({ withoutFourEyes: 0, withResolvedFourEyes: 0 })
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
      registeredDeployments: 4,
      repositoryCodeDeliveries: 5,
      repositorySnapshotsCompleted: 1,
      repositorySnapshotsPermanentlyFailed: 1,
      repositoryDeploymentsWithoutCodeDelivery: 1,
      deploymentsWithoutKeyResult: 4,
      deploymentsInAuditPeriod: 4,
      appDeploymentsWithoutFourEyes: 0,
      appDeploymentsWithResolvedFourEyes: 0,
    })
  })

  it('counts deployments within the audit period unless they have an active key-result link', async () => {
    const pool = getPool()
    const app = { teamSlug: 'team-a', appName: 'app-a', environment: 'prod-gcp' }
    const monitoredAppId = await seedApp(pool, app)
    const repository = { githubRepoId: '123', githubOwner: 'navikt', githubRepoName: 'repo-a' }
    await seedRepository(pool, { ...repository, auditStartYear: 2026 })
    await seedApplicationRepository(pool, {
      githubRepoId: repository.githubRepoId,
      githubOwner: repository.githubOwner,
      githubRepo: repository.githubRepoName,
      monitoredAppId,
    })
    const deployment = { ...app, monitoredAppId, createdAt: new Date('2026-01-01T00:00:00Z') }
    await seedDeployment(pool, { ...deployment, createdAt: new Date('2025-12-31T20:00:00Z') })
    const linked = await seedDeployment(pool, deployment)
    const inactiveLink = await seedDeployment(pool, deployment)
    const objectiveOnly = await seedDeployment(pool, deployment)
    const externalOnly = await seedDeployment(pool, deployment)
    await seedDeployment(pool, deployment)

    const sectionId = await seedSection(pool, 'section-a')
    const devTeamId = await seedDevTeam(pool, 'team-a', undefined, sectionId)
    const { rows: boards } = await pool.query<{ id: number }>(
      `INSERT INTO boards (dev_team_id, title, period_type, period_start, period_end, period_label)
       VALUES ($1, 'Board', 'tertiary', '2026-01-01', '2026-04-30', 'T1 2026') RETURNING id`,
      [devTeamId],
    )
    const { rows: objectives } = await pool.query<{ id: number }>(
      `INSERT INTO board_objectives (board_id, title, sort_order)
       VALUES ($1, 'Objective', 0) RETURNING id`,
      [boards[0].id],
    )
    const { rows: keyResults } = await pool.query<{ id: number }>(
      `INSERT INTO board_key_results (objective_id, title, sort_order)
       VALUES ($1, 'Key result', 0) RETURNING id`,
      [objectives[0].id],
    )
    await pool.query(
      `INSERT INTO deployment_goal_links (deployment_id, key_result_id, objective_id, external_url, is_active, link_method)
       VALUES ($1, $5, NULL, NULL, true, 'manual'),
              ($2, $5, NULL, NULL, false, 'manual'),
              ($3, NULL, $6, NULL, true, 'manual'),
              ($4, NULL, NULL, 'https://example.com', true, 'manual')`,
      [linked, inactiveLink, objectiveOnly, externalOnly, keyResults[0].id, objectives[0].id],
    )

    expect(await readMonitoringMetrics()).toMatchObject({
      registeredDeployments: 6,
      deploymentsWithoutKeyResult: 4,
      deploymentsInAuditPeriod: 5,
    })
  })

  it('counts only confirmed app-view gaps in the audit period and drops deployments once approved', async () => {
    const pool = getPool()
    const app = { teamSlug: 'team-a', appName: 'app-a', environment: 'prod-gcp' }
    const monitoredAppId = await seedApp(pool, app)
    await seedRepository(pool, {
      githubRepoId: '123',
      githubOwner: 'navikt',
      githubRepoName: 'repo-a',
      auditStartYear: 2026,
    })
    await seedApplicationRepository(pool, {
      githubRepoId: '123',
      githubOwner: 'navikt',
      githubRepo: 'repo-a',
      monitoredAppId,
    })
    const deployment = { ...app, monitoredAppId, createdAt: new Date('2026-01-01T00:00:00Z') }
    const unapproved = await seedDeployment(pool, { ...deployment, fourEyesStatus: 'unverified_commits' })
    await seedDeployment(pool, {
      ...deployment,
      createdAt: new Date('2025-12-31T20:00:00Z'),
      fourEyesStatus: 'direct_push',
    })
    for (const fourEyesStatus of ['pending', 'unverifiable', 'error', 'legacy', 'approved']) {
      await seedDeployment(pool, { ...deployment, fourEyesStatus })
    }

    expect(await readMonitoringMetrics()).toMatchObject({
      appDeploymentsWithoutFourEyes: 1,
      appDeploymentsWithResolvedFourEyes: 2,
    })
    await pool.query("UPDATE deployments SET four_eyes_status = 'manually_approved' WHERE id = $1", [unapproved])
    expect(await readMonitoringMetrics()).toMatchObject({
      appDeploymentsWithoutFourEyes: 0,
      appDeploymentsWithResolvedFourEyes: 2,
    })
  })
})
