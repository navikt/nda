import {
  deferDeploymentChecksArchive,
  getDeploymentsDueForChecksArchive,
  saveDeploymentChecksArchive,
} from '~/db/deployment-checks-archive.server'
import { getGitHubClient, getGitHubRateLimitError, getGitHubRateLimitRemaining } from '~/lib/github/client.server'
import { type GitHubRepositoryIdentity, getRepositoryIdentityById } from '~/lib/github/git.server'
import { logger } from '~/lib/logger.server'
import { isRepositoryCodeDeliveryRateLimitLow } from '~/lib/repository-code-delivery/rate-limit.server'

const CHECKS_ARCHIVE_BATCH_SIZE = 25

function hasGitHubQuota(): boolean {
  return !isRepositoryCodeDeliveryRateLimitLow(getGitHubRateLimitRemaining())
}

async function fetchCheckRuns(identity: GitHubRepositoryIdentity | null, githubRepoId: string, sha: string) {
  if (!hasGitHubQuota()) return null
  if (!identity || String(identity.id) !== githubRepoId) {
    throw new Error('GitHub repository identity could not be confirmed')
  }
  const client = getGitHubClient()
  const iterator = client.paginate.iterator(client.checks.listForRef, {
    owner: identity.owner,
    repo: identity.name,
    ref: sha,
    filter: 'all',
    per_page: 100,
  })
  const checks = []
  for await (const page of iterator) {
    checks.push(...page.data)
    if (page.headers.link?.includes('rel="next"') && !hasGitHubQuota()) return null
  }
  return checks
}

export async function archiveChecksForNewDeployments(): Promise<void> {
  if (!hasGitHubQuota()) return
  const deployments = await getDeploymentsDueForChecksArchive(CHECKS_ARCHIVE_BATCH_SIZE)
  const groups = new Map<string, { githubRepoId: string; sha: string; ids: number[] }>()
  for (const { id, githubRepoId, sha } of deployments) {
    const key = `${githubRepoId}:${sha}`
    const group = groups.get(key)
    if (group) group.ids.push(id)
    else groups.set(key, { githubRepoId, sha, ids: [id] })
  }

  const identities = new Map<string, GitHubRepositoryIdentity | null>()
  for (const { githubRepoId, sha, ids } of groups.values()) {
    if (!hasGitHubQuota()) break
    try {
      if (!identities.has(githubRepoId)) {
        identities.set(githubRepoId, await getRepositoryIdentityById(Number(githubRepoId)))
      }
      const observedAt = new Date()
      const checks = await fetchCheckRuns(identities.get(githubRepoId) ?? null, githubRepoId, sha)
      if (!checks) break
      const maxObservations = checks.length === 0 ? 2 : checks.some(({ status }) => status !== 'completed') ? 24 : 1
      await saveDeploymentChecksArchive(ids, githubRepoId, sha, observedAt, checks, maxObservations)
    } catch (error) {
      if (getGitHubRateLimitError(error) || !hasGitHubQuota()) break
      await deferDeploymentChecksArchive(ids)
      logger.warn('Could not archive GitHub check runs for deployments', {
        deploymentIds: ids,
        githubRepoId,
        sha,
        error,
      })
    }
  }
}
