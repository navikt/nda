import { isFullCommitSha } from '~/lib/git-constants'
import type { CommitCoauthorLookup, VerificationInput } from '~/lib/verification/types'
import { getGitHubClient } from './client.server'
import { haveSameCommitTree } from './git.server'

type CommitCoauthorCandidates = Extract<CommitCoauthorLookup, { shas: string[] }>
type CommitCoauthorComparison = Extract<CommitCoauthorLookup, { comparisonRange: unknown }>
type CommitMessage = Pick<VerificationInput['commitsBetween'][number], 'sha' | 'message'>

type CommitAuthorsPage = {
  authors: {
    nodes: Array<{ user: { login: string } | null } | null> | null
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
  }
}

type CommitAuthorsResponse = {
  repository: (Record<`commit${number}`, CommitAuthorsPage | null> & { databaseId: number | null }) | null
}

function candidateShas(commitSha: string, commitsBetween: readonly CommitMessage[]): string[] {
  const hashes = commitsBetween.length
    ? commitsBetween.filter(({ message }) => /^Co-authored-by:[ \t]/im.test(message)).map(({ sha }) => sha)
    : [commitSha]
  return [...new Set(hashes.filter(isFullCommitSha).map((sha) => sha.toLowerCase()))]
}

export function getCommitCoauthorLookup(
  input: Pick<VerificationInput, 'commitSha' | 'githubRepoId' | 'repository'> & {
    commitsBetween: readonly CommitMessage[]
  },
): CommitCoauthorCandidates | undefined {
  const { commitSha, commitsBetween, githubRepoId, repository } = input
  if (!githubRepoId) return undefined

  return { githubRepoId, repository, shas: candidateShas(commitSha, commitsBetween) }
}

async function getComparedCommitCandidates(
  lookup: CommitCoauthorComparison,
  hasGitHubQuota: (requests?: number) => boolean,
): Promise<string[] | null> {
  const { githubRepoId, repository, comparisonRange } = lookup
  const { baseSha, headSha } = comparisonRange
  const [owner, repo] = repository.split('/')
  const client = getGitHubClient()
  const pageSize = 100
  const fetchPage = (page: number) =>
    client.repos.compareCommits({ owner, repo, base: baseSha, head: headSha, per_page: pageSize, page })
  if (!hasGitHubQuota(2)) return null
  const [firstPage, repoResponse] = await Promise.all([fetchPage(1), client.repos.get({ owner, repo })])
  if (String(repoResponse.data.id) !== githubRepoId) {
    throw new Error('GitHub did not return a comparison for the coauthor lookup repository')
  }

  const { total_commits: totalCommits, status, files } = firstPage.data
  const commits = new Map<string, CommitMessage>()
  for (let page = 1; page <= Math.max(1, Math.ceil(totalCommits / pageSize)); page++) {
    if (page > 1 && !hasGitHubQuota()) return null
    const { data } = page === 1 ? firstPage : await fetchPage(page)
    const expectedSize = Math.min(pageSize, totalCommits - (page - 1) * pageSize)
    if (data.total_commits !== totalCommits || data.commits.length !== expectedSize) {
      throw new Error('GitHub returned an incomplete comparison for coauthor lookup')
    }
    for (const { sha, commit } of data.commits) commits.set(sha, { sha, message: commit.message })
  }
  if (commits.size !== totalCommits) {
    throw new Error('GitHub returned an incomplete comparison for coauthor lookup')
  }
  if (commits.size === 0 && baseSha !== headSha) {
    const needsTreeComparison = !files?.length && status !== 'identical'
    if (needsTreeComparison && !hasGitHubQuota(3)) return null
    if (files?.length || (needsTreeComparison && (await haveSameCommitTree(owner, repo, baseSha, headSha)) !== true)) {
      throw new Error('GitHub comparison did not establish the commits for coauthor lookup')
    }
  }

  return candidateShas(headSha, [...commits.values()])
}

export async function collectCommitCoauthors(
  lookup: CommitCoauthorLookup,
  hasGitHubQuota: (requests?: number) => boolean,
): Promise<string[] | null> {
  const { githubRepoId, repository: name } = lookup
  const [owner, repo] = name.split('/')
  const candidates = 'shas' in lookup ? lookup.shas : await getComparedCommitCandidates(lookup, hasGitHubQuota)
  if (candidates === null) return null
  const shas = candidates.filter(isFullCommitSha)
  const coauthors = new Set<string>()

  for (let offset = 0; offset < shas.length; offset += 20) {
    let pages: Array<{ sha: string; cursor: string | null }> = shas
      .slice(offset, offset + 20)
      .map((sha) => ({ sha, cursor: null }))
    while (pages.length) {
      const fields = pages
        .map(
          ({ sha, cursor }, i) => `commit${i}: object(expression: "${sha}") {
            ... on Commit {
              authors(first: 100${cursor ? `, after: ${JSON.stringify(cursor)}` : ''}) {
                nodes { user { login } }
                pageInfo { hasNextPage endCursor }
              }
            }
          }`,
        )
        .join('\n')
      const { repository }: CommitAuthorsResponse = await getGitHubClient().graphql(
        `query CommitCoauthors($owner: String!, $repo: String!) {
          repository(owner: $owner, name: $repo) { databaseId ${fields} }
        }`,
        { owner, repo },
      )
      if (!repository || String(repository.databaseId) !== githubRepoId) {
        throw new Error('GitHub repository identity did not match coauthor lookup')
      }

      pages = pages.flatMap(({ sha, cursor }, i) => {
        const authors = repository[`commit${i}`]?.authors
        if (!authors?.nodes) throw new Error('GitHub did not return commit authors')
        for (const author of cursor === null ? authors.nodes.slice(1) : authors.nodes) {
          if (author?.user?.login) coauthors.add(author.user.login.toLowerCase())
        }
        const { hasNextPage, endCursor } = authors.pageInfo
        if (!hasNextPage) return []
        if (!endCursor || endCursor === cursor) throw new Error('GitHub did not return a new commit authors cursor')
        return [{ sha, cursor: endCursor }]
      })
    }
  }
  return [...coauthors].sort()
}
