import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  deferDeploymentChecksArchive,
  getDeploymentsDueForChecksArchive,
  saveDeploymentChecksArchive,
} from '~/db/deployment-checks-archive.server'
import { getGitHubRateLimitRemaining } from '~/lib/github/client.server'
import { getRepositoryIdentityById } from '~/lib/github/git.server'
import { archiveChecksForNewDeployments } from '../deployment-checks-archive.server'

const { iterator, listForRef } = vi.hoisted(() => ({ iterator: vi.fn(), listForRef: vi.fn() }))

vi.mock('~/db/deployment-checks-archive.server', () => ({
  deferDeploymentChecksArchive: vi.fn(),
  getDeploymentsDueForChecksArchive: vi.fn(),
  saveDeploymentChecksArchive: vi.fn(),
}))
vi.mock('~/lib/github/client.server', () => ({
  getGitHubClient: () => ({ paginate: { iterator }, checks: { listForRef } }),
  getGitHubRateLimitError: vi.fn(),
  getGitHubRateLimitRemaining: vi.fn(),
}))
vi.mock('~/lib/github/git.server', () => ({ getRepositoryIdentityById: vi.fn() }))
vi.mock('~/lib/logger.server', () => ({ logger: { warn: vi.fn() } }))

const sha = 'a'.repeat(40)
const complete = { id: 20, status: 'completed', conclusion: 'failure', completed_at: '2026-12-27T12:45:00Z' }

describe('archiveChecksForNewDeployments', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(getGitHubRateLimitRemaining).mockReturnValue(null)
    vi.mocked(getDeploymentsDueForChecksArchive).mockResolvedValue([
      { id: 1, githubRepoId: '900', sha },
      { id: 2, githubRepoId: '900', sha },
    ])
    vi.mocked(getRepositoryIdentityById).mockResolvedValue({
      id: 900,
      owner: 'navikt',
      name: 'glad-fjord',
      defaultBranch: 'main',
    })
  })

  it('archives all pages and shares the exact-SHA result across deployments', async () => {
    const rerun = { ...complete, id: 21, conclusion: 'success' }
    iterator.mockReturnValue([
      { data: [complete], headers: { link: '<https://api.github.com/next>; rel="next"' } },
      { data: [rerun], headers: {} },
    ])

    await archiveChecksForNewDeployments()

    expect(iterator).toHaveBeenCalledExactlyOnceWith(listForRef, {
      owner: 'navikt',
      repo: 'glad-fjord',
      ref: sha,
      filter: 'all',
      per_page: 100,
    })
    expect(saveDeploymentChecksArchive).toHaveBeenCalledExactlyOnceWith(
      [1, 2],
      '900',
      sha,
      expect.any(Date),
      [complete, rerun],
      1,
    )
  })

  it('does not store partial pagination or count it as a failed lookup when quota runs low', async () => {
    iterator.mockImplementation(function* () {
      vi.mocked(getGitHubRateLimitRemaining).mockReturnValue(5_000)
      yield { data: [complete], headers: { link: '<https://api.github.com/next>; rel="next"' } }
      throw new Error('must not fetch the next page')
    })

    await archiveChecksForNewDeployments()

    expect(saveDeploymentChecksArchive).not.toHaveBeenCalled()
    expect(deferDeploymentChecksArchive).not.toHaveBeenCalled()
  })

  it('leaves the GitHub reserve for other sync work', async () => {
    vi.mocked(getGitHubRateLimitRemaining).mockReturnValue(5_000)

    await archiveChecksForNewDeployments()

    expect(getDeploymentsDueForChecksArchive).not.toHaveBeenCalled()
    expect(getRepositoryIdentityById).not.toHaveBeenCalled()
  })

  it('defers fetching if GitHub returns a different repository identity', async () => {
    vi.mocked(getRepositoryIdentityById).mockResolvedValue({
      id: 901,
      owner: 'navikt',
      name: 'glad-fjord',
      defaultBranch: 'main',
    })

    await archiveChecksForNewDeployments()

    expect(iterator).not.toHaveBeenCalled()
    expect(saveDeploymentChecksArchive).not.toHaveBeenCalled()
    expect(deferDeploymentChecksArchive).toHaveBeenCalledExactlyOnceWith([1, 2])
  })
})
