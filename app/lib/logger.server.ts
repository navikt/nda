import { AsyncLocalStorage } from 'node:async_hooks'
import winston from 'winston'
import type { SyncJobType } from '~/db/sync-job-types'
import { logSyncJobMessage } from '~/db/sync-jobs.server'
import { getTraceId } from '~/lib/tracing.server'

interface JobContext {
  jobId: number
  jobType: SyncJobType
  appId?: number
  repositoryId?: number
  debug: boolean
}

export interface DeploymentLogContext {
  deployment_id: number
  deployment_url: string
  app_id: number
  app_name: string
  team_slug: string
  environment_name: string
  repository_id: number | null
  github_repo?: string | null
  repository_code_delivery_id: number | null
  commit_sha: string | null
  pr_number: number | null
  four_eyes_status: string
  deployment_source?: string
  deployment_source_id?: string | null
  slack_channel_id?: string | null
  operation?: 'verify_deployment' | 'verify_sibling'
  sibling_verification_role?: 'waiter' | 'blocking_candidate'
}

type OperationStepLogContext =
  | {
      operation_step: 'lookup_workflow_run' | 'persist_workflow_availability'
      workflow_marker_ineligible_reason?:
        | 'deployment_under_90_days'
        | 'trigger_url_changed'
        | 'trigger_url_not_in_repository'
    }
  | {
      operation_step: 'fetch_new_nais_deployments'
      app_name: string
      team_slug: string
      environment_name: string
      stop_at_nais_deployment_id: string
    }

const jobContextStorage = new AsyncLocalStorage<JobContext>()
const deploymentLogContextStorage = new AsyncLocalStorage<DeploymentLogContext>()
const operationStepLogContextStorage = new AsyncLocalStorage<OperationStepLogContext>()

export function runWithDeploymentLogContext<T>(context: DeploymentLogContext, fn: () => Promise<T>): Promise<T> {
  return deploymentLogContextStorage.run(context, fn)
}

export function runWithOperationStepLogContext<T>(context: OperationStepLogContext, fn: () => Promise<T>): Promise<T> {
  return operationStepLogContextStorage.run(context, fn)
}

export function runWithJobContext<T>(
  jobId: number,
  jobType: SyncJobType,
  target: number | { repositoryId: number },
  debug: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const context: JobContext =
    typeof target === 'number'
      ? { jobId, jobType, appId: target, debug }
      : { jobId, jobType, repositoryId: target.repositoryId, debug }
  return jobContextStorage.run(context, fn)
}

function getJobContext(): JobContext | undefined {
  return jobContextStorage.getStore()
}

export function getCurrentJobId(): number | undefined {
  return getJobContext()?.jobId
}

function getJobMeta(): Record<string, unknown> {
  const ctx = getJobContext()
  if (!ctx) return {}
  return {
    job_id: ctx.jobId,
    job_type: ctx.jobType,
    ...(ctx.appId != null ? { app_id: ctx.appId } : {}),
    ...(ctx.repositoryId != null ? { repository_id: ctx.repositoryId } : {}),
  }
}

const isProd = process.env.NODE_ENV === 'production'

const applicationVersion = typeof __BUILD_VERSION__ !== 'undefined' ? __BUILD_VERSION__ : 'unknown'

const winstonLogger = winston.createLogger({
  level: 'debug',
  defaultMeta: { applicationVersion },
  format: isProd
    ? winston.format.combine(winston.format.timestamp(), winston.format.json())
    : winston.format.combine(winston.format.colorize(), winston.format.simple()),
  transports: [new winston.transports.Console()],
})

function stripEmoji(message: string): string {
  return message.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]\s*/gu, '').trim()
}

function logToDb(level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: Record<string, unknown>) {
  const ctx = getJobContext()
  if (!ctx) return
  if (level === 'debug' && !ctx.debug) return

  logSyncJobMessage(ctx.jobId, level, stripEmoji(message), details).catch(() => {})
}

type OutgoingHttpArea = 'github' | 'slack' | 'microsoft_graph' | 'nais_auth' | 'nais_graphql' | 'nom'

export function logOutgoingHttp(
  details: {
    area: OutgoingHttpArea
    method: string
    host: string
    path: string
    status_code?: number
    duration_ms?: number
    error?: string
    [key: string]: unknown
  },
  level: 'info' | 'error' = 'info',
): void {
  logger[level]('Outgoing HTTP request', { ...details, log_type: 'outgoing_http' })
}

function parseUrl(url: string | URL): { hostname: string; pathname: string } {
  try {
    const parsed = new URL(url)
    return { hostname: parsed.hostname, pathname: parsed.pathname }
  } catch {
    const str = url.toString()
    const pathOnly = str.split('?')[0]
    return { hostname: '(relative)', pathname: pathOnly }
  }
}

export async function fetchWithLogging(
  area: OutgoingHttpArea,
  url: RequestInfo | URL,
  options?: RequestInit,
): Promise<Response> {
  const resolvedUrl = url instanceof Request ? url.url : url
  const { hostname, pathname } = parseUrl(resolvedUrl)
  const method = (options?.method ?? (url instanceof Request ? url.method : 'GET')).toUpperCase()
  const start = Date.now()
  try {
    const response = await fetch(url, options)
    logOutgoingHttp({
      area,
      method,
      host: hostname,
      path: pathname,
      status_code: response.status,
      duration_ms: Date.now() - start,
    })
    return response
  } catch (error) {
    logOutgoingHttp({
      area,
      method,
      host: hostname,
      path: pathname,
      duration_ms: Date.now() - start,
      error: error instanceof Error ? error.message : 'Network error',
    })
    throw error
  }
}

function writeLog(level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: Record<string, unknown>) {
  const deployment = deploymentLogContextStorage.getStore()
  const step = operationStepLogContextStorage.getStore()
  winstonLogger[level](message, { trace_id: getTraceId(), ...details, ...getJobMeta(), ...deployment, ...step })
  logToDb(level, message, deployment || step ? { ...details, ...deployment, ...step } : details)
}

export const logger = {
  info: (message: string, details?: Record<string, unknown>) => writeLog('info', message, details),
  warn: (message: string, details?: Record<string, unknown>) => writeLog('warn', message, details),
  error(message: string, errorOrDetails?: unknown) {
    if (errorOrDetails instanceof Error) {
      writeLog('error', message, {
        error: errorOrDetails.message,
        stack_trace: errorOrDetails.stack,
      })
    } else if (errorOrDetails && typeof errorOrDetails === 'object') {
      writeLog('error', message, errorOrDetails as Record<string, unknown>)
    } else {
      writeLog('error', message)
    }
  },
  debug: (message: string, details?: Record<string, unknown>) => writeLog('debug', message, details),
}
