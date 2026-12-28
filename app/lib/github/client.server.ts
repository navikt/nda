import { AsyncLocalStorage } from 'node:async_hooks'
import { createAppAuth } from '@octokit/auth-app'
import { Octokit } from '@octokit/rest'
import { metrics } from '@opentelemetry/api'
import { logger, logOutgoingHttp } from '~/lib/logger.server'
import { withGitHubSpan } from '~/lib/tracing.server'

type GitHubRateLimitStatus = {
  remaining: number
  limit: number | null
  resetAt: Date | null
}

let octokit: Octokit | null = null
let requestCount = 0
let httpAttemptCount = 0
let lastKnownRateLimitRemaining: number | null = null
let lastKnownRateLimitStatus: GitHubRateLimitStatus | null = null
let lastGitHubRateLimitBlockedUntil: number | null = null
const requestLogContext = new AsyncLocalStorage<Parameters<typeof logOutgoingHttp>[0]>()

export const GITHUB_RATE_LIMIT_SAFETY_BUFFER = 200

function updateGitHubRateLimitStatus(headers: Record<string, unknown>): void {
  if (headers['x-ratelimit-resource'] === 'graphql') return

  const remainingHeader = headers['x-ratelimit-remaining']
  const limitHeader = headers['x-ratelimit-limit']
  const resetHeader = headers['x-ratelimit-reset']

  const remaining = remainingHeader !== undefined ? Number.parseInt(String(remainingHeader), 10) : NaN
  if (!Number.isFinite(remaining)) return

  const limit = limitHeader !== undefined ? Number.parseInt(String(limitHeader), 10) : NaN
  const resetEpochSeconds = resetHeader !== undefined ? Number.parseInt(String(resetHeader), 10) : NaN

  lastKnownRateLimitRemaining = remaining
  lastKnownRateLimitStatus = {
    remaining,
    limit: Number.isFinite(limit) ? limit : null,
    resetAt: Number.isFinite(resetEpochSeconds) ? new Date(resetEpochSeconds * 1000) : null,
  }

  if (remaining < 100) {
    logger.warn('GitHub rate limit low', {
      rate_limit_remaining: remaining,
      rate_limit_total: Number.parseInt(String(limitHeader ?? '0'), 10),
    })
  }
}

export function getGitHubRateLimitError(error: unknown): { remaining: number } | null {
  if (!error || typeof error !== 'object') return null
  const errorRecord = error as Record<string, unknown>
  const response =
    errorRecord.response && typeof errorRecord.response === 'object'
      ? (errorRecord.response as Record<string, unknown>)
      : null
  const headers =
    response?.headers && typeof response.headers === 'object' ? (response.headers as Record<string, unknown>) : null
  if (headers) updateGitHubRateLimitStatus(headers)

  const status = typeof response?.status === 'number' ? response.status : errorRecord.status
  if (typeof status !== 'number' || (status !== 403 && status !== 429)) return null

  const remainingHeader = headers?.['x-ratelimit-remaining']
  const remaining = remainingHeader === undefined ? NaN : Number.parseInt(String(remainingHeader), 10)
  const retryAfter = headers?.['retry-after']
  const responseData =
    response?.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : null
  const message = [errorRecord.message, responseData?.message]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
  const secondaryRateLimit = /secondary rate limit/i.test(message)
  const rateLimited =
    status === 429 ||
    remaining === 0 ||
    retryAfter !== undefined ||
    secondaryRateLimit ||
    /api rate limit exceeded/i.test(message)

  if (!rateLimited) return null
  if (
    headers?.['x-ratelimit-resource'] === 'graphql' &&
    remaining === 0 &&
    !secondaryRateLimit &&
    retryAfter === undefined
  ) {
    return { remaining }
  }
  const retryAfterSeconds = typeof retryAfter === 'string' ? Number.parseInt(retryAfter, 10) : NaN
  const retryAfterDate = typeof retryAfter === 'string' ? Date.parse(retryAfter) : NaN
  lastGitHubRateLimitBlockedUntil = Number.isFinite(retryAfterSeconds)
    ? Date.now() + retryAfterSeconds * 1000
    : Number.isFinite(retryAfterDate)
      ? retryAfterDate
      : remaining === 0 && lastKnownRateLimitStatus?.resetAt
        ? lastKnownRateLimitStatus.resetAt.getTime()
        : Date.now() + 60_000
  return { remaining: Number.isFinite(remaining) ? remaining : 0 }
}

export function getGitHubRateLimitRemaining(): number | null {
  if (lastGitHubRateLimitBlockedUntil !== null) {
    if (lastGitHubRateLimitBlockedUntil > Date.now()) return 0
    lastGitHubRateLimitBlockedUntil = null
  }
  if (lastKnownRateLimitStatus?.resetAt && lastKnownRateLimitStatus.resetAt.getTime() <= Date.now()) {
    return null
  }
  return lastKnownRateLimitRemaining
}

export function getGitHubRequestCount(): number {
  return httpAttemptCount
}

export function getGitHubRetryAt(): Date | null {
  const quotaReset =
    lastKnownRateLimitStatus && lastKnownRateLimitStatus.remaining < GITHUB_RATE_LIMIT_SAFETY_BUFFER
      ? (lastKnownRateLimitStatus.resetAt?.getTime() ?? 0)
      : 0
  const retryAt = Math.max(lastGitHubRateLimitBlockedUntil ?? 0, quotaReset)
  return retryAt > Date.now() ? new Date(retryAt) : null
}

const meter = metrics.getMeter('deployment-audit')

meter
  .createObservableGauge('github.rate_limit.remaining', { description: 'GitHub API rate limit remaining' })
  .addCallback((result) => {
    if (lastKnownRateLimitStatus) {
      result.observe(lastKnownRateLimitStatus.remaining)
    }
  })

meter
  .createObservableGauge('github.rate_limit.limit', { description: 'GitHub API rate limit ceiling' })
  .addCallback((result) => {
    if (lastKnownRateLimitStatus?.limit !== null && lastKnownRateLimitStatus?.limit !== undefined) {
      result.observe(lastKnownRateLimitStatus.limit)
    }
  })

meter
  .createObservableGauge('github.rate_limit.reset_seconds', {
    description: 'Seconds until the GitHub API rate limit resets',
  })
  .addCallback((result) => {
    if (lastKnownRateLimitStatus?.resetAt) {
      const secondsUntilReset = Math.max(
        0,
        Math.round((lastKnownRateLimitStatus.resetAt.getTime() - Date.now()) / 1000),
      )
      result.observe(secondsUntilReset)
    }
  })

function getGitHubRequestLogContext(path: string) {
  const repoMatch = /^\/repos\/([\w.-]+)\/([\w.-]+)(?=\/|$)/.exec(path)
  if (!repoMatch) return {}

  const githubRepo = `${repoMatch[1]}/${repoMatch[2]}`
  const repoPath = path.slice(repoMatch[0].length)
  const runId = Number(/^\/actions\/runs\/(\d+)(?=\/|$)/.exec(repoPath)?.[1])
  const jobId = Number(/^\/actions\/jobs\/(\d+)(?=\/|$)/.exec(repoPath)?.[1])
  return {
    github_repo: githubRepo,
    ...(Number.isSafeInteger(jobId) && jobId > 0 && { github_actions_job_id: jobId }),
    ...(Number.isSafeInteger(runId) &&
      runId > 0 && {
        github_workflow_run_id: runId,
        github_workflow_run_url: `https://github.com/${githubRepo}/actions/runs/${runId}`,
      }),
  }
}

async function fetchGitHubAttempt(input: RequestInfo | URL, options?: RequestInit): Promise<Response> {
  const attemptNumber = ++httpAttemptCount
  const url = new URL(input instanceof Request ? input.url : input)
  const inheritedContext = requestLogContext.getStore()
  const context =
    inheritedContext && !url.pathname.startsWith('/app/')
      ? inheritedContext
      : {
          area: 'github' as const,
          method: options?.method ?? (input instanceof Request ? input.method : 'GET'),
          host: url.hostname,
          path: url.pathname,
          ...getGitHubRequestLogContext(url.pathname),
        }
  const start = Date.now()
  let response: Response
  try {
    response = await globalThis.fetch(input, options)
  } catch (error) {
    logOutgoingHttp(
      { ...context, http_attempt_number: attemptNumber, duration_ms: Date.now() - start, error: 'Request failed' },
      'error',
    )
    throw error
  }
  const id = response.headers.get('x-github-request-id')
  const failed = response.status >= 400 || response.status === 304
  logOutgoingHttp(
    {
      ...context,
      http_attempt_number: attemptNumber,
      status_code: response.status,
      duration_ms: Date.now() - start,
      github_request_id: id && /^[\da-f:]+$/i.test(id) ? id : undefined,
      ...(failed && { error: 'Request failed' }),
    },
    failed ? 'error' : 'info',
  )
  return response
}

export function getGitHubClient(): Octokit {
  if (!octokit) {
    const appId = process.env.GITHUB_APP_ID
    const privateKey = process.env.GITHUB_APP_PRIVATE_KEY
    const installationId = process.env.GITHUB_APP_INSTALLATION_ID
    const pat = process.env.GITHUB_TOKEN
    const log = {
      debug: () => {},
      info: () => {},
      warn: (msg: string) => logger.warn(msg),
      error: () => {},
    }
    const request = { fetch: fetchGitHubAttempt }

    if (appId && privateKey && installationId) {
      logger.info('🔐 Using GitHub App authentication')

      let decodedPrivateKey = privateKey
      if (!privateKey.includes('-----BEGIN')) {
        decodedPrivateKey = Buffer.from(privateKey, 'base64').toString('utf-8')
      }

      octokit = new Octokit({
        authStrategy: createAppAuth,
        auth: {
          appId: parseInt(appId, 10),
          privateKey: decodedPrivateKey,
          installationId: parseInt(installationId, 10),
        },
        log,
        request,
      })
    } else if (pat) {
      logger.info('🔑 Using Personal Access Token authentication')

      octokit = new Octokit({
        auth: pat,
        log,
        request,
      })
    } else {
      throw new Error(
        'GitHub authentication not configured. Set either GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY + GITHUB_APP_INSTALLATION_ID, or GITHUB_TOKEN',
      )
    }

    octokit.hook.before('request', (_options) => {
      requestCount++
    })

    octokit.hook.after('request', (response, _options) => {
      updateGitHubRateLimitStatus(response.headers)
    })

    octokit.hook.wrap('request', async (request, options) => {
      const thisRequestNumber = requestCount
      const method = options.method || 'GET'
      let path = options.url?.replace('https://api.github.com', '') || ''
      if (options.owner) path = path.replace('{owner}', options.owner as string)
      if (options.repo) path = path.replace('{repo}', options.repo as string)
      if (options.pull_number) path = path.replace('{pull_number}', String(options.pull_number))
      if (options.commit_sha) path = path.replace('{commit_sha}', (options.commit_sha as string).substring(0, 7))
      if (options.ref) path = path.replace('{ref}', (options.ref as string).substring(0, 7))
      if (options.issue_number) path = path.replace('{issue_number}', String(options.issue_number))
      if (options.run_id) path = path.replace('{run_id}', String(options.run_id))
      if (options.base && options.head) {
        path = path.replace('{base}', (options.base as string).substring(0, 7))
        path = path.replace('{head}', (options.head as string).substring(0, 7))
      }
      const spanPath = path.split('?')[0]
      path = spanPath
      if (typeof options.job_id === 'number' && Number.isSafeInteger(options.job_id) && options.job_id > 0) {
        path = path.replace('{job_id}', String(options.job_id))
      }

      const logContext = {
        area: 'github' as const,
        method,
        host: 'api.github.com',
        path,
        request_number: thisRequestNumber,
        ...getGitHubRequestLogContext(path),
        ...(options.page !== undefined && { page: options.page }),
      }
      return withGitHubSpan(`${method} ${spanPath}`, () =>
        requestLogContext.run(logContext, async () => {
          try {
            return await request(options)
          } catch (error) {
            getGitHubRateLimitError(error)
            throw error
          }
        }),
      )
    })
  }

  return octokit
}
