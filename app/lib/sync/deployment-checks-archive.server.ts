import { withTransaction } from '~/db/connection.server'
import {
  getDeploymentsDueForChecksArchive,
  updateDeploymentsChecksArchive,
} from '~/db/deployment-checks-archive.server'
import { saveChecksRawSnapshot } from '~/db/github-data/checks-raw-snapshots.server'
import { isChecksResultDefinitive } from '~/lib/github/checks-snapshot'
import { getGitHubClient, getGitHubRateLimitError } from '~/lib/github/client.server'
import { type GitHubRepositoryIdentity, getRepositoryIdentityById } from '~/lib/github/git.server'
import { listCheckRunsForRef } from '~/lib/github/pr/checks.server'
import { logger } from '~/lib/logger.server'
import {
  assertGitHubRateLimitBudget,
  GitHubRateLimitSafetyBufferReachedError,
} from '~/lib/repository-code-delivery/rate-limit.server'

const CHECKS_ARCHIVE_BATCH_SIZE = 25

async function fetchDeploymentChecks(identity: GitHubRepositoryIdentity | null, githubRepoId: string, sha: string) {
  assertGitHubRateLimitBudget()
  if (!identity || String(identity.id) !== githubRepoId) {
    throw new Error('GitHub repository identity could not be confirmed')
  }
  const { owner, name } = identity
  const observedAt = new Date()
  const { checkRuns, apiVersion } = await listCheckRunsForRef(getGitHubClient(), owner, name, sha, {
    filter: 'all',
    beforePage: assertGitHubRateLimitBudget,
  })
  const isDefinitive = isChecksResultDefinitive(checkRuns)
  const maxObservations = checkRuns.length === 0 ? 2 : isDefinitive ? 1 : 24
  return { owner, name, observedAt, checkRuns, apiVersion, isDefinitive, maxObservations }
}

export async function archiveChecksForNewDeployments(): Promise<void> {
  const candidates = await getDeploymentsDueForChecksArchive(CHECKS_ARCHIVE_BATCH_SIZE)
  const groups = new Map<string, { githubRepoId: string; sha: string; ids: number[] }>()
  for (const { id, githubRepoId, sha, reusableSnapshotId } of candidates) {
    if (reusableSnapshotId !== null) {
      await updateDeploymentsChecksArchive([id], githubRepoId, sha, {
        snapshotId: reusableSnapshotId,
        maxObservations: 1,
      })
      continue
    }
    const key = `${githubRepoId}:${sha}`
    const group = groups.get(key)
    if (group) group.ids.push(id)
    else groups.set(key, { githubRepoId, sha, ids: [id] })
  }

  const identities = new Map<string, GitHubRepositoryIdentity | null>()
  for (const { githubRepoId, sha, ids } of groups.values()) {
    try {
      assertGitHubRateLimitBudget()
      if (!identities.has(githubRepoId)) {
        identities.set(githubRepoId, await getRepositoryIdentityById(Number(githubRepoId)))
      }
      const { owner, name, observedAt, checkRuns, apiVersion, isDefinitive, maxObservations } =
        await fetchDeploymentChecks(identities.get(githubRepoId) ?? null, githubRepoId, sha)
      await withTransaction(async (client) => {
        const snapshotId = await saveChecksRawSnapshot(
          owner,
          name,
          Number(githubRepoId),
          sha,
          null,
          isDefinitive,
          checkRuns,
          apiVersion,
          observedAt,
          { deploymentArchive: true, client },
        )
        await updateDeploymentsChecksArchive(ids, githubRepoId, sha, { snapshotId, maxObservations }, client)
      })
    } catch (error) {
      if (error instanceof GitHubRateLimitSafetyBufferReachedError || getGitHubRateLimitError(error)) break
      await updateDeploymentsChecksArchive(ids, githubRepoId, sha, null)
      logger.warn('Could not archive GitHub check runs for deployments', {
        deploymentIds: ids,
        githubRepoId,
        sha,
        error,
      })
    }
  }
}
