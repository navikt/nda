import { Pool } from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  getDeploymentsDueForChecksArchive,
  updateDeploymentsChecksArchive,
} from '~/db/deployment-checks-archive.server'
import {
  cleanupOldSnapshots,
  getLatestDefinitiveChecksRawSnapshot,
  saveChecksRawSnapshot,
} from '~/db/github-data.server'
import type { RawCheckRun } from '~/lib/github/checks-snapshot'
import { seedApp, seedDeployment, seedRepository } from './helpers'

let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
})

afterAll(async () => {
  await pool.end()
})

it('reuses qualifying archived checks while keeping app snapshots and cleanup independent', async () => {
  const app = { teamSlug: 'team-fjord', appName: 'glad-fjord', environment: 'prod-gcp' }
  const monitoredAppId = await seedApp(pool, app)
  const repositoryId = await seedRepository(pool, {
    githubRepoId: '900',
    githubOwner: 'navikt',
    githubRepoName: 'glad-fjord',
  })
  const sha = 'a'.repeat(40)
  const deployment = { ...app, monitoredAppId, commitSha: sha.toUpperCase(), fourEyesStatus: 'error' }
  const older = new Date('2026-01-01')
  const existing = await seedDeployment(pool, { ...deployment, createdAt: older })
  const imported = await seedDeployment(pool, { ...deployment, createdAt: older })
  const later = await seedDeployment(pool, { ...deployment, createdAt: new Date('2026-03-01') })
  await pool.query('UPDATE deployments SET repository_id = $1 WHERE id = ANY($2::int[])', [
    repositoryId,
    [existing, imported, later],
  ])
  await pool.query('UPDATE deployments SET checks_archive_due_at = NULL WHERE id = $1', [existing])

  const apiVersion = { apiVersion: '2022-11-28', apiDeprecatedAt: null, apiSunsetAt: null }
  const appId = await saveChecksRawSnapshot('navikt', 'glad-fjord', 900, sha, null, true, [], apiVersion, older)
  expect(await getDeploymentsDueForChecksArchive(25)).toEqual([
    { id: imported, githubRepoId: '900', sha, reusableSnapshotId: null },
    { id: later, githubRepoId: '900', sha, reusableSnapshotId: null },
  ])

  const client = await pool.connect()
  let snapshotId: number
  try {
    snapshotId = await saveChecksRawSnapshot(
      'navikt',
      'glad-fjord',
      900,
      sha,
      null,
      true,
      [{ id: 20, status: 'completed', conclusion: 'failure' } as RawCheckRun],
      apiVersion,
      new Date('2026-02-01'),
      { deploymentArchive: true, client },
    )
  } finally {
    client.release()
  }
  expect(await getDeploymentsDueForChecksArchive(25)).toEqual([
    { id: imported, githubRepoId: '900', sha, reusableSnapshotId: snapshotId },
    { id: later, githubRepoId: '900', sha, reusableSnapshotId: null },
  ])
  await updateDeploymentsChecksArchive([existing, imported], '900', sha, { snapshotId, maxObservations: 1 })
  const { rows } = await pool.query(
    'SELECT id, checks_archive_snapshot_id, four_eyes_status FROM deployments WHERE id = ANY($1::int[]) ORDER BY id',
    [[existing, imported]],
  )
  expect(rows).toEqual([
    { id: existing, checks_archive_snapshot_id: null, four_eyes_status: 'error' },
    { id: imported, checks_archive_snapshot_id: snapshotId, four_eyes_status: 'error' },
  ])
  expect(await getLatestDefinitiveChecksRawSnapshot('navikt', 'glad-fjord', sha)).toMatchObject({ id: appId })

  expect((await cleanupOldSnapshots({ keepCount: 0, olderThanDays: 0 })).counts.checksRawSnapshotsDeleted).toBe(1)
  const remaining = await pool.query('SELECT id FROM github_checks_raw_snapshots WHERE github_repo_id = $1', [900])
  expect(remaining.rows).toEqual([{ id: snapshotId }])
})
