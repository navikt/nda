import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

const mockReposGet = vi.fn()
const mockGetWorkflowRun = vi.fn()
const mockGetGitHubRateLimitRemaining = vi.fn()
const mockGetGitHubRateLimitError = vi.fn()
const mockGetGitHubAppInstallationId = vi.fn()
const mockRequest = vi.fn()

vi.mock('~/lib/github/client.server', () => ({
  getGitHubClient: () => ({
    repos: {
      get: mockReposGet,
    },
    actions: {
      getWorkflowRun: mockGetWorkflowRun,
    },
    request: mockRequest,
  }),
  getGitHubRateLimitRemaining: () => mockGetGitHubRateLimitRemaining(),
  getGitHubRateLimitError: (error: unknown) => mockGetGitHubRateLimitError(error),
  getGitHubAppInstallationId: () => mockGetGitHubAppInstallationId(),
  GITHUB_RATE_LIMIT_SAFETY_BUFFER: 200,
}))

vi.mock('~/lib/logger.server', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('~/db/connection.server', () => ({
  pool: { query: vi.fn() },
}))

import { pool } from '~/db/connection.server'
import {
  fetchWorkflowRunSnapshotIfMissing,
  getWorkflowRunResolution,
  getWorkflowTriggerConfig,
} from '~/lib/github/git.server'

const mockPoolQuery = pool.query as Mock

const workflowRunData = {
  id: 555,
  repository: { id: 999 },
  path: '.github/workflows/deploy.yml',
  event: 'push',
  check_suite_id: 42,
  head_branch: 'main',
  status: 'completed',
}

describe('getWorkflowTriggerConfig', () => {
  beforeEach(() => {
    mockReposGet.mockReset()
    mockGetWorkflowRun.mockReset()
    mockGetGitHubRateLimitRemaining.mockReset()
    mockGetGitHubRateLimitRemaining.mockReturnValue(null)
    mockGetGitHubRateLimitError.mockReset()
    mockGetGitHubRateLimitError.mockReturnValue(null)
    mockGetGitHubAppInstallationId.mockReset()
    mockRequest.mockReset()
    mockPoolQuery.mockReset()
    mockPoolQuery.mockResolvedValue({ rows: [{ id: 1 }] })
  })

  describe('workflow run lookup state', () => {
    const url = 'https://github.com/navikt/lookup-state/actions/runs/555'
    const deploymentCreatedAt = new Date('2025-02-10T13:33:00Z')
    const context = { githubRepoId: '999', deploymentCreatedAt }

    beforeEach(() => {
      mockGetWorkflowRun.mockReset()
      mockPoolQuery.mockReset().mockResolvedValue({ rows: [{ suppressed: false }] })
      mockGetGitHubAppInstallationId.mockReset().mockReturnValue(42)
      mockReposGet.mockReset().mockResolvedValue({ data: { id: 999 } })
      mockRequest.mockResolvedValue({ data: { id: 999, owner: { login: 'navikt' }, name: 'lookup-state' } })
    })

    it('records a 404 and avoids the request once automatic lookups are suppressed', async () => {
      mockGetWorkflowRun.mockRejectedValueOnce({
        status: 404,
        response: { status: 404, url: 'https://api.github.com/repos/navikt/lookup-state/actions/runs/555' },
      })
      mockPoolQuery.mockResolvedValueOnce({ rows: [{ suppressed: false }] })
      mockPoolQuery.mockResolvedValueOnce({ rows: [{ stopped: true }] })
      mockPoolQuery.mockResolvedValueOnce({ rows: [{ suppressed: true }] })

      await expect(getWorkflowRunResolution('navikt', 'lookup-state', url, context)).resolves.toEqual({
        workflowTriggerConfig: null,
        branchName: null,
      })
      await getWorkflowRunResolution('navikt', 'lookup-state', url, context)

      expect(mockGetWorkflowRun).toHaveBeenCalledOnce()
      expect(mockPoolQuery).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('(github_repo_id, installation_id, run_id, last_not_found_at, retry_after)'),
        ['999', 42, 555, deploymentCreatedAt, expect.any(Date)],
      )
    })

    it('bypasses suppression on manual refresh and records fresh access from a matching 200', async () => {
      mockGetWorkflowRun.mockResolvedValueOnce({ status: 200, data: workflowRunData, headers: {} })
      mockPoolQuery.mockResolvedValue({ rows: [{ suppressed: true }] })

      await expect(
        getWorkflowRunResolution('navikt', 'lookup-state', url, { ...context, forceRefresh: true }),
      ).resolves.toMatchObject({ branchName: 'main' })
      expect(mockGetWorkflowRun).toHaveBeenCalledOnce()
      expect(mockPoolQuery).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('(github_repo_id, installation_id, run_id, deployment_created_at, fetched_at)'),
        ['999', 42, 555, deploymentCreatedAt, expect.any(Date)],
      )
    })

    it.each([429, 503])('does not store suppression for HTTP %s', async (status) => {
      mockGetWorkflowRun.mockRejectedValueOnce({ status })
      await getWorkflowRunResolution('navikt', 'lookup-state', url, context)
      expect(mockPoolQuery).toHaveBeenCalledOnce()
    })

    it('does not store suppression when GitHub returns 404 while creating the installation token', async () => {
      mockGetWorkflowRun.mockRejectedValueOnce({
        status: 404,
        response: { status: 404, url: 'https://api.github.com/app/installations/42/access_tokens' },
      })
      await getWorkflowRunResolution('navikt', 'lookup-state', url, context)
      expect(mockPoolQuery).toHaveBeenCalledOnce()
    })

    it('fetches from the repository resolved by ID rather than using a reused name', async () => {
      mockRequest.mockResolvedValue({ data: { id: 999, owner: { login: 'navikt' }, name: 'renamed-repo' } })
      mockGetWorkflowRun.mockResolvedValueOnce({ status: 200, data: workflowRunData, headers: {} })

      await expect(getWorkflowRunResolution('navikt', 'lookup-state', url, context)).resolves.toMatchObject({
        branchName: 'main',
      })
      expect(mockRequest).toHaveBeenCalledWith('GET /repositories/{repository_id}', { repository_id: 999 })
      expect(mockGetWorkflowRun).toHaveBeenCalledExactlyOnceWith({
        owner: 'navikt',
        repo: 'renamed-repo',
        run_id: 555,
      })
    })

    it('does not record a workflow 404 if the repository was renamed during the lookup', async () => {
      mockRequest
        .mockResolvedValueOnce({ data: { id: 999, owner: { login: 'navikt' }, name: 'lookup-state' } })
        .mockResolvedValueOnce({ data: { id: 999, owner: { login: 'navikt' }, name: 'renamed-repo' } })
      mockGetWorkflowRun.mockRejectedValueOnce({
        status: 404,
        response: { status: 404, url: 'https://api.github.com/repos/navikt/lookup-state/actions/runs/555' },
      })

      await getWorkflowRunResolution('navikt', 'lookup-state', url, context)

      expect(mockPoolQuery).toHaveBeenCalledOnce()
    })

    it('does not use a successful response from another repository as evidence', async () => {
      mockGetWorkflowRun.mockResolvedValueOnce({
        status: 200,
        data: { ...workflowRunData, repository: { id: 123 } },
        headers: {},
      })
      await expect(getWorkflowRunResolution('navikt', 'lookup-state', url, context)).resolves.toMatchObject({
        branchName: null,
      })
      expect(mockPoolQuery).toHaveBeenCalledOnce()
    })

    it('does not query GitHub for a workflow URL on a different repository', async () => {
      await getWorkflowRunResolution('navikt', 'other', url, context)
      expect(mockGetWorkflowRun).not.toHaveBeenCalled()
    })
  })

  it('archives the raw workflow run response after a fresh fetch', async () => {
    mockReposGet.mockResolvedValueOnce({ data: { id: 999 } })
    mockGetWorkflowRun.mockResolvedValueOnce({
      data: workflowRunData,
      headers: { 'x-github-api-version-selected': '2022-11-28' },
    })

    const result = await getWorkflowTriggerConfig(
      'navikt',
      'archive-repo',
      'https://github.com/navikt/archive-repo/actions/runs/555',
    )

    expect(result).toEqual({
      workflowPath: '.github/workflows/deploy.yml',
      triggerEvent: 'push',
      checkSuiteId: 42,
      schemaVersion: 3,
    })

    expect(mockPoolQuery).toHaveBeenCalledWith(expect.stringContaining('github_workflow_runs_raw_snapshots'), [
      999,
      'navikt',
      'archive-repo',
      555,
      null,
      '2022-11-28',
      null,
      null,
      JSON.stringify(workflowRunData),
    ])
  })

  it('does not archive and still returns the trigger config when the repository id cannot be resolved', async () => {
    mockReposGet.mockRejectedValueOnce(new Error('boom'))
    mockGetWorkflowRun.mockResolvedValueOnce({
      data: workflowRunData,
      headers: {},
    })

    const result = await getWorkflowTriggerConfig(
      'navikt',
      'unresolvable-repo',
      'https://github.com/navikt/unresolvable-repo/actions/runs/555',
    )

    expect(result).toEqual({
      workflowPath: '.github/workflows/deploy.yml',
      triggerEvent: 'push',
      checkSuiteId: 42,
      schemaVersion: 3,
    })
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('still returns the trigger config even if archiving the raw snapshot fails', async () => {
    mockReposGet.mockResolvedValueOnce({ data: { id: 999 } })
    mockGetWorkflowRun.mockResolvedValueOnce({
      data: workflowRunData,
      headers: {},
    })
    mockPoolQuery.mockRejectedValueOnce(new Error('db down'))

    const result = await getWorkflowTriggerConfig(
      'navikt',
      'db-failure-repo',
      'https://github.com/navikt/db-failure-repo/actions/runs/555',
    )

    expect(result).toEqual({
      workflowPath: '.github/workflows/deploy.yml',
      triggerEvent: 'push',
      checkSuiteId: 42,
      schemaVersion: 3,
    })
  })

  describe('fetchWorkflowRunSnapshotIfMissing', () => {
    beforeEach(() => {
      mockReposGet.mockReset()
      mockGetWorkflowRun.mockReset()
      mockGetGitHubRateLimitRemaining.mockReset()
      mockGetGitHubRateLimitRemaining.mockReturnValue(null)
      mockGetGitHubRateLimitError.mockReset()
      mockGetGitHubRateLimitError.mockReturnValue(null)
      mockPoolQuery.mockReset()
    })

    it('archives a missing snapshot using the registered immutable repository ID', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: 8 }] })
      mockGetWorkflowRun.mockResolvedValueOnce({
        data: workflowRunData,
        headers: { 'x-github-api-version-selected': '2022-11-28' },
      })

      await expect(
        fetchWorkflowRunSnapshotIfMissing(
          'navikt',
          'archive-repo',
          'https://github.com/navikt/archive-repo/actions/runs/555',
          999,
        ),
      ).resolves.toEqual({
        status: 'fetched',
        workflowRunResolution: {
          workflowTriggerConfig: {
            workflowPath: '.github/workflows/deploy.yml',
            triggerEvent: 'push',
            checkSuiteId: 42,
            schemaVersion: 3,
          },
          branchName: 'main',
        },
      })

      expect(mockGetWorkflowRun).toHaveBeenCalledWith({ owner: 'navikt', repo: 'archive-repo', run_id: 555 })
      expect(mockPoolQuery).toHaveBeenLastCalledWith(expect.stringContaining('github_workflow_runs_raw_snapshots'), [
        999,
        'navikt',
        'archive-repo',
        555,
        null,
        '2022-11-28',
        null,
        null,
        JSON.stringify(workflowRunData),
      ])
    })

    it('does not fetch a snapshot that is already archived for this repository ID', async () => {
      mockPoolQuery.mockResolvedValueOnce({
        rows: [
          {
            data: {
              path: '.github/workflows/deploy.yml',
              event: 'push',
              check_suite_id: 42,
            },
          },
        ],
      })
      mockGetGitHubRateLimitRemaining.mockReturnValue(10)

      await expect(
        fetchWorkflowRunSnapshotIfMissing(
          'navikt',
          'archive-repo',
          'https://github.com/navikt/archive-repo/actions/runs/555',
          999,
        ),
      ).resolves.toEqual({
        status: 'already_present',
        workflowRunResolution: {
          workflowTriggerConfig: {
            workflowPath: '.github/workflows/deploy.yml',
            triggerEvent: 'push',
            checkSuiteId: 42,
            schemaVersion: 3,
          },
          branchName: null,
        },
      })
      expect(mockGetWorkflowRun).not.toHaveBeenCalled()
    })

    it('does not fetch a missing snapshot when the GitHub rate limit is low', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] })
      mockGetGitHubRateLimitRemaining.mockReturnValue(10)

      await expect(
        fetchWorkflowRunSnapshotIfMissing(
          'navikt',
          'archive-repo',
          'https://github.com/navikt/archive-repo/actions/runs/555',
          999,
        ),
      ).resolves.toEqual({ status: 'rate_limited', remaining: 10 })

      expect(mockGetWorkflowRun).not.toHaveBeenCalled()
      expect(mockPoolQuery).toHaveBeenCalledOnce()
    })

    it('returns rate-limited when GitHub rejects the request for quota exhaustion', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] })
      mockGetWorkflowRun.mockRejectedValueOnce({
        status: 403,
        message: 'API rate limit exceeded',
      })
      mockGetGitHubRateLimitError.mockReturnValueOnce({ remaining: 0 })

      await expect(
        fetchWorkflowRunSnapshotIfMissing(
          'navikt',
          'archive-repo',
          'https://github.com/navikt/archive-repo/actions/runs/555',
          999,
        ),
      ).resolves.toEqual({ status: 'rate_limited', remaining: 0 })
    })

    it('does not fetch a run when the trigger URL points to a different repository', async () => {
      await expect(
        fetchWorkflowRunSnapshotIfMissing(
          'navikt',
          'archive-repo',
          'https://github.com/another/repo/actions/runs/555',
          999,
        ),
      ).resolves.toEqual({ status: 'not_applicable' })
      expect(mockPoolQuery).not.toHaveBeenCalled()
      expect(mockGetWorkflowRun).not.toHaveBeenCalled()
    })

    it('reports a run that is no longer available from GitHub', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [{ exists: false }] })
      mockGetWorkflowRun.mockRejectedValueOnce({ status: 404, message: 'Not Found' })

      await expect(
        fetchWorkflowRunSnapshotIfMissing(
          'navikt',
          'archive-repo',
          'https://github.com/navikt/archive-repo/actions/runs/555',
          999,
        ),
      ).resolves.toEqual({ status: 'not_found' })
    })

    it('refuses to archive a GitHub response that belongs to a different immutable repository', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] })
      mockGetWorkflowRun.mockResolvedValueOnce({
        data: { ...workflowRunData, repository: { id: 123 } },
        headers: { 'x-github-api-version-selected': '2022-11-28' },
      })

      await expect(
        fetchWorkflowRunSnapshotIfMissing(
          'navikt',
          'archive-repo',
          'https://github.com/navikt/archive-repo/actions/runs/555',
          999,
        ),
      ).resolves.toMatchObject({ status: 'failed', error: expect.stringContaining('belongs to GitHub repository 123') })

      expect(mockPoolQuery).toHaveBeenCalledOnce()
      expect(mockPoolQuery).not.toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO github_workflow_runs_raw_snapshots'),
        expect.anything(),
      )
    })
  })
})
