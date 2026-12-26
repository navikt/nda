import {
  getWorkflowRunRawSnapshotData,
  hasRecentWorkflowRunAttemptShaFailure,
  recordWorkflowRunAttemptShaFailure,
  saveCommitRawSnapshot,
  saveCompareRawSnapshot,
  saveWorkflowRunRawSnapshot,
} from '~/db/github-data.server'
import { isCurrentOrHistoricalNameForRepositoryId } from '~/db/repositories.server'
import {
  isWorkflowRunLookupSuppressed,
  recordWorkflowRunLookupSuccess,
  recordWorkflowRunNotFound,
} from '~/db/workflow-run-lookup-state.server'
import { logger } from '~/lib/logger.server'
import type { CompareData } from '~/lib/verification/types'
import {
  GITHUB_RATE_LIMIT_SAFETY_BUFFER,
  getGitHubAppInstallationId,
  getGitHubClient,
  getGitHubRateLimitError,
  getGitHubRateLimitRemaining,
} from './client.server'
import { mapCompareResponse, type RawCompareResponse } from './compare-snapshot'
import { type ApiVersionMetadata, captureApiVersionMetadata } from './pr-snapshot'

export async function getCommitsBetween(
  owner: string,
  repo: string,
  base: string,
  head: string,
): Promise<{
  compareData: CompareData
  rawData: RawCompareResponse
  apiVersion: ApiVersionMetadata
  githubRepoId: number
} | null> {
  try {
    const client = getGitHubClient()

    logger.info(`🔍 Comparing commits ${base.substring(0, 7)}...${head.substring(0, 7)} in ${owner}/${repo}`)

    const [response, repoResponse] = await Promise.all([
      client.repos.compareCommits({
        owner,
        repo,
        base,
        head,
      }),
      client.repos.get({ owner, repo }),
    ])

    logger.info(`   📊 GitHub API response:`)
    logger.info(`      - Status: ${response.data.status}`)
    logger.info(`      - Ahead by: ${response.data.ahead_by} commits`)
    logger.info(`      - Behind by: ${response.data.behind_by} commits`)
    logger.info(`      - Total commits: ${response.data.total_commits}`)

    logger.info(`      - Commits array length: ${(response.data.commits || []).length}`)
    logger.info(`      - Files array length: ${(response.data.files || []).length}`)

    const compareData = mapCompareResponse(response.data)
    const { commits } = compareData

    logger.info(`✅ Found ${commits.length} commit(s) between ${base.substring(0, 7)} and ${head.substring(0, 7)}`)

    if (commits.length > 0 && commits.length <= 10) {
      logger.info(`   📝 Commits:`)
      commits.forEach((c, idx) => {
        logger.info(
          `      ${idx + 1}. ${c.sha.substring(0, 7)} by ${c.authorUsername}: ${c.message.split('\n')[0].substring(0, 50)}`,
        )
      })
    }

    const apiVersion = captureApiVersionMetadata(response.headers, null)

    return { compareData, rawData: response.data, apiVersion, githubRepoId: repoResponse.data.id }
  } catch (error) {
    logger.error(`❌ Error comparing commits ${base.substring(0, 7)}...${head.substring(0, 7)}:`, error)
    return null
  }
}

export async function haveSameCommitTree(
  owner: string,
  repo: string,
  baseSha: string,
  headSha: string,
): Promise<boolean | null> {
  try {
    const client = getGitHubClient()

    const [baseCommit, headCommit] = await Promise.all([
      client.repos.getCommit({ owner, repo, ref: baseSha }),
      client.repos.getCommit({ owner, repo, ref: headSha }),
    ])

    await Promise.all([
      archiveCommitRawSnapshot(owner, repo, baseSha, baseCommit.data, baseCommit.headers),
      archiveCommitRawSnapshot(owner, repo, headSha, headCommit.data, headCommit.headers),
    ])

    return baseCommit.data.commit.tree?.sha === headCommit.data.commit.tree?.sha
  } catch (error) {
    logger.warn(
      `⚠️ Failed to compare commit trees for ${baseSha.substring(0, 7)}...${headSha.substring(0, 7)} in ${owner}/${repo}:`,
      error as Record<string, unknown>,
    )
    return null
  }
}

export async function archiveCommitRawSnapshot(
  owner: string,
  repo: string,
  sha: string,
  data: unknown,
  headers: Record<string, unknown>,
): Promise<void> {
  try {
    const githubRepoId = await getRepositoryId(owner, repo)
    if (githubRepoId === null) return
    const apiVersion = captureApiVersionMetadata(headers, null)
    await saveCommitRawSnapshot(owner, repo, githubRepoId, sha, data, apiVersion)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(`⚠️ Failed to archive commit ${sha.substring(0, 7)} for ${owner}/${repo}:`, { error: message })
  }
}

type CommitAncestryStatus = 'identical' | 'ahead' | 'behind' | 'diverged'

export async function getCommitAncestryStatus(
  owner: string,
  repo: string,
  baseSha: string,
  headSha: string,
  knownGithubRepoId?: number,
): Promise<CommitAncestryStatus | null> {
  try {
    const client = getGitHubClient()

    const response = await client.repos.compareCommits({
      owner,
      repo,
      base: baseSha,
      head: headSha,
    })

    await archiveCompareRawSnapshot(owner, repo, baseSha, headSha, response.data, response.headers, knownGithubRepoId)

    return response.data.status as CommitAncestryStatus
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(
      `⚠️ Failed to compare commit ancestry ${baseSha.substring(0, 7)}...${headSha.substring(0, 7)} in ${owner}/${repo}:`,
      { error: message },
    )
    return null
  }
}

async function archiveCompareRawSnapshot(
  owner: string,
  repo: string,
  baseSha: string,
  headSha: string,
  data: unknown,
  headers: Record<string, unknown>,
  knownGithubRepoId?: number,
): Promise<void> {
  try {
    const githubRepoId = knownGithubRepoId ?? (await getRepositoryId(owner, repo))
    if (githubRepoId === null) return
    const apiVersion = captureApiVersionMetadata(headers, null)
    await saveCompareRawSnapshot(owner, repo, githubRepoId, baseSha, headSha, data, apiVersion)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(
      `⚠️ Failed to archive compare snapshot ${baseSha.substring(0, 7)}...${headSha.substring(0, 7)} for ${owner}/${repo}:`,
      {
        error: message,
      },
    )
  }
}

export async function isCommitOnBranch(
  owner: string,
  repo: string,
  commitSha: string,
  branch: string,
): Promise<boolean | null> {
  try {
    const client = getGitHubClient()

    const response = await client.repos.compareCommits({
      owner,
      repo,
      base: commitSha,
      head: branch,
    })

    const status = response.data.status
    return status === 'identical' || status === 'ahead'
  } catch (error) {
    logger.warn(
      `⚠️ Failed to check if ${commitSha.substring(0, 7)} is on ${branch} in ${owner}/${repo}:`,
      error as Record<string, unknown>,
    )
    return null
  }
}

export async function getSingleCommitMessage(owner: string, repo: string, commitSha: string): Promise<string | null> {
  try {
    const client = getGitHubClient()
    const response = await client.repos.getCommit({ owner, repo, ref: commitSha })
    await archiveCommitRawSnapshot(owner, repo, commitSha, response.data, response.headers)
    return response.data.commit.message || null
  } catch (error) {
    logger.warn(
      `⚠️ Failed to fetch commit message for ${commitSha.substring(0, 7)} in ${owner}/${repo}:`,
      error as Record<string, unknown>,
    )
    return null
  }
}

type WorkflowRunData = Awaited<ReturnType<ReturnType<typeof getGitHubClient>['actions']['getWorkflowRun']>>['data']

export interface WorkflowRunLookupContext {
  githubRepoId?: number | string | null
  repositoryId?: number | null
  deploymentCreatedAt?: Date
  forceRefresh?: boolean
}

function isWorkflowRunNotFound(error: unknown, identity: GitHubRepositoryIdentity, runId: number): boolean {
  const response = (error as { response?: { status?: unknown; url?: unknown } } | null)?.response
  if (response?.status !== 404 || typeof response.url !== 'string') return false
  const url = response.url.toLowerCase()
  return (
    url === `https://api.github.com/repos/${identity.owner}/${identity.name}/actions/runs/${runId}`.toLowerCase() ||
    url === `https://api.github.com/repositories/${identity.id}/actions/runs/${runId}`
  )
}

async function fetchWorkflowRun(owner: string, repo: string, runId: number, context?: WorkflowRunLookupContext) {
  const client = getGitHubClient()
  const deploymentCreatedAt = context?.deploymentCreatedAt
  const installationId = deploymentCreatedAt ? getGitHubAppInstallationId() : null
  const githubRepoId = context?.githubRepoId
  const key = installationId && githubRepoId ? { installationId, githubRepoId, runId } : null

  if (key && !context?.forceRefresh) {
    try {
      if (await isWorkflowRunLookupSuppressed(key)) return null
    } catch {
      logger.warn('Could not read workflow run lookup state', { github_repo_id: githubRepoId, workflow_run_id: runId })
    }
  }

  const numericGithubRepoId = Number(githubRepoId)
  const identity =
    key && Number.isSafeInteger(numericGithubRepoId) && numericGithubRepoId > 0
      ? await getRepositoryIdentityById(numericGithubRepoId)
      : null
  if (key && (!identity || String(identity.id) !== String(key.githubRepoId))) {
    throw new Error(`Cannot resolve GitHub repository identity for workflow run ${runId}`)
  }

  try {
    const response = await client.actions.getWorkflowRun({
      owner: identity?.owner ?? owner,
      repo: identity?.name ?? repo,
      run_id: runId,
    })
    if (
      key &&
      deploymentCreatedAt &&
      response.status === 200 &&
      response.data.id === runId &&
      String(response.data.repository?.id) === String(key.githubRepoId)
    ) {
      try {
        await recordWorkflowRunLookupSuccess(key, deploymentCreatedAt, new Date())
      } catch {
        logger.warn('Could not record workflow run access', { github_repo_id: githubRepoId, workflow_run_id: runId })
      }
    }
    return response
  } catch (error) {
    if (key && identity && deploymentCreatedAt && isWorkflowRunNotFound(error, identity, runId)) {
      const failedAt = new Date()
      const currentIdentity = await getRepositoryIdentityById(numericGithubRepoId)
      if (
        !currentIdentity ||
        currentIdentity.id !== identity.id ||
        currentIdentity.owner.toLowerCase() !== identity.owner.toLowerCase() ||
        currentIdentity.name.toLowerCase() !== identity.name.toLowerCase()
      ) {
        throw error
      }
      try {
        if (await recordWorkflowRunNotFound(key, deploymentCreatedAt, failedAt)) {
          logger.info('Stopped automatic lookup of unavailable workflow run', {
            github_repo_id: githubRepoId,
            github_workflow_run_id: runId,
            github_installation_id: installationId,
          })
        }
      } catch {
        logger.warn('Could not record workflow run lookup failure', {
          github_repo_id: githubRepoId,
          workflow_run_id: runId,
        })
      }
    }
    throw error
  }
}

async function resolveWorkflowRun(
  owner: string,
  repo: string,
  triggerUrl: string | null | undefined,
  context?: WorkflowRunLookupContext,
): Promise<WorkflowRunData | null> {
  try {
    const run = await resolveWorkflowRunUrl(owner, repo, triggerUrl, context?.repositoryId)
    if (!run) return null
    const response = await fetchWorkflowRun(owner, repo, run.runId, context)
    if (!response) return null
    if (context?.githubRepoId && String(response.data.repository?.id) !== String(context.githubRepoId)) {
      logger.warn('Workflow run belongs to a different repository', {
        github_repo_id: context.githubRepoId,
        github_workflow_run_id: run.runId,
      })
      return null
    }
    await archiveWorkflowRunRawSnapshot(
      response.data.repository?.owner?.login ?? owner,
      response.data.repository?.name ?? repo,
      run.runId,
      response.data,
      response.headers,
      context?.githubRepoId,
    )
    return response.data
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if ((error as { status?: unknown } | null)?.status === 404) return null
    const stack = error instanceof Error ? error.stack : undefined
    logger.warn(`⚠️ Failed to get workflow run for ${owner}/${repo}:`, { error: message, stack_trace: stack })
    return null
  }
}

export type WorkflowRunSnapshotFetchResult =
  | { status: 'not_applicable' | 'not_found' }
  | { status: 'already_present' | 'fetched'; workflowRunResolution: WorkflowRunResolution }
  | { status: 'rate_limited'; remaining: number }
  | { status: 'failed'; error: string }

export interface WorkflowRunResolution {
  workflowTriggerConfig: WorkflowTriggerConfig | null
  branchName: string | null
}

export interface ParsedWorkflowRunUrl {
  owner: string
  repo: string
  runId: number
}

function readWorkflowRunUrl(triggerUrl: string | null | undefined): ParsedWorkflowRunUrl | null {
  const match = triggerUrl?.match(
    /^https:\/\/github[.]com\/([^/?#]+)\/([^/?#]+)\/actions\/runs\/([0-9]+)(?:[/?#].*)?$/i,
  )
  if (!match) return null

  const runId = Number(match[3])
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    return null
  }

  return { owner: match[1], repo: match[2], runId }
}

export function parseWorkflowRunUrl(
  triggerUrl: string | null | undefined,
  expectedOwner: string,
  expectedRepo: string,
): ParsedWorkflowRunUrl | null {
  const run = readWorkflowRunUrl(triggerUrl)
  if (
    !run ||
    run.owner.toLowerCase() !== expectedOwner.toLowerCase() ||
    run.repo.toLowerCase() !== expectedRepo.toLowerCase()
  ) {
    return null
  }
  return run
}

async function resolveWorkflowRunUrl(
  owner: string,
  repo: string,
  triggerUrl: string | null | undefined,
  repositoryId?: number | null,
): Promise<ParsedWorkflowRunUrl | null> {
  const directMatch = parseWorkflowRunUrl(triggerUrl, owner, repo)
  if (directMatch || !repositoryId) return directMatch
  const run = readWorkflowRunUrl(triggerUrl)
  return run && (await isCurrentOrHistoricalNameForRepositoryId(repositoryId, run.owner, run.repo)) ? run : null
}

export async function fetchWorkflowRunSnapshotIfMissing(
  owner: string,
  repo: string,
  triggerUrl: string | null | undefined,
  githubRepoId: number | string,
  deploymentCreatedAt?: Date,
): Promise<WorkflowRunSnapshotFetchResult> {
  const workflowRun = parseWorkflowRunUrl(triggerUrl, owner, repo)
  if (!workflowRun) {
    return { status: 'not_applicable' }
  }

  const runId = workflowRun.runId
  let existingSnapshot: unknown | null
  try {
    existingSnapshot = await getWorkflowRunRawSnapshotData(githubRepoId, runId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(
      `Failed to check workflow-run snapshot ${runId} for ${owner}/${repo}`,
      error instanceof Error ? error : new Error(message),
    )
    return { status: 'failed', error: message }
  }
  if (existingSnapshot !== null) {
    return {
      status: 'already_present',
      workflowRunResolution: workflowRunResolutionFromRawData(existingSnapshot),
    }
  }

  const rateLimitRemaining = getGitHubRateLimitRemaining()
  if (rateLimitRemaining !== null && rateLimitRemaining < GITHUB_RATE_LIMIT_SAFETY_BUFFER) {
    return { status: 'rate_limited', remaining: rateLimitRemaining }
  }

  let response: Awaited<ReturnType<ReturnType<typeof getGitHubClient>['actions']['getWorkflowRun']>>
  try {
    const fetched = await fetchWorkflowRun(owner, repo, runId, {
      githubRepoId,
      deploymentCreatedAt,
      forceRefresh: true,
    })
    if (!fetched) return { status: 'not_found' }
    response = fetched
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const status = (error as { status?: unknown }).status
    const rateLimitError = getGitHubRateLimitError(error)
    if (rateLimitError) {
      logger.warn(`⚠️ GitHub rate limit reached while fetching workflow run ${runId} for ${owner}/${repo}`, {
        remaining: rateLimitError.remaining,
      })
      return { status: 'rate_limited', remaining: rateLimitError.remaining }
    }
    if (status === 404) {
      return { status: 'not_found' }
    }
    logger.warn(`⚠️ Failed to fetch workflow run ${runId} for ${owner}/${repo}:`, { error: message })
    return { status: 'failed', error: message }
  }

  try {
    if (String(response.data.repository?.id) !== String(githubRepoId)) {
      const error = `Workflow run ${runId} belongs to GitHub repository ${response.data.repository?.id ?? 'unknown'}, not ${githubRepoId}`
      logger.warn(`⚠️ Refusing to archive workflow run ${runId} for ${owner}/${repo}:`, { error })
      return { status: 'failed', error }
    }

    const apiVersion = captureApiVersionMetadata(response.headers, null)
    await saveWorkflowRunRawSnapshot(owner, repo, githubRepoId, runId, response.data, apiVersion)
    return {
      status: 'fetched',
      workflowRunResolution: workflowRunResolutionFromRawData(response.data),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(
      `Failed to archive workflow run ${runId} for ${owner}/${repo}`,
      error instanceof Error ? error : new Error(message),
    )
    return { status: 'failed', error: message }
  }
}

export async function fetchWorkflowRunHeadSha(
  owner: string,
  repo: string,
  runId: number,
  runAttempt: number,
  expectedRepositoryId: string,
): Promise<string | null> {
  const snapshot = await getWorkflowRunRawSnapshotData(expectedRepositoryId, runId, runAttempt)
  if (isMatchingWorkflowRunHeadSha(snapshot, expectedRepositoryId, runAttempt)) {
    return snapshot.head_sha.toLowerCase()
  }

  if (await hasRecentWorkflowRunAttemptShaFailure(expectedRepositoryId, runId, runAttempt)) {
    return null
  }

  const rateLimitRemaining = getGitHubRateLimitRemaining()
  if (rateLimitRemaining !== null && rateLimitRemaining < GITHUB_RATE_LIMIT_SAFETY_BUFFER) {
    logger.warn(`⚠️ GitHub rate limit near exhaustion; skipping SHA lookup for workflow run ${runId}`, {
      remaining: rateLimitRemaining,
    })
    return null
  }

  let response: Awaited<ReturnType<ReturnType<typeof getGitHubClient>['actions']['getWorkflowRunAttempt']>>
  try {
    response = await getGitHubClient().actions.getWorkflowRunAttempt({
      owner,
      repo,
      run_id: runId,
      attempt_number: runAttempt,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const status = (error as { status?: unknown }).status
    const rateLimitError = getGitHubRateLimitError(error)
    if (rateLimitError) {
      logger.warn(`⚠️ GitHub rate limit reached while fetching workflow run ${runId} for ${owner}/${repo}`, {
        remaining: rateLimitError.remaining,
      })
      return null
    }
    if (status === 404) {
      await recordWorkflowRunAttemptShaFailure(expectedRepositoryId, runId, runAttempt)
    }
    logger.warn(`⚠️ Could not resolve deployed commit from workflow run ${runId} for ${owner}/${repo}`, {
      error: message,
    })
    return null
  }

  if (String(response.data.repository?.id) !== expectedRepositoryId) {
    await recordWorkflowRunAttemptShaFailure(expectedRepositoryId, runId, runAttempt)
    logger.warn(`⚠️ Workflow run ${runId} belongs to a different GitHub repository than Nais claims`)
    return null
  }
  if (!isMatchingWorkflowRunHeadSha(response.data, expectedRepositoryId, runAttempt)) {
    await recordWorkflowRunAttemptShaFailure(expectedRepositoryId, runId, runAttempt)
    logger.warn(`⚠️ Workflow run ${runId} has an invalid head SHA`)
    return null
  }

  await saveWorkflowRunRawSnapshot(
    owner,
    repo,
    expectedRepositoryId,
    runId,
    response.data,
    captureApiVersionMetadata(response.headers, null),
  )
  return response.data.head_sha.toLowerCase()
}

function isMatchingWorkflowRunHeadSha(
  data: unknown,
  expectedRepositoryId: string,
  expectedRunAttempt: number,
): data is { head_sha: string; run_attempt: number } {
  if (!data || typeof data !== 'object') return false
  const run = data as Record<string, unknown>
  const repository = run.repository
  if (!repository || typeof repository !== 'object') return false
  const repositoryData = repository as Record<string, unknown>
  return (
    String(repositoryData.id) === expectedRepositoryId &&
    run.run_attempt === expectedRunAttempt &&
    typeof run.head_sha === 'string' &&
    /^[a-f0-9]{40}$/i.test(run.head_sha)
  )
}

async function archiveWorkflowRunRawSnapshot(
  owner: string,
  repo: string,
  runId: number,
  data: WorkflowRunData,
  headers: Record<string, unknown>,
  expectedGithubRepoId?: number | string | null,
): Promise<void> {
  try {
    const githubRepoId = expectedGithubRepoId ?? (await getRepositoryId(owner, repo))
    if (githubRepoId === null) return
    const apiVersion = captureApiVersionMetadata(headers, null)
    await saveWorkflowRunRawSnapshot(owner, repo, githubRepoId, runId, data, apiVersion)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(`⚠️ Failed to archive workflow run ${runId} for ${owner}/${repo}:`, { error: message })
  }
}

export async function getWorkflowRunResolution(
  owner: string,
  repo: string,
  triggerUrl: string | null | undefined,
  context?: WorkflowRunLookupContext,
): Promise<WorkflowRunResolution> {
  return workflowRunResolutionFromRawData(await resolveWorkflowRun(owner, repo, triggerUrl, context))
}

export const WORKFLOW_TRIGGER_CONFIG_SCHEMA_VERSION = 3

export type WorkflowTriggerConfig = {
  workflowPath: string
  triggerEvent: string
  checkSuiteId: number | null
  schemaVersion: number
}

function workflowRunResolutionFromRawData(data: unknown): WorkflowRunResolution {
  if (!data || typeof data !== 'object') return { workflowTriggerConfig: null, branchName: null }
  const run = data as Record<string, unknown>
  const workflowTriggerConfig =
    typeof run.path === 'string' &&
    typeof run.event === 'string' &&
    (run.check_suite_id === undefined || run.check_suite_id === null || typeof run.check_suite_id === 'number')
      ? {
          workflowPath: run.path,
          triggerEvent: run.event,
          checkSuiteId: typeof run.check_suite_id === 'number' ? run.check_suite_id : null,
          schemaVersion: WORKFLOW_TRIGGER_CONFIG_SCHEMA_VERSION,
        }
      : null
  return {
    workflowTriggerConfig,
    branchName: typeof run.head_branch === 'string' ? run.head_branch : null,
  }
}

export async function getWorkflowTriggerConfig(
  owner: string,
  repo: string,
  triggerUrl: string | null | undefined,
  context?: WorkflowRunLookupContext,
): Promise<WorkflowTriggerConfig | null> {
  return (await getWorkflowRunResolution(owner, repo, triggerUrl, context)).workflowTriggerConfig
}

export async function getRepositoryDefaultBranch(owner: string, repo: string): Promise<string | null> {
  try {
    const client = getGitHubClient()
    const response = await client.repos.get({ owner, repo })
    return response.data.default_branch || null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? error.stack : undefined
    logger.warn(`⚠️ Failed to fetch default_branch for ${owner}/${repo}:`, { error: message, stack_trace: stack })
    return null
  }
}

const REPOSITORY_ID_CACHE_TTL_MS = 5 * 60 * 1000

export interface GitHubRepositoryIdentity {
  id: number
  owner: string
  name: string
  defaultBranch?: string | null
}

export async function getRepositoryIdentityById(repositoryId: number): Promise<GitHubRepositoryIdentity | null> {
  try {
    const response = await getGitHubClient().request('GET /repositories/{repository_id}', {
      repository_id: repositoryId,
    })
    return {
      id: response.data.id,
      owner: response.data.owner.login,
      name: response.data.name,
      defaultBranch: response.data.default_branch || null,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? error.stack : undefined
    logger.warn(`⚠️ Failed to fetch repository identity for GitHub repository ${repositoryId}:`, {
      error: message,
      stack_trace: stack,
    })
    return null
  }
}

const repositoryIdCache = new Map<string, { promise: Promise<number | null>; expiresAt: number }>()

export async function getRepositoryId(owner: string, repo: string): Promise<number | null> {
  const cacheKey = `${owner}/${repo}`
  const cached = repositoryIdCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.promise

  const promise = (async () => {
    try {
      const response = await getGitHubClient().repos.get({ owner, repo })
      return response.data.id
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const stack = error instanceof Error ? error.stack : undefined
      logger.warn(`⚠️ Failed to fetch repository id for ${owner}/${repo}:`, { error: message, stack_trace: stack })
      repositoryIdCache.delete(cacheKey)
      return null
    }
  })()

  repositoryIdCache.set(cacheKey, { promise, expiresAt: Date.now() + REPOSITORY_ID_CACHE_TTL_MS })
  return promise
}
