import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { closePool } from '~/db/connection.server'
import {
  backfillEligibleWorkflowRunRepositoryIds,
  backfillWorkflowRunRepositoryIdsForCodeDeliveries,
  getWorkflowRunRepositoryBackfillCoverage,
  getWorkflowRunRepositoryBackfillPreview,
} from '~/db/workflow-run-repository-backfill-coverage.server'
import { seedApp, seedApplicationRepository, seedDeployment, seedRepository, truncateAllTables } from './helpers'

const REPOSITORY_GITHUB_ID = '987654321'
const DEPLOYMENT_SHA = 'a'.repeat(40)

let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
})

afterAll(async () => {
  await closePool()
  await pool.end()
})

afterEach(async () => {
  await truncateAllTables(pool)
})

async function seedLegacyDeployment(options: {
  monitoredAppId: number
  teamSlug?: string
  githubOwner?: string
  githubRepo?: string
  runId?: number
  triggerUrl?: string | null
  commitSha?: string
  appName?: string
  environment?: string
}): Promise<number> {
  const deploymentId = await seedDeployment(pool, {
    monitoredAppId: options.monitoredAppId,
    teamSlug: options.teamSlug ?? 'team-repo-backfill',
    appName: options.appName,
    environment: options.environment ?? 'prod-gcp',
    commitSha: options.commitSha ?? DEPLOYMENT_SHA,
    githubOwner: options.githubOwner ?? 'navikt',
    githubRepo: options.githubRepo ?? 'repo-backfill',
    createdAt: new Date('2026-03-27T11:00:00.000Z'),
  })
  await pool.query('UPDATE deployments SET trigger_url = $1 WHERE id = $2', [
    options.triggerUrl === undefined
      ? options.runId
        ? `https://github.com/navikt/repo-backfill/actions/runs/${options.runId}`
        : null
      : options.triggerUrl,
    deploymentId,
  ])
  return deploymentId
}

async function seedWorkflowRun(runId: number, payload: Record<string, unknown>) {
  await pool.query(
    `INSERT INTO github_workflow_runs_raw_snapshots
       (github_repo_id, owner, repo, run_id, api_version, data)
     VALUES ($1, 'navikt', 'repo-backfill', $2, '2022-11-28', $3)`,
    [REPOSITORY_GITHUB_ID, runId, JSON.stringify(payload)],
  )
}

function workflowRun(overrides: Record<string, unknown> = {}) {
  return {
    repository: { id: Number(REPOSITORY_GITHUB_ID) },
    head_repository: { id: Number(REPOSITORY_GITHUB_ID) },
    head_sha: DEPLOYMENT_SHA,
    event: 'push',
    ...overrides,
  }
}

describe('getWorkflowRunRepositoryBackfillCoverage', () => {
  it('counts strict workflow-run matches and separates missing or conflicting evidence without writes', async () => {
    const { rows: indexRows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef
       FROM pg_indexes
       WHERE schemaname = current_schema()
         AND indexname = 'idx_deployments_legacy_repository_lookup'`,
    )
    expect(indexRows).toHaveLength(1)
    expect(indexRows[0]?.indexdef).toContain('WHERE (repository_id IS NULL)')

    const { rows: repositoryIdIndexRows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef
       FROM pg_indexes
       WHERE schemaname = current_schema()
         AND indexname = 'idx_deployments_repository_id'`,
    )
    expect(repositoryIdIndexRows).toHaveLength(1)
    expect(repositoryIdIndexRows[0]?.indexdef).toContain('WHERE (repository_id IS NOT NULL)')

    const appId = await seedApp(pool, {
      teamSlug: 'team-repo-backfill',
      appName: 'repo-backfill-app',
      environment: 'prod-gcp',
    })
    const repositoryId = await seedRepository(pool, {
      githubRepoId: REPOSITORY_GITHUB_ID,
      githubOwner: 'navikt',
      githubRepoName: 'repo-backfill',
    })
    await seedApplicationRepository(pool, {
      monitoredAppId: appId,
      githubOwner: 'navikt',
      githubRepo: 'repo-backfill',
      githubRepoId: REPOSITORY_GITHUB_ID,
    })

    const crossTeamAppId = await seedApp(pool, {
      teamSlug: 'team-repo-backfill-current',
      appName: 'repo-backfill-current-app-name',
      environment: 'dev-gcp',
    })
    await seedApplicationRepository(pool, {
      monitoredAppId: crossTeamAppId,
      githubOwner: 'navikt',
      githubRepo: 'repo-backfill',
      githubRepoId: REPOSITORY_GITHUB_ID,
    })

    const seed = (options: Omit<Parameters<typeof seedLegacyDeployment>[0], 'monitoredAppId'>) =>
      seedLegacyDeployment({ ...options, monitoredAppId: appId })

    await seed({ runId: 1, triggerUrl: 'https://github.com/NAVIKT/REPO-BACKFILL/actions/runs/1' })
    await seedWorkflowRun(1, workflowRun())

    await seed({ runId: 2 })
    await seed({ runId: 3 })
    await seedWorkflowRun(3, workflowRun({ head_sha: 'b'.repeat(40) }))

    await seed({ runId: 4 })
    await seedWorkflowRun(4, workflowRun({ repository: { id: 123 }, head_repository: { id: 123 } }))

    await seed({ runId: 5 })
    await seedWorkflowRun(5, workflowRun({ event: 'pull_request' }))

    await seed({ runId: 6 })
    await seedWorkflowRun(6, workflowRun({ head_repository: { id: 123 } }))

    await seed({ triggerUrl: null })
    await seed({ triggerUrl: 'https://example.com/navikt/repo-backfill/actions/runs/7' })
    await seed({ triggerUrl: `https://github.com/navikt/repo-backfill/actions/runs/${'9'.repeat(40)}` })
    await seed({ triggerUrl: 'https://github.com/navikt/another-repo/actions/runs/8' })

    const crossTeamDeploymentId = await seedLegacyDeployment({
      monitoredAppId: crossTeamAppId,
      teamSlug: 'team-repo-backfill-other',
      appName: 'repo-backfill-historical-app-name',
      environment: 'prod-gcp',
      runId: 10,
    })
    await seedWorkflowRun(10, workflowRun())

    const otherAppId = await seedApp(pool, {
      teamSlug: 'team-other',
      appName: 'other-app',
      environment: 'prod-gcp',
    })
    const otherRepositoryId = await seedRepository(pool, {
      githubRepoId: '123456789',
      githubOwner: 'navikt',
      githubRepoName: 'other-repo',
    })
    await seedApplicationRepository(pool, {
      monitoredAppId: otherAppId,
      githubOwner: 'navikt',
      githubRepo: 'other-repo',
      githubRepoId: '123456789',
    })
    await seedLegacyDeployment({
      monitoredAppId: otherAppId,
      teamSlug: 'team-other',
      githubOwner: 'navikt',
      githubRepo: 'other-repo',
    })

    const result = await getWorkflowRunRepositoryBackfillCoverage('team-repo-backfill')

    expect(result).toEqual([
      {
        repositoryId,
        githubOwner: 'navikt',
        githubRepoName: 'repo-backfill',
        deploymentsWithRepositoryId: 0,
        totalLegacyDeployments: 10,
        eligible: 2,
        noTriggerUrl: 1,
        invalidTriggerUrl: 2,
        triggerUrlMismatch: 1,
        missingSnapshot: 1,
        repositoryMismatch: 1,
        shaMismatch: 1,
        headRepositoryMismatch: 1,
        backfillJob: null,
      },
    ])
    await expect(getWorkflowRunRepositoryBackfillCoverage('team-other')).resolves.toEqual([
      {
        repositoryId: otherRepositoryId,
        githubOwner: 'navikt',
        githubRepoName: 'other-repo',
        deploymentsWithRepositoryId: 0,
        totalLegacyDeployments: 1,
        eligible: 0,
        noTriggerUrl: 1,
        invalidTriggerUrl: 0,
        triggerUrlMismatch: 0,
        missingSnapshot: 0,
        repositoryMismatch: 0,
        shaMismatch: 0,
        headRepositoryMismatch: 0,
        backfillJob: null,
      },
    ])

    const preview = await getWorkflowRunRepositoryBackfillPreview(repositoryId)
    expect(preview).toHaveLength(11)
    expect(preview.filter((deployment) => deployment.teamSlug === 'team-repo-backfill-other')).toEqual([
      expect.objectContaining({
        deploymentId: crossTeamDeploymentId,
        teamSlug: 'team-repo-backfill-other',
        appName: 'repo-backfill-historical-app-name',
        environmentName: 'prod-gcp',
        classification: 'eligible',
        workflowRunId: '10',
      }),
    ])
    expect(preview.filter((deployment) => deployment.classification === 'eligible')).toHaveLength(3)
    expect(new Set(preview.map((deployment) => deployment.deploymentId)).size).toBe(preview.length)

    const { rows } = await pool.query('SELECT count(*)::int AS count FROM deployments WHERE repository_id IS NULL')
    expect(rows[0].count).toBe(12)
  })

  it.each(['push', 'workflow_dispatch', 'pull_request', 'workflow_run', null])(
    'backfills matching repository evidence across teams regardless of event: %s',
    async (event) => {
      const repositoryId = await seedRepository(pool, {
        githubRepoId: REPOSITORY_GITHUB_ID,
        githubOwner: 'navikt',
        githubRepoName: 'repo-backfill',
      })
      const appA = await seedApp(pool, {
        teamSlug: 'team-repo-backfill-a',
        appName: 'repo-backfill-app-a',
        environment: 'prod-gcp',
      })
      const appB = await seedApp(pool, {
        teamSlug: 'team-repo-backfill-b',
        appName: 'repo-backfill-app-b',
        environment: 'dev-gcp',
      })
      await seedApplicationRepository(pool, {
        monitoredAppId: appA,
        githubOwner: 'navikt',
        githubRepo: 'repo-backfill',
        githubRepoId: REPOSITORY_GITHUB_ID,
      })
      await seedApplicationRepository(pool, {
        monitoredAppId: appB,
        githubOwner: 'navikt',
        githubRepo: 'repo-backfill',
        githubRepoId: REPOSITORY_GITHUB_ID,
      })

      const eligibleA = await seedLegacyDeployment({ monitoredAppId: appA, runId: 21 })
      const eligibleB = await seedLegacyDeployment({ monitoredAppId: appB, runId: 22 })
      const mismatchedSha = await seedLegacyDeployment({ monitoredAppId: appA, runId: 23 })
      await seedWorkflowRun(21, workflowRun())
      await seedWorkflowRun(22, workflowRun({ event }))
      await seedWorkflowRun(23, workflowRun({ event, head_sha: 'b'.repeat(40) }))

      await expect(backfillWorkflowRunRepositoryIdsForCodeDeliveries()).resolves.toBe(2)
      await expect(backfillEligibleWorkflowRunRepositoryIds(repositoryId)).resolves.toBe(0)

      await pool.query(
        `INSERT INTO sync_jobs (job_type, repository_id, status, started_at, completed_at)
       VALUES ('backfill_github_repo_ids', $1, 'completed', NOW(), NOW())`,
        [repositoryId],
      )
      const coverage = await getWorkflowRunRepositoryBackfillCoverage('team-repo-backfill-a')
      expect(coverage[0]?.deploymentsWithRepositoryId).toBe(2)

      const { rows } = await pool.query<{ id: number; repository_id: number | null }>(
        `SELECT id, repository_id
       FROM deployments
       WHERE id = ANY($1::int[])
       ORDER BY id`,
        [[eligibleA, eligibleB, mismatchedSha]],
      )
      expect(rows).toEqual([
        { id: eligibleA, repository_id: repositoryId },
        { id: eligibleB, repository_id: repositoryId },
        { id: mismatchedSha, repository_id: null },
      ])
    },
  )
})
