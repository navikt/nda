import { type EstablishmentGrounds, getEstablishmentContext } from '~/db/repository-code-delivery-establishment.server'
import { getCommitAncestryStatus, getRepositoryId, isCommitOnBranch } from '~/lib/github'
import { type AncestryStatus, decideEstablishmentGrounds } from './grounds'
import { assertGitHubRateLimitBudget } from './rate-limit.server'

export async function evaluateEstablishmentGrounds(deploymentId: number): Promise<EstablishmentGrounds | null> {
  const context = await getEstablishmentContext(deploymentId)
  if (!context) return null

  const { githubOwner, githubRepoName, defaultBranch, headSha, latestDeliveryHeadSha, headHasDelivery } = context
  assertGitHubRateLimitBudget()
  const currentGithubRepoId = await getRepositoryId(githubOwner, githubRepoName)
  const identity =
    currentGithubRepoId === null ? 'unknown' : currentGithubRepoId === context.githubRepoId ? 'match' : 'mismatch'
  if (identity !== 'match') {
    return decideEstablishmentGrounds({
      headSha,
      baseSha: latestDeliveryHeadSha,
      identity,
      onApprovedBranch: null,
      ancestry: null,
    })
  }

  let onApprovedBranch: boolean | null = null
  if (defaultBranch) {
    assertGitHubRateLimitBudget()
    onApprovedBranch = await isCommitOnBranch(githubOwner, githubRepoName, headSha, defaultBranch)
  }

  let ancestry: AncestryStatus | null | 'not_required' = 'not_required'
  if (onApprovedBranch === true && !headHasDelivery && latestDeliveryHeadSha) {
    assertGitHubRateLimitBudget()
    ancestry = await getCommitAncestryStatus(
      githubOwner,
      githubRepoName,
      latestDeliveryHeadSha,
      headSha,
      context.githubRepoId,
    )
  }

  return decideEstablishmentGrounds({
    headSha,
    baseSha: latestDeliveryHeadSha,
    identity,
    onApprovedBranch,
    ancestry,
  })
}
