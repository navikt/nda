import { beforeEach, describe, expect, it, vi } from 'vitest'

const { query, getRepositoryIdentityById, download, logExists, uploadLog, downloadLog, logSyncJobMessage } = vi.hoisted(
  () => ({
    query: vi.fn(),
    getRepositoryIdentityById: vi.fn(),
    download: vi.fn(),
    logExists: vi.fn(),
    uploadLog: vi.fn(),
    downloadLog: vi.fn(),
    logSyncJobMessage: vi.fn(),
  }),
)

vi.mock('~/db/connection.server', () => ({ pool: { query } }))
vi.mock('~/db/sync-jobs.server', () => ({ logSyncJobMessage }))
vi.mock('~/lib/github', () => ({
  getGitHubClient: () => ({ actions: { downloadJobLogsForWorkflowRun: download } }),
}))
vi.mock('~/lib/github/git.server', () => ({ getRepositoryIdentityById }))
vi.mock('~/lib/gcs.server', () => ({ isGcsConfigured: () => true, logExists, uploadLog, downloadLog }))

import { logOutgoingHttp, runWithJobContext } from '~/lib/logger.server'
import { loader } from '~/routes/api/checks.logs'
import { cacheCheckLogs } from '../log-cache.server'

function deployment(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    deployment_source: 'nais_apply',
    github_repo_id: '123',
    repository_id: 9,
    repository_code_delivery_id: 91,
    team_slug: 'pensjon',
    environment_name: 'prod-gcp',
    app_name: 'app',
    repository_full_name: 'navikt/reused-name',
    github_pr_data: { checks: [{ id: 50, name: 'build', status: 'completed' }] },
    commit_checks_data: null,
    ...overrides,
  }
}

describe('Apply check log repository identity', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    query.mockResolvedValue({ rows: [] })
    getRepositoryIdentityById.mockResolvedValue({ id: 123, owner: 'navikt', name: 'renamed-repository' })
    logExists.mockResolvedValue(false)
    download.mockResolvedValue({ data: 'build output' })
    logSyncJobMessage.mockResolvedValue(undefined)
  })

  it.each(['github_pr_data', 'commit_checks_data'])(
    'does not look up or mark skipped job logs in %s, but still caches logs from cancelled jobs',
    async (column) => {
      query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
        rows: [
          deployment({
            github_pr_data: null,
            [column]: {
              checks: [
                { id: 49, name: 'deploy', status: 'completed', conclusion: 'skipped' },
                { id: 50, name: 'build', status: 'completed', conclusion: 'cancelled' },
              ],
            },
          }),
        ],
      })

      const result = await cacheCheckLogs(7)

      expect(result.cached).toBe(1)
      expect(result.diagnostics.skippedByConclusion).toBe(1)
      expect(logExists).toHaveBeenCalledExactlyOnceWith('navikt', 'reused-name', 50)
      expect(download).toHaveBeenCalledExactlyOnceWith({ owner: 'navikt', repo: 'renamed-repository', job_id: 50 })
      expect(uploadLog).toHaveBeenCalledExactlyOnceWith('navikt', 'reused-name', 50, 'build output')
      expect(query).toHaveBeenCalledTimes(3)
      expect(query).toHaveBeenLastCalledWith(expect.stringContaining(`SET ${column} = jsonb_set`), [10, 50])
    },
  )

  it('correlates the GitHub 404 and cache outcome with the deployment and check from the snapshot', async () => {
    const completedAt = '2026-12-27T12:30:00Z'
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
      rows: [
        deployment({
          github_pr_data: null,
          commit_checks_data: {
            checks: [
              {
                id: 50,
                name: 'build',
                status: 'completed',
                app: { slug: 'github-actions' },
                completed_at: completedAt,
              },
            ],
          },
        }),
      ],
    })
    download.mockImplementationOnce(async () => {
      logOutgoingHttp(
        {
          area: 'github',
          method: 'GET',
          host: 'api.github.com',
          path: '/repos/navikt/renamed-repository/actions/jobs/50/logs',
          status_code: 404,
        },
        'error',
      )
      throw Object.assign(new Error('Not found'), { status: 404 })
    })

    const result = await runWithJobContext(42, 'cache_check_logs', 7, false, () => cacheCheckLogs(7))

    const context = expect.objectContaining({
      deployment_id: 10,
      deployment_url: 'https://nda.ansatt.nav.no/team/pensjon/env/prod-gcp/app/app/deployments/10',
      repository_code_delivery_id: 91,
      github_repo: 'navikt/renamed-repository',
      archive_github_repo: 'navikt/reused-name',
      github_check_run_id: 50,
      github_check_provider: 'github-actions',
      github_check_completed_at: completedAt,
      github_check_snapshot_column: 'commit_checks_data',
      status_code: 404,
    })
    expect(logSyncJobMessage).toHaveBeenCalledWith(42, 'error', 'Outgoing HTTP request', context)
    expect(logSyncJobMessage).toHaveBeenCalledWith(
      42,
      'info',
      'Check log not found; marked as handled without archiving',
      context,
    )
    expect(result.cached).toBe(0)
    expect(uploadLog).not.toHaveBeenCalled()
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('SET commit_checks_data = jsonb_set'), [10, 50])
  })

  it.each([
    [403, 403, 'Forbidden'],
    ['ECONNRESET', 'ECONNRESET', 'Connection reset'],
    ['unrecognized-secret', undefined, 'No recognized error code for check log caching'],
  ])(
    'logs safe diagnostics for upload failure code %s without marking the check cached',
    async (code, loggedCode, error) => {
      query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [deployment()] })
      uploadLog.mockRejectedValueOnce(
        Object.assign(new Error('https://storage.example/upload?signature=secret Authorization: Bearer secret'), {
          code,
        }),
      )

      const result = await runWithJobContext(42, 'cache_check_logs', 7, false, () => cacheCheckLogs(7))

      expect(logSyncJobMessage).toHaveBeenCalledWith(
        42,
        'warn',
        'Could not cache check log',
        expect.objectContaining({ deployment_id: 10, github_check_run_id: 50, error_code: loggedCode, error }),
      )
      expect(JSON.stringify(logSyncJobMessage.mock.calls)).not.toContain('secret')
      expect(result.cached).toBe(0)
      expect(query).toHaveBeenCalledTimes(2)
    },
  )

  it('downloads Apply logs from the current name of the associated repository only', async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [deployment()] })

    expect((await cacheCheckLogs(7)).cached).toBe(1)

    expect(getRepositoryIdentityById).toHaveBeenCalledExactlyOnceWith(123)
    expect(download).toHaveBeenCalledExactlyOnceWith({ owner: 'navikt', repo: 'renamed-repository', job_id: 50 })
    expect(uploadLog).toHaveBeenCalledWith('navikt', 'reused-name', 50, 'build output')
    expect(logExists).toHaveBeenCalledWith('navikt', 'reused-name', 50)
    expect(query.mock.calls[1][0]).toContain("d.deployment_source != 'nais_apply'")
    expect(query.mock.calls[1][0]).toContain('r.id = d.repository_id')
  })

  it('serves archived Apply logs using the claim-time name after the GitHub repository is renamed', async () => {
    const archive = new Map<string, string>()
    uploadLog.mockImplementation(async (owner: string, repo: string, id: number, logs: string) => {
      archive.set(`${owner}/${repo}/${id}`, logs)
    })
    logExists.mockImplementation(async (owner: string, repo: string, id: number) =>
      archive.has(`${owner}/${repo}/${id}`),
    )
    downloadLog.mockImplementation(async (owner: string, repo: string, id: number) =>
      archive.get(`${owner}/${repo}/${id}`),
    )
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [deployment()] })

    expect((await cacheCheckLogs(7)).cached).toBe(1)
    download.mockRejectedValue(new Error('GitHub logs have expired'))
    const url = new URL('http://localhost/api/checks/logs?owner=navikt&repo=reused-name&job_id=50')
    const response = await loader({ url, request: new Request(url) } as never)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ logs: 'build output', source: 'cached' })
    expect(download).toHaveBeenCalledOnce()
  })

  it.each([null, { id: 999, owner: 'navikt', name: 'wrong-repository' }])(
    'leaves logs retryable when repository resolution returns %s',
    async (identity) => {
      query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [deployment()] })
      getRepositoryIdentityById.mockResolvedValue(identity)

      const result = await cacheCheckLogs(7)

      expect(result.cached).toBe(0)
      expect(result.diagnostics.skippedNoRepo).toBe(1)
      expect(download).not.toHaveBeenCalled()
      expect(query).toHaveBeenCalledTimes(2)
    },
  )

  it('does not fall back to app links when the Apply repository association is missing', async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [deployment({ github_repo_id: null })] })

    expect((await cacheCheckLogs(7)).cached).toBe(0)
    expect(getRepositoryIdentityById).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('resolves each Apply repository only once per polling pass', async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [deployment(), deployment({ id: 11 })] })

    expect((await cacheCheckLogs(7)).cached).toBe(2)
    expect(getRepositoryIdentityById).toHaveBeenCalledOnce()
  })

  it('preserves the legacy repository path without resolving Apply identity', async () => {
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [deployment({ deployment_source: 'nais_deployment' })] })

    expect((await cacheCheckLogs(7)).cached).toBe(1)
    expect(getRepositoryIdentityById).not.toHaveBeenCalled()
    expect(download).toHaveBeenCalledExactlyOnceWith({ owner: 'navikt', repo: 'reused-name', job_id: 50 })
  })
})
