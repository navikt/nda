import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { hasManualReportDeployments } from '../../audit-reports/manual-deployments.server'
import { getRepositoryAuditReportData } from '../../audit-reports/repository-data.server'
import { buildReportData, checkAuditReadiness, getAuditReportData } from '../../audit-reports.server'
import {
  getAllApprovedDeploymentsMissingApprover,
  getApprovedDeploymentsMissingApproverForApps,
  getMissingApproverSummary,
} from '../../verification-diff.server'
import { seedApp, seedAppWithRepo, seedDeployment, seedRepository, truncateAllTables } from './helpers'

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

const PERIOD_START = new Date('2026-01-01T00:00:00Z')
const PERIOD_END = new Date('2026-12-31T23:59:59Z')
const IN_PERIOD = new Date('2026-06-15T10:00:00Z')

async function seedSnapshotOnlyDeployment({
  event = 'workflow_dispatch',
  snapshotRepoId = 7001,
  payloadRepoId = snapshotRepoId,
  runId = 42,
  payloadRunId = runId,
  attempt = 2,
  historicalLink = false,
  reusedName = false,
  directRepository = false,
}: {
  event?: string
  snapshotRepoId?: number
  payloadRepoId?: number
  runId?: number
  payloadRunId?: number
  attempt?: number
  historicalLink?: boolean
  reusedName?: boolean
  directRepository?: boolean
}) {
  const appId = await seedAppWithRepo(pool, {
    teamSlug: 'team-a',
    appName: 'snapshot-app',
    environment: 'prod-gcp',
    githubRepoId: '7001',
    auditStartYear: 2026,
  })
  const deploymentId = await seedDeployment(pool, {
    monitoredAppId: appId,
    teamSlug: 'team-a',
    environment: 'prod-gcp',
    createdAt: IN_PERIOD,
    githubOwner: 'navikt',
    githubRepo: 'snapshot-app',
    commitSha: null,
  })
  await pool.query(`UPDATE deployments SET trigger_url = $1 WHERE id = $2`, [
    'https://github.com/navikt/snapshot-app/actions/runs/42/attempts/2',
    deploymentId,
  ])
  if (directRepository) {
    await pool.query(
      `UPDATE deployments SET repository_id = (SELECT id FROM repositories WHERE github_repo_id = 7001) WHERE id = $1`,
      [deploymentId],
    )
  }
  if (historicalLink) {
    await pool.query(`UPDATE application_repositories SET status = 'historical' WHERE monitored_app_id = $1`, [appId])
    await pool.query(`UPDATE repositories SET github_repo_name = 'renamed' WHERE github_repo_id = 7001`)
  }
  if (reusedName) {
    const otherId = await seedRepository(pool, {
      githubRepoId: '7002',
      githubOwner: 'navikt',
      githubRepoName: 'another-name',
    })
    await pool.query(
      `INSERT INTO repository_name_history (repository_id, github_owner, github_repo_name) VALUES ($1, 'navikt', 'snapshot-app')`,
      [otherId],
    )
  }
  await pool.query(
    `INSERT INTO github_workflow_runs_raw_snapshots (github_repo_id, owner, repo, run_id, run_attempt, api_version, data)
     VALUES ($1, 'navikt', 'snapshot-app', $2, $3, '2022-11-28', $4)`,
    [
      snapshotRepoId,
      runId,
      attempt,
      JSON.stringify({ id: payloadRunId, run_attempt: attempt, event, repository: { id: payloadRepoId } }),
    ],
  )
  return { appId, deploymentId }
}

describe('missing approver detection — checkAuditReadiness', () => {
  it('returns is_ready true and no_deployments true when app has no deployments in period', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(true)
    expect(result.no_deployments).toBe(true)
    expect(result.total_deployments).toBe(0)
  })

  it('blocks when approved deployment has no reviewers and no manual approval', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved_pr',
      githubPrData: { reviewers: [] },
    })

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(false)
    expect(result.missing_approver_count).toBe(1)
    expect(result.missing_approver_deployments).toHaveLength(1)
  })

  it('passes when approved deployment has APPROVED reviewer', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved_pr',
      githubPrData: {
        reviewers: [{ username: 'reviewer1', state: 'APPROVED', submitted_at: '2026-06-15T09:00:00Z' }],
      },
    })

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(true)
    expect(result.missing_approver_count).toBe(0)
  })

  it('passes when approved deployment has manual_approval comment', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })
    const deploymentId = await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'manually_approved',
      githubPrData: { reviewers: [] },
    })

    await pool.query(
      `INSERT INTO deployment_comments (deployment_id, comment_type, comment_text, approved_by)
       VALUES ($1, 'manual_approval', 'Godkjent manuelt', 'admin-user')`,
      [deploymentId],
    )

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(true)
    expect(result.missing_approver_count).toBe(0)
  })

  it('does not flag no_changes, baseline, implicitly_approved, or verified_via_sibling', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })

    for (const status of ['no_changes', 'baseline', 'implicitly_approved', 'verified_via_sibling']) {
      await seedDeployment(pool, {
        monitoredAppId: appId,
        teamSlug: 'team-a',
        environment: 'prod-gcp',
        createdAt: IN_PERIOD,
        fourEyesStatus: status,
        githubPrData: { reviewers: [] },
      })
    }

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(true)
    expect(result.missing_approver_count).toBe(0)
  })

  it('keeps workflow_dispatch separate from approved code and reported without a SHA in both models', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })
    const deploymentId = await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: {
        reviewers: [{ username: 'reviewer1', state: 'APPROVED', submitted_at: '2026-06-15T09:00:00Z' }],
      },
      workflowTriggerConfig: { triggerEvent: 'workflow_dispatch' },
    })

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(true)
    expect(result.no_deployments).toBe(false)
    expect(result.approved_count).toBe(0)
    expect(result.manual_trigger_count).toBe(1)
    const expected = [{ id: deploymentId, date: IN_PERIOD.toISOString(), triggerEvent: 'workflow_dispatch' }]
    expect(result.manualDeployments).toEqual(expected)

    const applicationReport = buildReportData(await getAuditReportData(appId, PERIOD_START, PERIOD_END))
    expect(applicationReport.deployments).toEqual([])
    expect(applicationReport.manualDeployments).toEqual(expected)

    const { reportData, readiness } = await getRepositoryAuditReportData(appId, PERIOD_START, PERIOD_END)
    expect(readiness).toMatchObject({ isReady: true, noDeployments: false, totalDeployments: 1 })
    expect(reportData.deployments).toEqual([])
    expect(reportData.deliveries).toEqual([])
    expect(reportData.manualDeployments).toEqual(expected)
  })

  it('allows reporting repository_dispatch separately even when approver data is missing', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
      workflowTriggerConfig: { triggerEvent: 'repository_dispatch' },
    })

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(true)
    expect(result.missing_approver_count).toBe(0)
    expect(result.manual_trigger_count).toBe(1)
  })

  it.each([
    { event: 'workflow_dispatch', historicalLink: false },
    { event: 'repository_dispatch', historicalLink: true },
  ])('recognizes $event based on the raw snapshot without repository_id or trigger config', async (options) => {
    const { appId, deploymentId } = await seedSnapshotOnlyDeployment(options)
    const manualDeployments = [{ id: deploymentId, date: IN_PERIOD.toISOString(), triggerEvent: options.event }]
    const reportDeployments = [
      { ...manualDeployments[0], githubRunUrl: 'https://github.com/navikt/snapshot-app/actions/runs/42/attempts/2' },
    ]
    expect(await hasManualReportDeployments(appId, PERIOD_START, PERIOD_END)).toBe(true)
    const readiness = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(readiness).toMatchObject({ is_ready: true, manualDeployments, manual_trigger_count: 1 })
    const applicationReport = buildReportData(await getAuditReportData(appId, PERIOD_START, PERIOD_END))
    expect(applicationReport).toMatchObject({ deployments: [], manualDeployments: reportDeployments })
    const repositoryReport = await getRepositoryAuditReportData(appId, PERIOD_START, PERIOD_END)
    expect(repositoryReport.reportData).toMatchObject({ deployments: [], manualDeployments: reportDeployments })
  })

  it('uses the explicit repository identity even if the repository name has been reused', async () => {
    const { appId } = await seedSnapshotOnlyDeployment({ reusedName: true, directRepository: true })
    expect(await hasManualReportDeployments(appId, PERIOD_START, PERIOD_END)).toBe(true)
  })

  it.each([
    { case: 'wrong snapshot repository', snapshotRepoId: 7002 },
    { case: 'wrong repository in payload', payloadRepoId: 7002 },
    { case: 'wrong run', runId: 43 },
    { case: 'wrong run in payload', payloadRunId: 43 },
    { case: 'wrong attempt', attempt: 1 },
    { case: 'ordinary push', event: 'push' },
    { case: 'reused repository name', reusedName: true },
  ])('does not exempt a deployment for $case', async ({ case: _case, ...options }) => {
    const { appId } = await seedSnapshotOnlyDeployment(options)
    expect(await hasManualReportDeployments(appId, PERIOD_START, PERIOD_END)).toBe(false)
    const readiness = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(readiness).toMatchObject({ is_ready: false, manual_trigger_count: 0, pending_count: 1 })
  })

  it('passes when deployment was triggered via push', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-a',
      appName: 'app-a',
      environment: 'prod-gcp',
    })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: {
        reviewers: [{ username: 'reviewer1', state: 'APPROVED', submitted_at: '2026-06-15T09:00:00Z' }],
      },
      workflowTriggerConfig: { triggerEvent: 'push' },
    })

    const result = await checkAuditReadiness(appId, PERIOD_START, PERIOD_END)
    expect(result.is_ready).toBe(true)
    expect(result.manual_trigger_count).toBe(0)
  })
})

describe('missing approver detection — getApprovedDeploymentsMissingApproverForApps', () => {
  it('returns approved deployment with no reviewers', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-b',
      appName: 'app-b',
      environment: 'prod',
    })
    const deploymentId = await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-b',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
    })

    const result = await getApprovedDeploymentsMissingApproverForApps([appId])
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe(deploymentId)
  })

  it('excludes deployment with APPROVED reviewer', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-b',
      appName: 'app-b',
      environment: 'prod',
    })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-b',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved_pr',
      githubPrData: {
        reviewers: [{ username: 'reviewer1', state: 'APPROVED', submitted_at: '2026-06-15T09:00:00Z' }],
      },
    })

    const result = await getApprovedDeploymentsMissingApproverForApps([appId])
    expect(result).toHaveLength(0)
  })

  it('excludes implicitly_approved status', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-b',
      appName: 'app-b',
      environment: 'prod',
    })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-b',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'implicitly_approved',
      githubPrData: { reviewers: [] },
    })

    const result = await getApprovedDeploymentsMissingApproverForApps([appId])
    expect(result).toHaveLength(0)
  })

  it('flags deployment when manual_approval comment is soft-deleted', async () => {
    const appId = await seedApp(pool, {
      teamSlug: 'team-b',
      appName: 'app-b',
      environment: 'prod',
    })
    const deploymentId = await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-b',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'manually_approved',
      githubPrData: { reviewers: [] },
    })

    await pool.query(
      `INSERT INTO deployment_comments (deployment_id, comment_type, comment_text, approved_by, deleted_at)
       VALUES ($1, 'manual_approval', 'Slettet godkjenning', 'admin-user', NOW())`,
      [deploymentId],
    )

    const result = await getApprovedDeploymentsMissingApproverForApps([appId])
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe(deploymentId)
  })
})

describe('missing approver detection — getAllApprovedDeploymentsMissingApprover (global)', () => {
  it('returns missing-approver deployments across multiple apps', async () => {
    const appId1 = await seedApp(pool, { teamSlug: 'team-x', appName: 'app-x', environment: 'prod' })
    const appId2 = await seedApp(pool, { teamSlug: 'team-y', appName: 'app-y', environment: 'prod' })

    const dep1 = await seedDeployment(pool, {
      monitoredAppId: appId1,
      teamSlug: 'team-x',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
    })
    const dep2 = await seedDeployment(pool, {
      monitoredAppId: appId2,
      teamSlug: 'team-y',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved_pr',
      githubPrData: { reviewers: [] },
    })

    const result = await getAllApprovedDeploymentsMissingApprover()
    const ids = result.map((r) => r.id)
    expect(ids).toContain(dep1)
    expect(ids).toContain(dep2)
    expect(result.find((r) => r.id === dep1)?.team_slug).toBe('team-x')
    expect(result.find((r) => r.id === dep2)?.team_slug).toBe('team-y')
  })

  it('excludes deployments with APPROVED reviewer', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-z', appName: 'app-z', environment: 'prod' })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-z',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved_pr',
      githubPrData: {
        reviewers: [{ username: 'reviewer1', state: 'APPROVED', submitted_at: '2026-06-15T09:00:00Z' }],
      },
    })

    const result = await getAllApprovedDeploymentsMissingApprover()
    expect(result.filter((r) => r.team_slug === 'team-z')).toHaveLength(0)
  })

  it('returns team_slug and app_name fields', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-meta', appName: 'app-meta', environment: 'prod' })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-meta',
      appName: 'app-meta',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
    })

    const result = await getAllApprovedDeploymentsMissingApprover()
    const match = result.find((r) => r.team_slug === 'team-meta')
    expect(match).toBeDefined()
    expect(match?.app_name).toBe('app-meta')
  })
})

describe('missing approver refreshes and summaries include Apply', () => {
  it('includes Apply deliveries without an opt-in setting', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-optout', appName: 'app-optout', environment: 'prod-gcp' })
    const applyDeploymentId = await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-optout',
      appName: 'app-optout',
      environment: 'prod-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
    })
    await pool.query(
      `UPDATE deployments
       SET deployment_source = 'nais_apply',
           nais_deployment_id = NULL,
           deployment_source_id = '7001:12345'
       WHERE id = $1`,
      [applyDeploymentId],
    )

    expect(await getApprovedDeploymentsMissingApproverForApps([appId])).toEqual([
      expect.objectContaining({ id: applyDeploymentId }),
    ])
    expect(await getAllApprovedDeploymentsMissingApprover()).toEqual([
      expect.objectContaining({ id: applyDeploymentId }),
    ])
    expect(await getMissingApproverSummary()).toMatchObject({
      total: 1,
      byApp: [
        expect.objectContaining({
          team_slug: 'team-optout',
          environment_name: 'prod-gcp',
          app_name: 'app-optout',
          count: 1,
        }),
      ],
    })
  })
})

describe('missing approver detection — getMissingApproverSummary', () => {
  it('returns total count and per-app breakdown', async () => {
    const appId1 = await seedApp(pool, { teamSlug: 'team-s1', appName: 'app-s1', environment: 'prod' })
    const appId2 = await seedApp(pool, { teamSlug: 'team-s2', appName: 'app-s2', environment: 'prod' })

    await seedDeployment(pool, {
      monitoredAppId: appId1,
      teamSlug: 'team-s1',
      appName: 'app-s1',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
    })
    await seedDeployment(pool, {
      monitoredAppId: appId1,
      teamSlug: 'team-s1',
      appName: 'app-s1',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved_pr',
      githubPrData: { reviewers: [] },
    })
    await seedDeployment(pool, {
      monitoredAppId: appId2,
      teamSlug: 'team-s2',
      appName: 'app-s2',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
    })

    const { total, byApp } = await getMissingApproverSummary()
    expect(total).toBe(3)
    const s1 = byApp.find((a) => a.team_slug === 'team-s1' && a.app_name === 'app-s1')
    const s2 = byApp.find((a) => a.team_slug === 'team-s2' && a.app_name === 'app-s2')
    expect(s1).toBeDefined()
    expect(s1?.count).toBe(2)
    expect(s2).toBeDefined()
    expect(s2?.count).toBe(1)
  })

  it('returns zero total when no deployments are missing approver', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-s3', appName: 'app-s3', environment: 'prod' })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-s3',
      environment: 'prod',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved_pr',
      githubPrData: {
        reviewers: [{ username: 'reviewer1', state: 'APPROVED', submitted_at: '2026-06-15T09:00:00Z' }],
      },
    })

    const { total, byApp } = await getMissingApproverSummary()
    expect(total).toBe(0)
    expect(byApp).toHaveLength(0)
  })

  it('includes environment_name in breakdown', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-s4', appName: 'app-s4', environment: 'dev-gcp' })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-s4',
      appName: 'app-s4',
      environment: 'dev-gcp',
      createdAt: IN_PERIOD,
      fourEyesStatus: 'approved',
      githubPrData: { reviewers: [] },
    })

    const { byApp } = await getMissingApproverSummary()
    const s4 = byApp.find((a) => a.team_slug === 'team-s4')
    expect(s4).toBeDefined()
    expect(s4?.environment_name).toBe('dev-gcp')
  })
})
