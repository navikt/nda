import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closePool } from '~/db/connection.server'
import { saveCommitRawSnapshot } from '~/db/github-data.server'
import { reverifyPendingChecks } from '~/lib/sync/github-verify.server'
import { fetchVerificationData } from '~/lib/verification/fetch-data.server'
import { DeploymentCommitNotFoundError } from '~/lib/verification/types'
import { verifyDeployment } from '~/lib/verification/verify'
import { seedApp, seedApplicationRepository, seedDeployment, seedRepository, truncateAllTables } from './helpers'

const {
  fetchCommitChecks,
  fetchDeployedPrData,
  getBranchFromWorkflowRun,
  getCachedCommitChecks,
  getCommit,
  getPreviousDeployment,
  getSingleCommitMessage,
  getWorkflowRun,
  getWorkflowTriggerConfig,
  isCommitOnBranch,
  refreshCommitChecksOnly,
} = vi.hoisted(() => ({
  fetchCommitChecks: vi.fn(),
  fetchDeployedPrData: vi.fn(),
  getBranchFromWorkflowRun: vi.fn(),
  getCachedCommitChecks: vi.fn(),
  getCommit: vi.fn(),
  getPreviousDeployment: vi.fn(),
  getSingleCommitMessage: vi.fn(),
  getWorkflowRun: vi.fn(),
  getWorkflowTriggerConfig: vi.fn(),
  isCommitOnBranch: vi.fn(),
  refreshCommitChecksOnly: vi.fn(),
}))

vi.mock('~/lib/github', async () => ({
  WORKFLOW_TRIGGER_CONFIG_SCHEMA_VERSION: (await import('~/lib/github/git.server'))
    .WORKFLOW_TRIGGER_CONFIG_SCHEMA_VERSION,
  getBranchFromWorkflowRun,
  getSingleCommitMessage,
  getWorkflowTriggerConfig,
  isCommitOnBranch,
  getGitHubRateLimitRemaining: vi.fn(() => null),
}))
vi.mock('~/lib/github/client.server', () => ({
  getGitHubRetryAt: vi.fn(() => null),
  getGitHubClient: () => ({
    actions: { getWorkflowRun },
    repos: { get: vi.fn().mockResolvedValue({ data: { id: 12345 } }), getCommit },
  }),
}))
vi.mock('~/lib/verification/fetch-data/commit-checks.server', () => ({
  fetchCommitChecks,
  getCachedCommitChecks,
  refreshCommitChecksOnly,
}))
vi.mock('~/lib/verification/fetch-data/previous-deployment.server', () => ({
  getPreviousDeployment,
  preferRootApprovedSibling: vi.fn(async (deployment) => deployment),
}))
vi.mock('~/lib/verification/fetch-data/commits-between.server', () => ({ fetchCommitsBetween: vi.fn() }))
vi.mock('~/lib/verification/fetch-data/pr-data.server', () => ({ fetchDeployedPrData }))

let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
})

afterAll(async () => {
  await pool.end()
  await closePool()
})

afterEach(async () => {
  await truncateAllTables(pool)
})

beforeEach(() => {
  vi.clearAllMocks()
  fetchCommitChecks.mockResolvedValue({ commitChecks: undefined, attempted: true, outcome: 'definitive' })
  fetchDeployedPrData.mockResolvedValue({
    deployedPr: null,
    mismatchedBaseBranches: [],
    mismatchedPrNumbers: [],
    derivedFromRaw: false,
  })
  getWorkflowTriggerConfig.mockResolvedValue(null)
  getWorkflowRun.mockReset()
  getBranchFromWorkflowRun.mockResolvedValue(null)
  getCachedCommitChecks.mockResolvedValue({ isCached: true, commitChecks: null })
  getCommit.mockReset()
  getPreviousDeployment.mockResolvedValue(null)
  getSingleCommitMessage.mockResolvedValue(null)
  isCommitOnBranch.mockResolvedValue(true)
  refreshCommitChecksOnly.mockReset().mockResolvedValue({ outcome: 'definitive', attempted: true })
})

describe('GitHub lookups for existing deployments', () => {
  const triggerUrl = 'https://github.com/navikt/app-a/actions/runs/123'
  const notFound = {
    status: 404,
    response: { status: 404, url: 'https://api.github.com/repos/navikt/app-a/actions/runs/123' },
  }

  async function setup(createdAt = new Date('2025-02-10T12:00:00Z')) {
    const appId = await seedApp(pool, { teamSlug: 'team-a', appName: 'app-a', environment: 'prod' })
    const commitSha = 'c'.repeat(40)
    const deploymentId = await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod',
      githubOwner: 'navikt',
      githubRepo: 'app-a',
      createdAt,
      commitSha,
    })
    await pool.query('UPDATE deployments SET trigger_url = $2 WHERE id = $1', [deploymentId, triggerUrl])
    return {
      verify: (
        options?: { forceRefresh?: boolean; retryUnavailableWorkflowRun?: boolean; skipMissingCommit?: boolean },
        url = triggerUrl,
      ) => fetchVerificationData(deploymentId, commitSha, 'navikt/app-a', 'prod', 'main', appId, options, url),
      linkRepository: async (historicalName?: string) => {
        const repositoryId = await seedRepository(pool, {
          githubRepoId: '12345',
          githubOwner: 'navikt',
          githubRepoName: 'renamed-app',
        })
        await seedApplicationRepository(pool, {
          monitoredAppId: appId,
          githubOwner: 'navikt',
          githubRepo: 'renamed-app',
          githubRepoId: '12345',
        })
        await pool.query('UPDATE deployments SET repository_id = $2 WHERE id = $1', [deploymentId, repositoryId])
        if (historicalName) {
          await pool.query(
            `INSERT INTO repository_name_history (repository_id, github_owner, github_repo_name)
             VALUES ($1, 'navikt', $2)`,
            [repositoryId, historicalName],
          )
        }
      },
      changeUrl: (url: string) =>
        pool.query('UPDATE deployments SET trigger_url = $2 WHERE id = $1', [deploymentId, url]),
      unavailableUrl: async () => {
        const { rows } = await pool.query<{ unavailable_workflow_url: string | null }>(
          'SELECT unavailable_workflow_url FROM deployments WHERE id = $1',
          [deploymentId],
        )
        return rows[0].unavailable_workflow_url
      },
    }
  }

  it('stops automatic verification before ancestry and PR lookup when GitHub confirms the target commit is missing', async () => {
    const { verify, linkRepository } = await setup()
    await linkRepository()
    const sha = 'c'.repeat(40)
    isCommitOnBranch.mockResolvedValue(null)
    getCommit.mockRejectedValueOnce({ status: 422, response: { data: { message: `No commit found for SHA: ${sha}` } } })

    await expect(verify({ skipMissingCommit: true })).rejects.toBeInstanceOf(DeploymentCommitNotFoundError)
    expect(getCommit).toHaveBeenCalledExactlyOnceWith({ owner: 'navikt', repo: 'renamed-app', ref: sha })
    expect(getPreviousDeployment).not.toHaveBeenCalled()
    expect(fetchDeployedPrData).not.toHaveBeenCalled()

    await expect(verify({ skipMissingCommit: true })).rejects.toBeInstanceOf(DeploymentCommitNotFoundError)
    expect(getCommit).toHaveBeenCalledOnce()
    expect(isCommitOnBranch).toHaveBeenCalledOnce()

    await verify()
    expect(getCommit).toHaveBeenCalledOnce()
    expect(getPreviousDeployment).toHaveBeenCalledOnce()
  })

  it('reuses a conclusive branch lookup and an identity-scoped commit snapshot on the next automatic attempt', async () => {
    const { verify, linkRepository } = await setup()
    await linkRepository()
    const sha = 'c'.repeat(40)
    await saveCommitRawSnapshot(
      'navikt',
      'previous-name',
      12345,
      sha,
      { commit: { message: 'Persisted commit title' } },
      { apiVersion: '2022-11-28', apiDeprecatedAt: null, apiSunsetAt: null },
    )

    await expect(verify({ skipMissingCommit: true }, '')).resolves.toMatchObject({ commitOnBaseBranch: true })
    await expect(verify({ skipMissingCommit: true }, '')).resolves.toMatchObject({
      commitOnBaseBranch: true,
      detectedTitle: 'Persisted commit title',
    })
    expect(isCommitOnBranch).toHaveBeenCalledOnce()
    expect(getSingleCommitMessage).not.toHaveBeenCalled()
  })

  it.each([
    { status: 404, message: 'Not Found' },
    { status: 422, message: 'Validation Failed' },
    { status: 503, message: 'Service Unavailable' },
  ])('continues verification when the commit lookup gives an inconclusive $status', async ({ status, message }) => {
    const { verify, linkRepository } = await setup()
    await linkRepository()
    isCommitOnBranch.mockResolvedValue(null)
    getCommit.mockRejectedValueOnce({ status, response: { data: { message } } })

    await expect(verify({ skipMissingCommit: true })).resolves.toMatchObject({ commitOnBaseBranch: null })
    expect(getPreviousDeployment).toHaveBeenCalledOnce()
  })

  it('polls only observed unfinished historical checks and stops after a definitive empty result', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-a', appName: 'app-a', environment: 'prod' })
    const seed = async (sha: string, date: Date, checks?: unknown) => {
      const id = await seedDeployment(pool, {
        monitoredAppId: appId,
        teamSlug: 'team-a',
        environment: 'prod',
        githubOwner: 'navikt',
        githubRepo: 'app-a',
        fourEyesStatus: 'manually_approved',
        createdAt: date,
        commitSha: sha,
      })
      if (checks) await pool.query('UPDATE deployments SET commit_checks_data = $2 WHERE id = $1', [id, checks])
      return id
    }
    const unfinished = { checks: [{ status: 'in_progress' }] }
    const eligible = await seed('a'.repeat(40), new Date(), unfinished)
    await seed('b'.repeat(40), new Date())
    await seed('c'.repeat(40), new Date(), { checks: [{ status: 'completed' }] })
    await seed('d'.repeat(40), new Date(Date.now() - 25 * 60 * 60_000), unfinished)

    expect(await reverifyPendingChecks(appId)).toEqual({ fetched: 1, errors: 0 })
    expect(refreshCommitChecksOnly).toHaveBeenCalledExactlyOnceWith(
      eligible,
      'navikt',
      'app-a',
      'a'.repeat(40),
      null,
      null,
      null,
      undefined,
      undefined,
      true,
    )
    expect(await reverifyPendingChecks(appId)).toEqual({ fetched: 0, errors: 0 })
  })

  it('stores a confirmed workflow 404, skips the next automatic lookup, and clears it on manual success', async () => {
    const { verify, unavailableUrl } = await setup()
    getWorkflowRun.mockRejectedValueOnce(notFound)

    await verify()
    expect(await unavailableUrl()).toBe(triggerUrl)
    await verify({ forceRefresh: true })
    expect(getWorkflowRun).toHaveBeenCalledOnce()
    expect(fetchDeployedPrData).toHaveBeenLastCalledWith('navikt', 'app-a', 'c'.repeat(40), 'main', {
      forceRefresh: true,
    })

    getWorkflowRun.mockResolvedValueOnce({
      data: { head_branch: 'main', path: '.github/workflows/deploy.yml', event: 'push', check_suite_id: 42 },
      headers: {},
    })
    await expect(verify({ retryUnavailableWorkflowRun: true })).resolves.toMatchObject({
      detectedBranchName: 'main',
      workflowTrigger: { checkSuiteId: 42 },
    })
    expect(getWorkflowRun).toHaveBeenCalledTimes(2)
    expect(await unavailableUrl()).toBeNull()
  })

  it('does not suppress a corrected workflow URL or persist a token endpoint 404', async () => {
    const { verify, changeUrl, unavailableUrl } = await setup()
    getWorkflowRun.mockRejectedValueOnce(notFound)
    await verify()

    const correctedUrl = triggerUrl.replace('/123', '/456')
    await changeUrl(correctedUrl)
    getWorkflowRun.mockRejectedValueOnce({
      status: 404,
      response: { status: 404, url: 'https://api.github.com/app/installations/42/access_tokens' },
    })
    await verify(undefined, correctedUrl)
    expect(getWorkflowRun).toHaveBeenLastCalledWith({ owner: 'navikt', repo: 'app-a', run_id: 456 })
    expect(await unavailableUrl()).toBeNull()
  })

  it('stores and honors the original URL after a repository rename', async () => {
    const { verify, linkRepository, unavailableUrl } = await setup()
    await linkRepository('app-a')
    getWorkflowRun.mockRejectedValueOnce({
      ...notFound,
      response: { status: 404, url: 'https://api.github.com/repos/navikt/renamed-app/actions/runs/123' },
    })
    await verify()
    expect(getWorkflowRun).toHaveBeenCalledWith({ owner: 'navikt', repo: 'renamed-app', run_id: 123 })
    expect(await unavailableUrl()).toBe(triggerUrl)
    await verify({ forceRefresh: true })
    expect(getWorkflowRun).toHaveBeenCalledOnce()
  })

  it('does not mark a historical URL belonging to a different repository', async () => {
    const { verify, linkRepository, unavailableUrl } = await setup()
    await linkRepository()
    const otherId = await seedRepository(pool, {
      githubRepoId: '12346',
      githubOwner: 'navikt',
      githubRepoName: 'other-app',
    })
    await pool.query(
      `INSERT INTO repository_name_history (repository_id, github_owner, github_repo_name)
       VALUES ($1, 'navikt', 'app-a')`,
      [otherId],
    )
    await verify()
    expect(getWorkflowRun).not.toHaveBeenCalled()
    expect(await unavailableUrl()).toBeNull()
  })

  it('does not mark a deployment younger than 90 days unavailable', async () => {
    const { verify, unavailableUrl } = await setup(new Date(Date.now() - 89 * 24 * 60 * 60 * 1000))
    await verify()
    expect(getBranchFromWorkflowRun).toHaveBeenCalledWith('navikt', 'app-a', triggerUrl)
    expect(await unavailableUrl()).toBeNull()
  })
})

describe('verification with missing canonical repository metadata', () => {
  it('does not treat legacy history as a baseline when the active link has no canonical repository row', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-a', appName: 'app-a', environment: 'prod' })
    await seedApplicationRepository(pool, {
      monitoredAppId: appId,
      githubOwner: 'navikt',
      githubRepo: 'app-a',
      githubRepoId: '12345',
    })
    await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod',
      githubOwner: 'navikt',
      githubRepo: 'app-a',
      createdAt: new Date('2025-01-01T00:00:00Z'),
      commitSha: 'a'.repeat(40),
    })
    const currentDeploymentId = await seedDeployment(pool, {
      monitoredAppId: appId,
      teamSlug: 'team-a',
      environment: 'prod',
      githubOwner: 'navikt',
      githubRepo: 'app-a',
      createdAt: new Date('2025-02-01T00:00:00Z'),
      commitSha: 'b'.repeat(40),
    })

    const input = await fetchVerificationData(
      currentDeploymentId,
      'b'.repeat(40),
      'navikt/app-a',
      'prod',
      'main',
      appId,
    )

    expect(getPreviousDeployment).not.toHaveBeenCalled()
    expect(input).toMatchObject({
      repositoryStatus: 'active',
      previousDeployment: null,
      previousDeploymentLookupFailed: true,
    })
    expect(verifyDeployment(input).status).toBe('error')
  })
})
