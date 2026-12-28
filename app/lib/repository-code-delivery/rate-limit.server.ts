import { getGitHubRateLimitRemaining } from '~/lib/github'

const REPOSITORY_CODE_DELIVERY_REST_RESERVE = 5_000

export class GitHubRateLimitSafetyBufferReachedError extends Error {
  constructor(remaining: number) {
    super(`GitHub rate limit safety buffer reached (${remaining} remaining)`)
    this.name = 'GitHubRateLimitSafetyBufferReachedError'
  }
}

export function isRepositoryCodeDeliveryRateLimitLow(remaining: number | null): remaining is number {
  return remaining !== null && remaining <= REPOSITORY_CODE_DELIVERY_REST_RESERVE
}

export function assertGitHubRateLimitBudget(): void {
  const remaining = getGitHubRateLimitRemaining()
  if (isRepositoryCodeDeliveryRateLimitLow(remaining)) {
    throw new GitHubRateLimitSafetyBufferReachedError(remaining)
  }
}
