import { Octokit } from '@octokit/rest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockListForRef = vi.fn()
const mockListAnnotations = vi.fn()
const mockPaginate = vi.fn()

vi.mock('~/lib/github/client.server', () => ({
  getGitHubClient: () => ({
    checks: {
      listForRef: mockListForRef,
      listAnnotations: mockListAnnotations,
    },
    paginate: mockPaginate,
  }),
}))

vi.mock('~/lib/logger.server', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

import { getGitHubClient } from '~/lib/github/client.server'
import { getChecksForCommit, listAllCheckRunsForRef, listCheckRunsForRef } from '~/lib/github/pr/checks.server'

function githubJsonResponse(url: string | URL, data: unknown, init?: ResponseInit): Response {
  return Object.defineProperty(Response.json(data, init), 'url', { value: String(url) })
}

it('uses the normal paginator with all reruns and stops before another page when budget runs out', async () => {
  const beforePage = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw new Error('reserve reached')
    })
  mockPaginate.mockImplementationOnce(async (_route, _params, map) => {
    map({
      url: 'https://api.github.com/current',
      headers: { link: '<https://api.github.com/next>; rel="next"' },
      data: [{ id: 1 }],
    })
    throw new Error('unexpected next page')
  })

  await expect(
    listCheckRunsForRef(getGitHubClient(), 'navikt', 'nda', 'deployed', { filter: 'all', beforePage }),
  ).rejects.toThrow('reserve reached')
  expect(mockPaginate).toHaveBeenCalledWith(
    mockListForRef,
    { owner: 'navikt', repo: 'nda', ref: 'deployed', per_page: 100, filter: 'all' },
    expect.any(Function),
  )
  expect(beforePage).toHaveBeenCalledTimes(2)
})

it.each([0, 1])('rejects a 409 after %i successful pages instead of returning a snapshot', async (successfulPages) => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  if (successfulPages === 1) {
    fetch.mockResolvedValueOnce(
      Response.json(
        { total_count: 2, check_runs: [{ id: 1, status: 'completed' }] },
        {
          headers: { link: '<https://api.github.com/repos/navikt/nda/commits/deployed/check-runs?page=2>; rel="next"' },
        },
      ),
    )
  }
  fetch.mockResolvedValueOnce(Response.json({ message: 'Conflict' }, { status: 409 }))
  const client = new Octokit({ request: { fetch } })

  await expect(
    listCheckRunsForRef(client, 'navikt', 'nda', 'deployed', { filter: 'all', beforePage: () => {} }),
  ).rejects.toThrow('GitHub checks pagination returned a synthetic page')
  expect(fetch).toHaveBeenCalledTimes(successfulPages + 1)
})

it('counts suites with one request and uses the commit endpoint at the suite limit', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ total_count: 1_000, check_suites: [{ id: 1 }] }))
    .mockImplementationOnce(async (input) =>
      githubJsonResponse(String(input), { total_count: 1, check_runs: [{ id: 9 }] }),
    )
  const client = new Octokit({ request: { fetch } })

  const { checkRuns } = await listAllCheckRunsForRef(client, 'navikt', 'nda', 'deployed', () => {})

  expect(checkRuns).toEqual([{ id: 9 }])
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    'https://api.github.com/repos/navikt/nda/commits/deployed/check-suites?per_page=1',
    'https://api.github.com/repos/navikt/nda/commits/deployed/check-runs?per_page=100&filter=all',
  ])
})

it('paginates suites above the limit and includes runs from the oldest suite', async () => {
  const suitesPath = '/repos/navikt/nda/commits/deployed/check-suites'
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === suitesPath) {
      const pageSize = Number(url.searchParams.get('per_page'))
      const offset = (Number(url.searchParams.get('page') ?? 1) - 1) * pageSize
      const size = Math.min(pageSize, 1_001 - offset)
      if (pageSize === 1) return Response.json({ total_count: 1_001, check_suites: [{ id: 1 }] })
      const nextUrl = new URL(url)
      nextUrl.searchParams.set('page', String(offset / pageSize + 2))
      return githubJsonResponse(
        url,
        { total_count: 1_001, check_suites: Array.from({ length: size }, (_, index) => ({ id: offset + index + 1 })) },
        { headers: offset + size < 1_001 ? { link: `<${nextUrl}>; rel="next"` } : {} },
      )
    }
    if (url.pathname.includes('/check-suites/') && url.searchParams.get('filter') === 'all') {
      const check_runs = url.pathname.endsWith('/1001/check-runs') ? [{ id: 9 }] : []
      return githubJsonResponse(url, { total_count: check_runs.length, check_runs })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  const client = new Octokit({ request: { fetch } })
  const beforePage = vi.fn()

  const { checkRuns } = await listAllCheckRunsForRef(client, 'navikt', 'nda', 'deployed', beforePage)

  expect(checkRuns).toEqual([{ id: 9 }])
  expect(fetch).toHaveBeenCalledTimes(1 + 11 + 1_001)
  expect(beforePage).toHaveBeenCalledTimes(fetch.mock.calls.length)
})

describe('getChecksForCommit', () => {
  beforeEach(() => {
    mockListForRef.mockReset()
    mockListAnnotations.mockReset()
    mockPaginate.mockReset()
  })

  it('returns a definitive empty result when there are no check runs for the commit', async () => {
    mockPaginate.mockResolvedValueOnce([])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result).toEqual(
      expect.objectContaining({ checks: [], checks_passed: null, isDefinitive: true, matchedSha: 'commitsha1' }),
    )
    expect(mockPaginate).toHaveBeenCalledWith(
      mockListForRef,
      {
        owner: 'navikt',
        repo: 'nda',
        ref: 'commitsha1',
        per_page: 100,
      },
      expect.any(Function),
    )
  })

  it('retries against the fallback SHA when the primary ref has zero check runs', async () => {
    mockPaginate.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: 1,
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'headsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'mergecommitsha1', 'headsha1')

    expect(result?.matchedSha).toBe('headsha1')
    expect(result?.checks).toHaveLength(1)
    expect(mockPaginate).toHaveBeenNthCalledWith(
      1,
      mockListForRef,
      { owner: 'navikt', repo: 'nda', ref: 'mergecommitsha1', per_page: 100 },
      expect.any(Function),
    )
    expect(mockPaginate).toHaveBeenNthCalledWith(
      2,
      mockListForRef,
      { owner: 'navikt', repo: 'nda', ref: 'headsha1', per_page: 100 },
      expect.any(Function),
    )
  })

  it('returns a definitive empty result when both the primary and fallback SHA have zero check runs', async () => {
    mockPaginate.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    const result = await getChecksForCommit('navikt', 'nda', 'mergecommitsha1', 'headsha1')

    expect(result).toEqual(
      expect.objectContaining({ checks: [], checks_passed: null, isDefinitive: true, matchedSha: 'mergecommitsha1' }),
    )
    expect(mockPaginate).toHaveBeenCalledTimes(2)
  })

  it('returns checks_passed=true when all check runs succeeded or were skipped', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 1,
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: { name: 'GitHub Actions', slug: 'github-actions' },
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
      {
        id: 2,
        name: 'lint',
        status: 'completed',
        conclusion: 'skipped',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: { name: 'GitHub Actions', slug: 'github-actions' },
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.checks_passed).toBe(true)
    expect(result?.checks).toHaveLength(2)
    expect(result?.checks[0].name).toBe('build')
    expect(result?.rawSnapshot.schemaVersion).toBe(1)
    expect(result?.rawSnapshot.checkRuns).toHaveLength(2)
    expect(result?.rawSnapshot.checkRuns[0].id).toBe(1)
  })

  it('returns checks_passed=false when a check run failed', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 3,
        name: 'test',
        status: 'completed',
        conclusion: 'failure',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 11 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.checks_passed).toBe(false)
  })

  it('returns checks_passed=null (not false) when a check run is still in progress', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 6,
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
      {
        id: 7,
        name: 'test',
        status: 'in_progress',
        conclusion: null,
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.checks_passed).toBeNull()
  })

  it('returns checks_passed=null (not false) when a check run is still queued', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 8,
        name: 'test',
        status: 'queued',
        conclusion: null,
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.checks_passed).toBeNull()
  })

  it('fetches all pages of check runs via client.paginate', async () => {
    const manyChecks = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1,
      name: `check-${i + 1}`,
      status: 'completed',
      conclusion: 'success',
      started_at: null,
      completed_at: null,
      html_url: null,
      head_sha: 'commitsha1',
      details_url: null,
      external_id: null,
      check_suite: { id: 10 },
      app: null,
      output: { title: null, summary: null, text: null, annotations_count: 0 },
    }))
    mockPaginate.mockResolvedValueOnce(manyChecks)

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.checks).toHaveLength(150)
  })

  it('propagates errors instead of swallowing them, to avoid overwriting cached data', async () => {
    mockPaginate.mockRejectedValueOnce(new Error('GitHub API unavailable'))

    await expect(getChecksForCommit('navikt', 'nda', 'commitsha1')).rejects.toThrow('GitHub API unavailable')
  })

  it('captures the GitHub API version selected from the response headers', async () => {
    mockPaginate.mockImplementationOnce(async (_route, _params, mapFn) => {
      const response = {
        headers: { 'x-github-api-version-selected': '2022-11-28' },
        data: [
          {
            id: 5,
            name: 'build',
            status: 'completed',
            conclusion: 'success',
            started_at: null,
            completed_at: null,
            html_url: null,
            head_sha: 'commitsha1',
            details_url: null,
            external_id: null,
            check_suite: { id: 10 },
            app: null,
            output: { title: null, summary: null, text: null, annotations_count: 0 },
          },
        ],
      }
      return mapFn(response)
    })

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.rawSnapshot.githubApiVersion).toBe('2022-11-28')
  })

  it('logs a warning when the GitHub API version is closing down', async () => {
    const { logger } = await import('~/lib/logger.server')
    mockPaginate.mockImplementationOnce(async (_route, _params, mapFn) => {
      const response = {
        headers: {
          'x-github-api-version-selected': '2022-11-28',
          deprecation: 'Wed, 27 Nov 2027 14:34:29 GMT',
          sunset: 'Fri, 27 Nov 2028 14:34:29 GMT',
        },
        data: [],
      }
      return mapFn(response)
    })

    await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('closing down'))
  })

  it('isolates an annotation-fetch failure to the affected check run instead of discarding the whole capture', async () => {
    mockPaginate
      .mockResolvedValueOnce([
        {
          id: 4,
          name: 'lint',
          status: 'completed',
          conclusion: 'failure',
          started_at: null,
          completed_at: null,
          html_url: null,
          head_sha: 'commitsha1',
          details_url: null,
          external_id: null,
          check_suite: { id: 12 },
          app: null,
          output: { title: null, summary: null, text: null, annotations_count: 3 },
        },
      ])
      .mockRejectedValueOnce(new Error('annotations endpoint unavailable'))

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.checks).toHaveLength(1)
    expect(result?.checks_passed).toBe(false)
    expect(result?.isDefinitive).toBe(true)
    expect(result?.rawSnapshot.checkRuns[0].annotations).toBeNull()
    expect(result?.rawSnapshot.checkRuns[0].annotationsFetchFailed).toBe(true)
  })

  it('returns isDefinitive=false when a check run is still in progress', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 9,
        name: 'test',
        status: 'in_progress',
        conclusion: null,
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.isDefinitive).toBe(false)
    expect(result?.checks_passed).toBeNull()
  })

  it('returns isDefinitive=true when all check runs have completed', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 10,
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 10 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.isDefinitive).toBe(true)
  })
})

describe('getChecksForCommit check_suite_id scoping', () => {
  beforeEach(() => {
    mockListForRef.mockReset()
    mockListAnnotations.mockReset()
    mockPaginate.mockReset()
  })

  it('only returns check runs belonging to the given check_suite_id, ignoring unrelated check runs on the same SHA', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 1,
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 100 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
      {
        id: 2,
        name: 'Dependabot',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 999 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1', null, 100)

    expect(result?.checks).toHaveLength(1)
    expect(result?.checks[0].name).toBe('build')
    expect(result.matchedCheckSuiteId).toBe(100)
  })

  it('falls back to all check runs when none match the given check_suite_id', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 2,
        name: 'Dependabot',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 999 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1', null, 100)

    expect(result?.checks).toHaveLength(1)
    expect(result?.checks[0].name).toBe('Dependabot')
    expect(result.matchedCheckSuiteId).toBeNull()
  })

  it('does not filter when no check_suite_id is given', async () => {
    mockPaginate.mockResolvedValueOnce([
      {
        id: 1,
        name: 'build',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 100 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
      {
        id: 2,
        name: 'Dependabot',
        status: 'completed',
        conclusion: 'success',
        started_at: null,
        completed_at: null,
        html_url: null,
        head_sha: 'commitsha1',
        details_url: null,
        external_id: null,
        check_suite: { id: 999 },
        app: null,
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      },
    ])

    const result = await getChecksForCommit('navikt', 'nda', 'commitsha1')

    expect(result?.checks).toHaveLength(2)
  })
})
