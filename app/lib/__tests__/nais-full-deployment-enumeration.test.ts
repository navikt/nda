import { afterEach, describe, expect, it, vi } from 'vitest'
import { logSyncJobMessage } from '~/db/sync-jobs.server'
import { logger, runWithJobContext } from '~/lib/logger.server'
import { fetchApplicationDeployments, fetchNewDeployments, NaisDeploymentEnumerationError } from '../nais.server'

vi.mock('~/db/sync-jobs.server', () => ({ logSyncJobMessage: vi.fn().mockResolvedValue(undefined) }))

interface DeploymentPage {
  nodes: Array<{ id: string }>
  totalCount: number
  hasNextPage: boolean
  endCursor: string | null
}

function responsePage(page: DeploymentPage | null) {
  return new Response(
    JSON.stringify({
      data: {
        team: page
          ? {
              environment: {
                application: {
                  name: 'app-a',
                  team: { slug: 'team-a' },
                  teamEnvironment: { environment: { name: 'prod-gcp' } },
                  deployments: {
                    pageInfo: {
                      totalCount: page.totalCount,
                      hasNextPage: page.hasNextPage,
                      hasPreviousPage: false,
                      pageEnd: page.nodes.length,
                      pageStart: 0,
                      startCursor: page.nodes[0]?.id ?? '',
                      endCursor: page.endCursor,
                    },
                    nodes: page.nodes.map((node) => ({
                      ...node,
                      createdAt: '2026-01-01T00:00:00Z',
                      environmentName: 'prod-gcp',
                      teamSlug: 'team-a',
                      triggerUrl: '',
                      repository: 'navikt/repo-a',
                      commitSha: 'a'.repeat(40),
                      deployerUsername: 'Z990001',
                      resources: { nodes: [] },
                    })),
                  },
                },
              },
            }
          : { environment: null },
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

function mockPages(pages: Array<DeploymentPage | null>, onFetch?: (callCount: number) => void) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    onFetch?.(fetchMock.mock.calls.length)
    const page = pages.shift()
    if (page === undefined) throw new Error('Unexpected Nais pagination request')
    return responsePage(page)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('fetchNewDeployments', () => {
  it('correlates the HTTP requests and checkpoint outcome without leaking context outside the fetch', async () => {
    const checkpoint = 'known-nais-deployment-id'
    const fetchMock = mockPages([
      { nodes: [{ id: 'new-deployment' }], totalCount: 3, hasNextPage: true, endCursor: 'cursor-a' },
      { nodes: [{ id: checkpoint }], totalCount: 3, hasNextPage: true, endCursor: 'cursor-b' },
    ])

    const result = await runWithJobContext(42, 'nais_sync', 200, false, async () => {
      const deployments = await fetchNewDeployments('team-a', 'prod-gcp', 'app-a', checkpoint, 1)
      logger.info('Nais sync continued')
      return deployments
    })

    expect(result.stoppedEarly).toBe(true)
    expect(result.deployments.map(({ id }) => id)).toEqual(['new-deployment'])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const context = {
      operation_step: 'fetch_new_nais_deployments',
      team_slug: 'team-a',
      environment_name: 'prod-gcp',
      app_name: 'app-a',
      stop_at_nais_deployment_id: checkpoint,
    }
    expect(logSyncJobMessage).toHaveBeenCalledWith(
      42,
      'info',
      'Outgoing HTTP request',
      expect.objectContaining({ ...context, area: 'nais_graphql', status_code: 200 }),
    )
    expect(logSyncJobMessage).toHaveBeenCalledWith(42, 'info', 'Found known deployment - stopping', {
      ...context,
      page_number: 2,
      new_deployment_count: 1,
    })
    expect(logSyncJobMessage).toHaveBeenCalledWith(42, 'info', 'Finished fetching new Nais deployments', {
      ...context,
      page_count: 2,
      new_deployment_count: 1,
      stopped_early: true,
    })
    expect(logSyncJobMessage).toHaveBeenCalledWith(42, 'info', 'Nais sync continued', undefined)
  })
})

describe('fetchApplicationDeployments completeness validation', () => {
  it('returns deployments only after validating the complete pagination', async () => {
    const fetchMock = mockPages([
      { nodes: [{ id: 'deployment-b' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-a' },
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-b' },
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-c' },
      { nodes: [{ id: 'deployment-b' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-d' },
    ])

    const deployments = await fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)

    expect(deployments.map((deployment) => deployment.id)).toEqual(['deployment-a', 'deployment-b'])
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('accepts the third enumeration when it matches the second ID set', async () => {
    vi.useFakeTimers()
    let notifySecondEnumerationStarted = () => {}
    const secondEnumerationStarted = new Promise<void>((resolve) => {
      notifySecondEnumerationStarted = resolve
    })
    const fetchMock = mockPages(
      [
        { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-a' },
        { nodes: [{ id: 'deployment-b' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-b' },
        { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-c' },
        { nodes: [{ id: 'deployment-c' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-d' },
        { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-e' },
        { nodes: [{ id: 'deployment-c' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-f' },
      ],
      (callCount) => {
        if (callCount === 4) notifySecondEnumerationStarted()
      },
    )

    const deploymentsPromise = fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)
    await secondEnumerationStarted
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).toHaveBeenCalledTimes(4)

    await vi.advanceTimersByTimeAsync(1)
    const deployments = await deploymentsPromise

    expect(deployments.map((deployment) => deployment.id)).toEqual(['deployment-a', 'deployment-c'])
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it('rejects three complete enumerations when no consecutive ID sets match', async () => {
    const fetchMock = mockPages([
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-a' },
      { nodes: [{ id: 'deployment-b' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-b' },
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-c' },
      { nodes: [{ id: 'deployment-c' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-d' },
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-e' },
      { nodes: [{ id: 'deployment-d' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-f' },
    ])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toMatchObject({
      name: 'NaisDeploymentEnumerationError',
      validation: { reason: 'deployment_id_set_changed' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it('rejects an incomplete second enumeration instead of using the first result', async () => {
    const fetchMock = mockPages([
      { nodes: [{ id: 'deployment-a' }], totalCount: 1, hasNextPage: false, endCursor: 'cursor-a' },
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-b' },
    ])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toMatchObject({
      name: 'NaisDeploymentEnumerationError',
      validation: { reason: 'id_count_mismatch' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects duplicate deployment IDs across pages', async () => {
    mockPages([
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-a' },
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-b' },
    ])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toMatchObject({
      name: 'NaisDeploymentEnumerationError',
      validation: { reason: 'duplicate_deployment_id', pageIndex: 1 },
    })
  })

  it('rejects an ID count that does not match totalCount', async () => {
    mockPages([{ nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: false, endCursor: 'cursor-a' }])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toMatchObject({
      name: 'NaisDeploymentEnumerationError',
      validation: { reason: 'id_count_mismatch' },
    })
  })

  it('rejects changing totalCount between pages', async () => {
    mockPages([
      { nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: 'cursor-a' },
      { nodes: [{ id: 'deployment-b' }], totalCount: 3, hasNextPage: false, endCursor: 'cursor-b' },
    ])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toMatchObject({
      name: 'NaisDeploymentEnumerationError',
      validation: { reason: 'inconsistent_total_count', pageIndex: 1 },
    })
  })

  it('rejects a missing application instead of returning a partial list', async () => {
    mockPages([null])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toBeInstanceOf(
      NaisDeploymentEnumerationError,
    )
  })

  it('rejects a repeated cursor before requesting another page', async () => {
    const fetchMock = mockPages([
      { nodes: [{ id: 'deployment-a' }], totalCount: 3, hasNextPage: true, endCursor: 'cursor-a' },
      { nodes: [{ id: 'deployment-b' }], totalCount: 3, hasNextPage: true, endCursor: 'cursor-a' },
    ])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toMatchObject({
      name: 'NaisDeploymentEnumerationError',
      validation: { reason: 'duplicate_cursor', pageIndex: 1 },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects a next-page response without an end cursor', async () => {
    mockPages([{ nodes: [{ id: 'deployment-a' }], totalCount: 2, hasNextPage: true, endCursor: null }])

    await expect(fetchApplicationDeployments('team-a', 'prod-gcp', 'app-a', 1)).rejects.toMatchObject({
      name: 'NaisDeploymentEnumerationError',
      validation: { reason: 'missing_cursor', pageIndex: 0 },
    })
  })
})
