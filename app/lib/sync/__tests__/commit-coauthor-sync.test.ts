import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pool } from '~/db/connection.server'
import { collectCommitCoauthors } from '~/lib/github/commit-coauthors.server'
import { syncDeploymentCoauthors } from '../commit-coauthor-sync.server'

vi.mock('~/db/connection.server', () => ({ pool: { query: vi.fn() } }))
vi.mock('~/lib/github/client.server', () => ({
  GITHUB_RATE_LIMIT_SAFETY_BUFFER: 200,
  getGitHubRateLimitError: () => null,
  getGitHubRateLimitRemaining: () => 500,
}))
vi.mock('~/lib/github/commit-coauthors.server', () => ({ collectCommitCoauthors: vi.fn() }))
vi.mock('~/lib/logger.server', () => ({ logger: { warn: vi.fn() } }))

describe('syncDeploymentCoauthors', () => {
  const commitSha = 'a'.repeat(40)
  const lookup = { githubRepoId: '123', repository: 'navikt/test', shas: [commitSha] }
  const pending = { id: 1, commit_sha: commitSha, lookup }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(pool.query).mockResolvedValue({ rows: [pending, { ...pending, id: 2 }] } as never)
    vi.mocked(collectCommitCoauthors).mockResolvedValue(['coauthor'])
  })

  it('defers without recording an attempt when GraphQL returns RATE_LIMITED', async () => {
    vi.mocked(collectCommitCoauthors).mockRejectedValueOnce(
      Object.assign(new Error('GraphQL request failed'), { errors: [{ type: 'RATE_LIMITED' }] }),
    )

    await syncDeploymentCoauthors(1)

    expect(collectCommitCoauthors).toHaveBeenCalledTimes(1)
    expect(pool.query).toHaveBeenCalledTimes(1)

    await syncDeploymentCoauthors(1)

    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('SET commit_coauthor_usernames'), [
      pending.id,
      commitSha,
      ['coauthor'],
    ])
  })

  it('records an attempt for other GraphQL errors', async () => {
    vi.mocked(collectCommitCoauthors).mockRejectedValueOnce(
      Object.assign(new Error('GraphQL request failed'), { errors: [{ type: 'NOT_FOUND' }] }),
    )

    await syncDeploymentCoauthors(1)

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('SET commit_coauthor_attempts = commit_coauthor_attempts + 1'),
      [pending.id, commitSha],
    )
    expect(collectCommitCoauthors).toHaveBeenCalledTimes(2)
  })
})
