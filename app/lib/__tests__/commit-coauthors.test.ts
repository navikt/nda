import { beforeEach, describe, expect, it, vi } from 'vitest'
import { collectCommitCoauthors as collect, getCommitCoauthorLookup } from '~/lib/github/commit-coauthors.server'

const { graphql, compareCommits, getRepo, haveSameCommitTree } = vi.hoisted(() => ({
  graphql: vi.fn(),
  compareCommits: vi.fn(),
  getRepo: vi.fn(),
  haveSameCommitTree: vi.fn(),
}))
vi.mock('~/lib/github/client.server', () => ({
  getGitHubClient: () => ({ graphql, repos: { compareCommits, get: getRepo } }),
}))
vi.mock('~/lib/github/git.server', () => ({ haveSameCommitTree }))

const sha = 'a'.repeat(40)
const message = 'Endre leveranse\n\nCo-authored-by: Glad Fjord <glad-fjord@example.test>'
const lookup = { repository: 'navikt/example', githubRepoId: '12', shas: [sha] }
const hasGitHubQuota = vi.fn()
const collectCommitCoauthors = (work: Parameters<typeof collect>[0]) => collect(work, hasGitHubQuota)

function authors(logins: Array<string | null>, endCursor: string | null = null) {
  return {
    authors: {
      nodes: logins.map((login) => ({ user: login === null ? null : { login } })),
      pageInfo: { hasNextPage: endCursor !== null, endCursor },
    },
  }
}

describe('collectCommitCoauthors', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getRepo.mockResolvedValue({ data: { id: 12 } })
    hasGitHubQuota.mockReturnValue(true)
  })

  it('only looks up candidate commits and keeps linked coauthors from every page', async () => {
    graphql
      .mockResolvedValueOnce({
        repository: { databaseId: 12, commit0: authors(['Primary', 'Glad-Fjord', null], 'next') },
      })
      .mockResolvedValueOnce({ repository: { databaseId: 12, commit0: authors(['Rolig-Dal', 'glad-fjord']) } })

    const work = getCommitCoauthorLookup({
      ...lookup,
      commitSha: sha,
      commitsBetween: [
        { sha, message },
        { sha, message },
        { sha: 'b'.repeat(40), message: 'Endre noe annet' },
      ],
    })
    expect(work).toEqual(lookup)
    await expect(collectCommitCoauthors(lookup)).resolves.toEqual(['glad-fjord', 'rolig-dal'])
    expect(graphql).toHaveBeenCalledTimes(2)
    expect(graphql.mock.calls[0][0]).not.toContain('commit1')
    expect(graphql.mock.calls[1][0]).toContain('after: "next"')
  })

  it('rejects coauthors from a different repository using the same name', async () => {
    graphql.mockResolvedValue({ repository: { databaseId: 13, commit0: authors(['primary', 'glad-fjord']) } })
    await expect(collectCommitCoauthors(lookup)).rejects.toThrow('GitHub repository identity did not match')
  })

  it('uses the deployed commit when there are no new commits to compare', async () => {
    graphql.mockResolvedValue({ repository: { databaseId: 12, commit0: authors(['primary', 'glad-fjord']) } })
    const work = getCommitCoauthorLookup({ ...lookup, commitSha: sha, commitsBetween: [] })
    expect(work).toEqual(lookup)
    await expect(collectCommitCoauthors(lookup)).resolves.toEqual(['glad-fjord'])
  })

  const intermediateSha = 'b'.repeat(40)
  const rangeLookup = {
    repository: lookup.repository,
    githubRepoId: lookup.githubRepoId,
    comparisonRange: { baseSha: 'c'.repeat(40), headSha: sha },
  }

  it('can defer or retry a partial comparison and find coauthors beyond the first 250 commits', async () => {
    const commits = Array.from({ length: 250 }, (_, i) => ({
      sha: i.toString(16).padStart(40, '0'),
      commit: { message: 'Endre leveranse' },
    }))
    const comparisonPage = (pageCommits: typeof commits) => ({
      data: { commits: pageCommits, status: 'ahead', total_commits: 251, files: [{}] },
    })
    hasGitHubQuota.mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(false)
    await expect(collectCommitCoauthors(rangeLookup)).resolves.toBeNull()
    expect(compareCommits).not.toHaveBeenCalled()

    compareCommits
      .mockResolvedValueOnce(comparisonPage(commits.slice(0, 100)))
      .mockResolvedValueOnce(comparisonPage(commits.slice(0, 100)))
      .mockRejectedValueOnce(new Error('GitHub unavailable'))
      .mockResolvedValueOnce(comparisonPage(commits.slice(0, 100)))
      .mockResolvedValueOnce(comparisonPage(commits.slice(100, 200)))
      .mockResolvedValueOnce(comparisonPage([...commits.slice(200), { sha: intermediateSha, commit: { message } }]))
    graphql.mockResolvedValue({ repository: { databaseId: 12, commit0: authors(['primary', 'glad-fjord']) } })

    await expect(collectCommitCoauthors(rangeLookup)).resolves.toBeNull()
    expect(compareCommits).toHaveBeenCalledTimes(1)
    expect(graphql).not.toHaveBeenCalled()
    await expect(collectCommitCoauthors(rangeLookup)).rejects.toThrow('GitHub unavailable')
    expect(graphql).not.toHaveBeenCalled()
    await expect(collectCommitCoauthors(rangeLookup)).resolves.toEqual(['glad-fjord'])
    expect(compareCommits).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3, per_page: 100 }))
    expect(graphql.mock.calls[0][0]).toContain(`object(expression: "${intermediateSha}")`)
  })

  it('defers the tree check when quota is low and rejects an inconclusive result', async () => {
    compareCommits.mockResolvedValue({
      data: { commits: [], status: 'behind', total_commits: 0, files: [] },
    })
    haveSameCommitTree.mockResolvedValue(null)
    hasGitHubQuota.mockReturnValueOnce(true).mockReturnValueOnce(false)

    await expect(collectCommitCoauthors(rangeLookup)).resolves.toBeNull()
    expect(hasGitHubQuota).toHaveBeenLastCalledWith(3)
    expect(haveSameCommitTree).not.toHaveBeenCalled()

    await expect(collectCommitCoauthors(rangeLookup)).rejects.toThrow('did not establish the commits')
    expect(graphql).not.toHaveBeenCalled()
  })
})
