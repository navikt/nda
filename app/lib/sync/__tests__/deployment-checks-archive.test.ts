import { beforeEach, expect, it, vi } from 'vitest'
import { withTransaction } from '~/db/connection.server'
import {
  getDeploymentsDueForChecksArchive,
  updateDeploymentsChecksArchive,
} from '~/db/deployment-checks-archive.server'
import { saveChecksRawSnapshot } from '~/db/github-data/checks-raw-snapshots.server'
import type { RawCheckRun } from '~/lib/github/checks-snapshot'
import { getRepositoryIdentityById } from '~/lib/github/git.server'
import { listAllCheckRunsForRef } from '~/lib/github/pr/checks.server'
import { assertGitHubRateLimitBudget } from '~/lib/repository-code-delivery/rate-limit.server'
import { archiveChecksForNewDeployments } from '../deployment-checks-archive.server'

vi.mock('~/db/connection.server', () => ({ withTransaction: vi.fn() }))
vi.mock('~/db/deployment-checks-archive.server', () => ({
  getDeploymentsDueForChecksArchive: vi.fn(),
  updateDeploymentsChecksArchive: vi.fn(),
}))
vi.mock('~/db/github-data/checks-raw-snapshots.server', () => ({ saveChecksRawSnapshot: vi.fn() }))
vi.mock('~/lib/github/client.server', () => ({ getGitHubClient: vi.fn(), getGitHubRateLimitError: vi.fn() }))
vi.mock('~/lib/github/git.server', () => ({ getRepositoryIdentityById: vi.fn() }))
vi.mock('~/lib/github/pr/checks.server', () => ({ listAllCheckRunsForRef: vi.fn() }))
vi.mock('~/lib/repository-code-delivery/rate-limit.server', () => ({
  assertGitHubRateLimitBudget: vi.fn(),
  GitHubRateLimitSafetyBufferReachedError: class extends Error {},
}))

const sha = 'a'.repeat(40)
const client = {} as Parameters<Parameters<typeof withTransaction>[0]>[0]
const apiVersion = { apiVersion: '2022-11-28', apiDeprecatedAt: null, apiSunsetAt: null }

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(withTransaction).mockImplementation((run) => run(client))
  vi.mocked(getRepositoryIdentityById).mockResolvedValue({
    id: 900,
    owner: 'navikt',
    name: 'glad-fjord',
    defaultBranch: null,
  })
})

it('links a reusable snapshot without fetching from GitHub or writing another snapshot', async () => {
  vi.mocked(getDeploymentsDueForChecksArchive).mockResolvedValue([
    { id: 1, githubRepoId: '900', sha, reusableSnapshotId: 8 },
  ])

  await archiveChecksForNewDeployments()

  expect(updateDeploymentsChecksArchive).toHaveBeenCalledExactlyOnceWith([1], '900', sha, {
    snapshotId: 8,
    maxObservations: 1,
  })
  expect(getRepositoryIdentityById).not.toHaveBeenCalled()
  expect(listAllCheckRunsForRef).not.toHaveBeenCalled()
  expect(saveChecksRawSnapshot).not.toHaveBeenCalled()
})

it('defers a failed check lookup without saving a snapshot or counting an observation', async () => {
  vi.mocked(getDeploymentsDueForChecksArchive).mockResolvedValue([
    { id: 1, githubRepoId: '900', sha, reusableSnapshotId: null },
  ])
  vi.mocked(listAllCheckRunsForRef).mockRejectedValue(new Error('Incomplete pagination'))

  await archiveChecksForNewDeployments()

  expect(withTransaction).not.toHaveBeenCalled()
  expect(saveChecksRawSnapshot).not.toHaveBeenCalled()
  expect(updateDeploymentsChecksArchive).toHaveBeenCalledExactlyOnceWith([1], '900', sha, null)
})

it('makes one unscoped exact-SHA request and stores one snapshot for multiple deployments', async () => {
  vi.mocked(getDeploymentsDueForChecksArchive).mockResolvedValue(
    [1, 2].map((id) => ({ id, githubRepoId: '900', sha, reusableSnapshotId: null })),
  )
  const checkRuns = [{ id: 20, status: 'completed' } as RawCheckRun]
  vi.mocked(listAllCheckRunsForRef).mockResolvedValue({ checkRuns, apiVersion })
  vi.mocked(saveChecksRawSnapshot).mockResolvedValue(9)

  await archiveChecksForNewDeployments()

  expect(listAllCheckRunsForRef).toHaveBeenCalledExactlyOnceWith(
    undefined,
    'navikt',
    'glad-fjord',
    sha,
    assertGitHubRateLimitBudget,
  )
  expect(saveChecksRawSnapshot).toHaveBeenCalledExactlyOnceWith(
    'navikt',
    'glad-fjord',
    900,
    sha,
    null,
    true,
    checkRuns,
    apiVersion,
    expect.any(Date),
    { deploymentArchive: true, client },
  )
  expect(updateDeploymentsChecksArchive).toHaveBeenCalledExactlyOnceWith(
    [1, 2],
    '900',
    sha,
    { snapshotId: 9, maxObservations: 1 },
    client,
  )
})
