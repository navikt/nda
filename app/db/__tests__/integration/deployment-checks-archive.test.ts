import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getDeploymentsDueForChecksArchive, saveDeploymentChecksArchive } from '~/db/deployment-checks-archive.server'
import { seedApp, seedDeployment, seedRepository } from './helpers'

let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
})

afterAll(async () => {
  await pool.end()
})

describe('deployment checks archive', () => {
  it('queues only new rows regardless of deployment age or approval status, and preserves raw observations', async () => {
    const app = { teamSlug: 'team-fjord', appName: 'glad-fjord', environment: 'prod-gcp' }
    const monitoredAppId = await seedApp(pool, app)
    const repositoryId = await seedRepository(pool, {
      githubRepoId: '900',
      githubOwner: 'navikt',
      githubRepoName: 'glad-fjord',
    })
    const sha = 'a'.repeat(40)
    const deployment = {
      ...app,
      monitoredAppId,
      commitSha: sha.toUpperCase(),
      createdAt: new Date('2026-01-01'),
      fourEyesStatus: 'error',
    }
    const existing = await seedDeployment(pool, deployment)
    const newlyRegistered = await seedDeployment(pool, deployment)
    const unresolved = await seedDeployment(pool, deployment)
    await pool.query('UPDATE deployments SET repository_id = $1 WHERE id = ANY($2::int[])', [
      repositoryId,
      [existing, newlyRegistered],
    ])
    await pool.query('UPDATE deployments SET checks_archive_due_at = NULL WHERE id = $1', [existing])

    expect(await getDeploymentsDueForChecksArchive(25)).toEqual([{ id: newlyRegistered, githubRepoId: '900', sha }])

    const observedAt = new Date('2026-12-28T12:00:00Z')
    const running = { id: 20, status: 'in_progress', started_at: '2026-01-01T11:00:00Z' }
    const completed = { ...running, status: 'completed', conclusion: 'failure', completed_at: '2026-01-01T11:05:00Z' }
    await saveDeploymentChecksArchive([existing, newlyRegistered, unresolved], '900', sha, observedAt, [running], 24)
    expect(await getDeploymentsDueForChecksArchive(25)).toEqual([])
    await pool.query('UPDATE deployments SET checks_archive_due_at = now() WHERE id = $1', [newlyRegistered])
    await saveDeploymentChecksArchive([newlyRegistered], '900', sha, observedAt, [completed], 1)

    const { rows: snapshots } = await pool.query('SELECT sha, data FROM github_deployment_checks_archive ORDER BY id')
    expect(snapshots).toEqual([
      { sha, data: [running] },
      { sha, data: [completed] },
    ])
    const { rows: deployments } = await pool.query(
      `SELECT d.id, d.four_eyes_status, a.data
       FROM deployments d
       LEFT JOIN github_deployment_checks_archive a ON a.id = d.checks_archive_snapshot_id
       WHERE d.id = ANY($1::int[])
       ORDER BY d.id`,
      [[existing, newlyRegistered, unresolved]],
    )
    expect(deployments).toEqual([
      { id: existing, four_eyes_status: 'error', data: null },
      { id: newlyRegistered, four_eyes_status: 'error', data: [completed] },
      { id: unresolved, four_eyes_status: 'error', data: null },
    ])
    expect(await getDeploymentsDueForChecksArchive(25)).toEqual([])
  })
})
