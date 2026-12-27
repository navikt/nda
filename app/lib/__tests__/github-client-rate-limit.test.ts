import { describe, expect, it, vi } from 'vitest'

vi.mock('@octokit/auth-app', () => ({
  createAppAuth: vi.fn(),
}))

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    hook = {
      after: vi.fn(),
      before: vi.fn(),
      wrap: vi.fn(),
    }
  },
}))

vi.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: () => ({
      createObservableGauge: () => ({ addCallback: vi.fn() }),
    }),
  },
}))

vi.mock('~/lib/logger.server', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
  },
  logOutgoingHttp: vi.fn(),
}))

vi.mock('~/lib/tracing.server', () => ({
  withGitHubSpan: vi.fn((_name: string, request: () => Promise<unknown>) => request()),
}))

import { getGitHubClient, getGitHubRateLimitError, getGitHubRateLimitRemaining } from '~/lib/github/client.server'
import { logOutgoingHttp } from '~/lib/logger.server'

describe('GitHub rate-limit error handling', () => {
  it('updates quota from rejected responses and blocks requests after secondary rate limits', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-13T22:00:00Z'))

    try {
      expect(
        getGitHubRateLimitError({
          status: 403,
          message: 'You have exceeded a secondary rate limit',
          response: {
            status: 403,
            headers: {
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '900',
              'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
              'retry-after': '60',
            },
            data: { message: 'You have exceeded a secondary rate limit' },
          },
        }),
      ).toEqual({ remaining: 900 })
      expect(getGitHubRateLimitRemaining()).toBe(0)

      vi.advanceTimersByTime(60_001)
      expect(
        getGitHubRateLimitError({
          status: 404,
          response: {
            status: 404,
            headers: {
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '123',
              'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
            },
            data: { message: 'Not Found' },
          },
        }),
      ).toBeNull()
      expect(getGitHubRateLimitRemaining()).toBe(123)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('GitHub request logging', () => {
    it('logs one structured workflow run failure without queries, credentials or the raw error message', async () => {
      vi.stubEnv('GITHUB_APP_ID', undefined)
      vi.stubEnv('GITHUB_TOKEN', 'test-token')
      try {
        const onRequest = vi.mocked(getGitHubClient().hook.wrap).mock.calls[0][1]
        vi.mocked(logOutgoingHttp).mockClear()
        const error = Object.assign(new Error('Not found: https://api.github.com/?secret=error-secret'), {
          status: 404,
          response: { headers: { 'x-github-request-id': '8801:1EC6A9:6BDADA1:A514290:6B300AC4' } },
        })
        const request = vi.fn().mockRejectedValue(error)

        await expect(
          onRequest(request, {
            method: 'GET',
            url: '/repos/{owner}/{repo}/actions/runs/{run_id}?secret=query-secret',
            owner: 'navikt',
            repo: 'glad-fjord',
            run_id: 99999999999,
            headers: { authorization: 'Bearer test-token' },
          }),
        ).rejects.toBe(error)

        expect(logOutgoingHttp).toHaveBeenCalledExactlyOnceWith(
          {
            area: 'github',
            method: 'GET',
            host: 'api.github.com',
            path: '/repos/navikt/glad-fjord/actions/runs/99999999999',
            status_code: 404,
            duration_ms: expect.any(Number),
            request_number: expect.any(Number),
            github_repo: 'navikt/glad-fjord',
            github_workflow_run_id: 99999999999,
            github_workflow_run_url: 'https://github.com/navikt/glad-fjord/actions/runs/99999999999',
            github_request_id: '8801:1EC6A9:6BDADA1:A514290:6B300AC4',
            error: 'Request failed',
          },
          'error',
        )
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('identifies the requested Actions job on a log download failure', async () => {
      vi.stubEnv('GITHUB_APP_ID', undefined)
      vi.stubEnv('GITHUB_TOKEN', 'test-token')
      try {
        const onRequest = vi.mocked(getGitHubClient().hook.wrap).mock.calls[0][1]
        vi.mocked(logOutgoingHttp).mockClear()
        const error = Object.assign(new Error('Not found'), { status: 404 })

        await expect(
          onRequest(vi.fn().mockRejectedValue(error), {
            method: 'GET',
            url: '/repos/{owner}/{repo}/actions/jobs/{job_id}/logs',
            owner: 'navikt',
            repo: 'glad-fjord',
            job_id: 45000000000,
          }),
        ).rejects.toBe(error)

        expect(logOutgoingHttp).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            path: '/repos/navikt/glad-fjord/actions/jobs/45000000000/logs',
            github_actions_job_id: 45000000000,
            status_code: 404,
          }),
          'error',
        )
      } finally {
        vi.unstubAllEnvs()
      }
    })
  })

  it('preserves the REST reserve across GraphQL responses and primary limits', () => {
    vi.stubEnv('GITHUB_APP_ID', undefined)
    vi.stubEnv('GITHUB_TOKEN', 'test-token')
    try {
      const onResponse = vi.mocked(getGitHubClient().hook.after).mock.calls[0][1]
      const headers = { 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) }
      const respond = (resource: string, remaining: string) =>
        onResponse(
          { headers: { ...headers, 'x-ratelimit-resource': resource, 'x-ratelimit-remaining': remaining } },
          {},
        )

      respond('core', '199')
      respond('graphql', '4800')
      expect(getGitHubRateLimitRemaining()).toBe(199)
      expect(
        getGitHubRateLimitError({
          status: 403,
          response: { headers: { ...headers, 'x-ratelimit-resource': 'graphql', 'x-ratelimit-remaining': '0' } },
        }),
      ).toEqual({ remaining: 0 })
      expect(getGitHubRateLimitRemaining()).toBe(199)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
