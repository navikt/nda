import { STATUS_CODES } from 'node:http'
import { pool } from '~/db/connection.server'
import { ndaDeploymentUrl } from '~/lib/audit-report-texts'
import { isGcsConfigured, logExists, uploadLog } from '~/lib/gcs.server'
import { getGitHubClient } from '~/lib/github'
import { getRepositoryIdentityById } from '~/lib/github/git.server'
import { type DeploymentLogContext, logger, runWithDeploymentLogContext } from '~/lib/logger.server'

type ChecksColumn = 'github_pr_data' | 'commit_checks_data'

interface CheckToCache {
  owner: string
  repo: string
  archive_owner: string
  archive_repo: string
  check_id: number
  column: ChecksColumn
  logContext: DeploymentLogContext & {
    archive_github_repo: string
    github_check_run_id: number
    github_check_name: string
    github_check_provider: string | null
    github_check_completed_at: string | null
    github_check_snapshot_column: ChecksColumn
  }
}

interface CheckSnapshot {
  id?: number
  name: string
  status: string
  conclusion?: string | null
  log_cached?: boolean
  app?: { slug?: string | null; name?: string | null } | null
  completed_at?: string | null
}

interface CacheCheckLogsResult {
  cached: number
  diagnostics: {
    gcsConfigured: boolean
    deploymentsLast7Days: number
    deploymentsWithPrData: number
    deploymentsWithChecks: number
    deploymentsWithRepo: number
    checksTotal: number
    skippedNoRepo: number
    skippedNoId: number
    skippedAlreadyCached: number
    skippedNotCompleted: number
    skippedByConclusion: number
  }
}

const EMPTY_DIAGNOSTICS: CacheCheckLogsResult['diagnostics'] = {
  gcsConfigured: true,
  deploymentsLast7Days: 0,
  deploymentsWithPrData: 0,
  deploymentsWithChecks: 0,
  deploymentsWithRepo: 0,
  checksTotal: 0,
  skippedNoRepo: 0,
  skippedNoId: 0,
  skippedAlreadyCached: 0,
  skippedNotCompleted: 0,
  skippedByConclusion: 0,
}

const CACHE_ERROR_DESCRIPTIONS = new Map([
  ['EACCES', 'Permission denied'],
  ['ECONNREFUSED', 'Connection refused'],
  ['ECONNRESET', 'Connection reset'],
  ['ENOTFOUND', 'Host name could not be resolved'],
  ['EPIPE', 'Connection closed while writing'],
  ['ETIMEDOUT', 'Connection timed out'],
  ['ERR_STREAM_PREMATURE_CLOSE', 'Stream closed before the transfer completed'],
])

function getCacheErrorDetails(error: unknown, status: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  const statusCode = typeof status === 'number' ? status : undefined
  const httpCode = statusCode ?? (typeof code === 'number' ? code : undefined)
  const httpDescription =
    httpCode !== undefined && httpCode >= 400 && httpCode < 600 ? STATUS_CODES[httpCode] : undefined
  const codeDescription = typeof code === 'string' ? CACHE_ERROR_DESCRIPTIONS.get(code) : undefined
  return {
    status_code: statusCode,
    error_code: codeDescription ? code : httpDescription ? httpCode : undefined,
    error: codeDescription ?? httpDescription ?? 'No recognized error code for check log caching',
  }
}

async function getUncachedChecks(monitoredAppId: number): Promise<{
  checks: CheckToCache[]
  diagnostics: CacheCheckLogsResult['diagnostics']
}> {
  const diagnostics: CacheCheckLogsResult['diagnostics'] = { ...EMPTY_DIAGNOSTICS }

  const statsResult = await pool.query<{
    total_deployments: string
    with_pr_data: string
    with_checks: string
    with_repo: string
  }>(
    `
    SELECT 
      COUNT(*) as total_deployments,
      COUNT(CASE WHEN d.github_pr_data IS NOT NULL THEN 1 END) as with_pr_data,
      COUNT(CASE WHEN d.github_pr_data->'checks' IS NOT NULL OR d.commit_checks_data->'checks' IS NOT NULL THEN 1 END) as with_checks,
      COUNT(CASE WHEN ar.github_repo_name IS NOT NULL OR r.github_repo_id IS NOT NULL THEN 1 END) as with_repo
    FROM deployments d
    JOIN monitored_applications ma ON d.monitored_app_id = ma.id
    LEFT JOIN repositories r ON r.id = d.repository_id AND d.deployment_source = 'nais_apply'
    LEFT JOIN application_repositories ar ON ar.monitored_app_id = ma.id AND d.deployment_source != 'nais_apply'
    WHERE d.monitored_app_id = $1
      AND d.created_at >= NOW() - INTERVAL '7 days'
      AND ma.is_active = true
    `,
    [monitoredAppId],
  )

  if (statsResult.rows.length > 0) {
    const s = statsResult.rows[0]
    diagnostics.deploymentsLast7Days = parseInt(s.total_deployments, 10)
    diagnostics.deploymentsWithPrData = parseInt(s.with_pr_data, 10)
    diagnostics.deploymentsWithChecks = parseInt(s.with_checks, 10)
    diagnostics.deploymentsWithRepo = parseInt(s.with_repo, 10)
  }

  const result = await pool.query<{
    id: number
    github_pr_data: { checks: CheckSnapshot[] } | null
    commit_checks_data: { checks: CheckSnapshot[] } | null
    repository_full_name: string | null
    deployment_source: 'nais_deployment' | 'nais_apply'
    deployment_source_id: string | null
    github_repo_id: string | null
    repository_id: number | null
    repository_code_delivery_id: number | null
    commit_sha: string | null
    github_pr_number: number | null
    four_eyes_status: string
    team_slug: string
    environment_name: string
    app_name: string
  }>(
    `
    SELECT d.id, d.github_pr_data, d.commit_checks_data, d.deployment_source, r.github_repo_id,
           COALESCE(d.deployment_source_id, d.nais_deployment_id) AS deployment_source_id,
           d.repository_id, d.repository_code_delivery_id, d.commit_sha, d.github_pr_number, d.four_eyes_status,
           ma.team_slug, ma.environment_name, ma.app_name,
           CASE WHEN d.deployment_source = 'nais_apply'
             THEN d.detected_github_owner || '/' || d.detected_github_repo_name
             ELSE ar.github_owner || '/' || ar.github_repo_name
           END as repository_full_name
    FROM deployments d
    JOIN monitored_applications ma ON d.monitored_app_id = ma.id
    LEFT JOIN repositories r ON r.id = d.repository_id AND d.deployment_source = 'nais_apply'
    LEFT JOIN application_repositories ar ON ar.monitored_app_id = ma.id AND d.deployment_source != 'nais_apply'
    WHERE d.monitored_app_id = $1
      AND d.created_at >= NOW() - INTERVAL '7 days'
      AND (d.github_pr_data->'checks' IS NOT NULL OR d.commit_checks_data->'checks' IS NOT NULL)
      AND ma.is_active = true
    ORDER BY d.created_at DESC
    LIMIT 100
  `,
    [monitoredAppId],
  )

  const checks: CheckToCache[] = []
  const identities = new Map<string, Promise<Awaited<ReturnType<typeof getRepositoryIdentityById>>>>()

  for (const row of result.rows) {
    const [archiveOwner, archiveRepo] = row.repository_full_name?.split('/') ?? []
    if (!archiveOwner || !archiveRepo) {
      logger.warn('Cannot resolve archive key for check logs; leaving logs uncached', { deploymentId: row.id })
      diagnostics.skippedNoRepo++
      continue
    }
    let repositoryFullName = row.repository_full_name
    if (row.deployment_source === 'nais_apply') {
      repositoryFullName = null
      const repositoryId = Number(row.github_repo_id)
      if (row.github_repo_id && Number.isSafeInteger(repositoryId) && repositoryId > 0) {
        let resolution = identities.get(row.github_repo_id)
        if (!resolution) {
          resolution = getRepositoryIdentityById(repositoryId)
          identities.set(row.github_repo_id, resolution)
        }
        const identity = await resolution
        if (identity && String(identity.id) === row.github_repo_id) {
          repositoryFullName = `${identity.owner}/${identity.name}`
        }
      }
      if (!repositoryFullName) {
        logger.warn('Cannot resolve repository identity for Nais Apply check logs; leaving logs uncached', {
          deploymentId: row.id,
          githubRepoId: row.github_repo_id,
        })
      }
    }
    if (!repositoryFullName) {
      diagnostics.skippedNoRepo++
      continue
    }
    const [owner, repo] = repositoryFullName.split('/')
    if (!owner || !repo) continue

    const deploymentContext: DeploymentLogContext = {
      deployment_id: row.id,
      deployment_url: ndaDeploymentUrl(
        encodeURIComponent(row.team_slug),
        encodeURIComponent(row.environment_name),
        encodeURIComponent(row.app_name),
        row.id,
      ),
      deployment_source: row.deployment_source,
      deployment_source_id: row.deployment_source_id,
      app_id: monitoredAppId,
      app_name: row.app_name,
      team_slug: row.team_slug,
      environment_name: row.environment_name,
      repository_id: row.repository_id,
      github_repo: repositoryFullName,
      repository_code_delivery_id: row.repository_code_delivery_id,
      commit_sha: row.commit_sha,
      pr_number: row.github_pr_number,
      four_eyes_status: row.four_eyes_status,
    }

    const sources: Array<{ column: ChecksColumn; checkList: typeof row.github_pr_data }> = [
      { column: 'github_pr_data', checkList: row.github_pr_data },
      { column: 'commit_checks_data', checkList: row.commit_checks_data },
    ]

    for (const { column, checkList } of sources) {
      if (!checkList?.checks) continue

      for (const check of checkList.checks) {
        diagnostics.checksTotal++
        if (check.conclusion === 'skipped') {
          diagnostics.skippedByConclusion++
          continue
        }
        if (!check.id) {
          diagnostics.skippedNoId++
          continue
        }
        if (check.log_cached) {
          diagnostics.skippedAlreadyCached++
          continue
        }
        if (check.status !== 'completed') {
          diagnostics.skippedNotCompleted++
          continue
        }

        checks.push({
          owner,
          repo,
          archive_owner: archiveOwner,
          archive_repo: archiveRepo,
          check_id: check.id,
          column,
          logContext: {
            ...deploymentContext,
            archive_github_repo: `${archiveOwner}/${archiveRepo}`,
            github_check_run_id: check.id,
            github_check_name: check.name,
            github_check_provider: check.app?.slug ?? check.app?.name ?? null,
            github_check_completed_at: check.completed_at ?? null,
            github_check_snapshot_column: column,
          },
        })
      }
    }
  }

  return { checks, diagnostics }
}

export async function cacheCheckLogs(monitoredAppId: number): Promise<CacheCheckLogsResult> {
  if (!isGcsConfigured()) {
    return { cached: 0, diagnostics: { ...EMPTY_DIAGNOSTICS, gcsConfigured: false } }
  }

  const { checks, diagnostics } = await getUncachedChecks(monitoredAppId)
  if (checks.length === 0) return { cached: 0, diagnostics }

  logger.info(`Found ${checks.length} check logs to cache`)

  let cached = 0
  const client = getGitHubClient()

  for (const check of checks) {
    const saved = await runWithDeploymentLogContext(check.logContext, async () => {
      const { deployment_id: deploymentId } = check.logContext
      try {
        if (!(await logExists(check.archive_owner, check.archive_repo, check.check_id))) {
          const response = await client.actions.downloadJobLogsForWorkflowRun({
            owner: check.owner,
            repo: check.repo,
            job_id: check.check_id,
          })

          await uploadLog(check.archive_owner, check.archive_repo, check.check_id, response.data as string)
        }

        await markLogCached(deploymentId, check.check_id, check.column)
        return true
      } catch (error) {
        const status = error instanceof Error && 'status' in error ? error.status : undefined
        if (status === 404) {
          await markLogCached(deploymentId, check.check_id, check.column)
          logger.info('Check log not found; marked as handled without archiving', {
            status_code: status,
          })
        } else {
          logger.warn('Could not cache check log', getCacheErrorDetails(error, status))
        }
        return false
      }
    })
    if (saved) cached++
  }

  return { cached, diagnostics }
}

async function markLogCached(deploymentId: number, checkId: number, column: ChecksColumn): Promise<void> {
  await pool.query(
    `UPDATE deployments
     SET ${column} = jsonb_set(
       ${column},
       (
         SELECT ARRAY['checks', (idx - 1)::text, 'log_cached']
         FROM jsonb_array_elements(${column}->'checks') WITH ORDINALITY AS c(elem, idx)
         WHERE (elem->>'id')::bigint = $2::bigint
         LIMIT 1
       ),
       'true'::jsonb
     )
     WHERE id = $1
       AND ${column}->'checks' IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM jsonb_array_elements(${column}->'checks') WITH ORDINALITY AS c(elem, idx)
         WHERE (elem->>'id')::bigint = $2::bigint
       )`,
    [deploymentId, checkId],
  )
}
