import { createRepositoryAlert } from '~/db/alerts.server'
import {
  findRepositoryForApp,
  getRepositoriesByAppId,
  upsertApplicationRepository,
} from '~/db/application-repositories.server'
import {
  type CreateDeploymentParams,
  createDeployment,
  type Deployment,
  getBaselineBoundaryForRepo,
  getDeploymentByNaisId,
  getLatestDeploymentForApp,
} from '~/db/deployments.server'
import type { MonitoredApplication } from '~/db/monitored-applications.server'
import {
  getMonitoredApplicationById,
  getMonitoredApplicationByIdentity,
  markInitialNaisHistorySynced,
  updateMonitoredApplication,
} from '~/db/monitored-applications.server'
import {
  getNaisApplyActivitySyncState,
  markNaisApplyActivitySyncComplete,
  markNaisApplyActivitySyncFailure,
  saveNaisApplyActivityEvents,
} from '~/db/nais-apply-activity.server'
import { getCurrentJobId, logger } from '~/lib/logger.server'
import {
  fetchApplicationDeployments,
  fetchApplicationUpdatedActivityPage,
  fetchNewDeployments,
  NaisDeploymentEnumerationError,
  NaisResourceNotFoundError,
} from '~/lib/nais.server'
import { syncDefaultBranchForApp } from './default-branch-sync.server'
import { materializeNaisApplyDeployments } from './nais-apply-materialize.server'
import { parseRepository } from './repo-parser'

const NAIS_APPLY_ACTIVITY_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000

export async function syncNaisApplyActivityFromNais(monitoredAppId: number): Promise<number> {
  const monitoredApp = await getMonitoredApplicationById(monitoredAppId)
  if (!monitoredApp) {
    throw new Error(`Application not found in monitored applications: ${monitoredAppId}`)
  }
  try {
    return await syncNaisApplyActivityForApp(monitoredApp)
  } catch (error) {
    try {
      await markNaisApplyActivitySyncFailure(monitoredAppId, error instanceof Error ? error.message : String(error))
    } catch (statusError) {
      throw new AggregateError(
        [error, statusError],
        `Nais Apply sync failed and its error state could not be saved for application ${monitoredAppId}`,
      )
    }
    throw error
  }
}

async function syncNaisApplyActivityForApp(monitoredApp: MonitoredApplication): Promise<number> {
  const monitoredAppId = monitoredApp.id
  const previousState = await getNaisApplyActivitySyncState(monitoredAppId)
  const initialHistoryComplete = previousState?.initial_history_synced_at != null
  const completeBefore = monitoredApp.nais_history_complete_before
  const from =
    initialHistoryComplete && completeBefore
      ? new Date(completeBefore.getTime() - NAIS_APPLY_ACTIVITY_OVERLAP_MS).toISOString()
      : null
  const requestedCursors = new Set<string>()
  let after: string | null = null
  let latestActivityCreatedAt: Date | null = null
  let insertedCount = 0

  while (true) {
    const page = await fetchApplicationUpdatedActivityPage(
      monitoredApp.team_slug,
      monitoredApp.environment_name,
      monitoredApp.app_name,
      after,
      from,
    )

    for (const activity of page.nodes) {
      if (activity.teamSlug !== monitoredApp.team_slug || activity.resourceName !== monitoredApp.app_name) {
        throw new Error(`Unexpected Nais activity resource for monitored application ${monitoredAppId}`)
      }
      if (activity.environmentName !== null && activity.environmentName !== monitoredApp.environment_name) {
        throw new Error(`Unexpected Nais activity environment for monitored application ${monitoredAppId}`)
      }
      const createdAt = new Date(activity.createdAt)
      if (!Number.isFinite(createdAt.getTime())) {
        throw new Error(`Invalid Nais activity timestamp for monitored application ${monitoredAppId}`)
      }
      if (!latestActivityCreatedAt || createdAt > latestActivityCreatedAt) {
        latestActivityCreatedAt = createdAt
      }
    }

    insertedCount += await saveNaisApplyActivityEvents(monitoredAppId, page.nodes)

    if (!page.pageInfo.hasNextPage) {
      break
    }

    const endCursor = page.pageInfo.endCursor?.trim()
    if (!endCursor) {
      throw new Error(`Nais activity page is missing its cursor for monitored application ${monitoredAppId}`)
    }
    if (requestedCursors.has(endCursor)) {
      throw new Error(`Nais activity pagination repeated a cursor for monitored application ${monitoredAppId}`)
    }
    requestedCursors.add(endCursor)
    after = endCursor
  }

  const materializedCount = await materializeNaisApplyDeployments(monitoredAppId, {
    suppressNotifications: !initialHistoryComplete,
    fullHistory: !initialHistoryComplete,
  })
  await markNaisApplyActivitySyncComplete(monitoredAppId, latestActivityCreatedAt, !initialHistoryComplete)
  logger.info('✅ Nais Apply activity sync complete', {
    monitoredAppId,
    insertedCount,
    materializedCount,
    initialHistoryComplete: !initialHistoryComplete,
    from,
  })
  return insertedCount
}

async function markNaisResourceStatus<T>(
  monitoredAppId: number,
  currentNotFoundAt: Date | null,
  fetchFn: () => Promise<T>,
  notFoundFallback: T,
): Promise<T> {
  try {
    const result = await fetchFn()
    if (currentNotFoundAt) {
      await updateMonitoredApplication(monitoredAppId, { not_found_in_nais_at: null })
    }
    return result
  } catch (error) {
    if (
      error instanceof NaisResourceNotFoundError ||
      (error instanceof NaisDeploymentEnumerationError && error.validation.reason === 'application_unavailable')
    ) {
      await updateMonitoredApplication(monitoredAppId, { not_found_in_nais_at: new Date() })
      logger.warn(`⚠️  Application not found in Nais - treating as no-op sync: ${monitoredAppId}`)
      return notFoundFallback
    }
    throw error
  }
}

function isDeploymentBeforeBaseline(deployment: Deployment, baselineDate: Date | null): boolean {
  if (!baselineDate) {
    return false
  }
  return deployment.created_at < baselineDate
}

async function syncDeploymentsFromNais(
  teamSlug: string,
  environmentName: string,
  appName: string,
): Promise<{
  newCount: number
  skippedCount: number
  alertsCreated: number
  totalProcessed: number
  initialHistorySyncStatus: 'completed' | 'pending'
  initialHistorySyncReason?: 'application_not_found'
}> {
  logger.info('📥 Syncing deployments from Nais (no GitHub verification):', {
    team: teamSlug,
    environment: environmentName,
    app: appName,
  })

  const monitoredApp = await getMonitoredApplicationByIdentity(teamSlug, environmentName, appName)
  if (!monitoredApp) {
    throw new Error(`Application not found in monitored applications: ${teamSlug}/${environmentName}/${appName}`)
  }

  let fullHistoryFetched = false
  const naisDeployments = await markNaisResourceStatus(
    monitoredApp.id,
    monitoredApp.not_found_in_nais_at,
    async () => {
      const deployments = await fetchApplicationDeployments(teamSlug, environmentName, appName)
      fullHistoryFetched = true
      return deployments
    },
    [],
  )

  const activeRepo = (await getRepositoriesByAppId(monitoredApp.id)).find((r) => r.status === 'active')
  const baselineDate: Date | null = activeRepo?.github_repo_id
    ? ((await getBaselineBoundaryForRepo(activeRepo.github_repo_id))?.created_at ?? null)
    : null

  logger.info(`📦 Processing ${naisDeployments.length} deployments from Nais`)

  let newCount = 0
  let skippedCount = 0
  let alertsCreated = 0
  let totalProcessed = 0

  for (const naisDep of naisDeployments) {
    totalProcessed++

    let detectedOwner: string | null = null
    let detectedRepoName: string | null = null

    if (naisDep.repository) {
      const parsed = parseRepository(naisDep.repository)
      if (parsed) {
        detectedOwner = parsed.owner
        detectedRepoName = parsed.repo
      } else {
        logger.warn(`⚠️  Invalid repository format: ${naisDep.repository}`)
      }
    } else {
      logger.info(`ℹ️  Deployment without repository info (likely deployed outside GitHub Actions): ${naisDep.id}`)
    }

    let deployment = await getDeploymentByNaisId(naisDep.id, monitoredApp.id)

    if (deployment) {
      logger.info(`⏭️  Deployment already exists: ${naisDep.id}`)
      skippedCount++
    } else {
      logger.info(`➕ Creating new deployment: ${naisDep.id}`)

      const deploymentParams: CreateDeploymentParams = {
        monitoredApplicationId: monitoredApp.id,
        naisDeploymentId: naisDep.id,
        createdAt: new Date(naisDep.createdAt),
        teamSlug: teamSlug,
        environmentName: environmentName,
        appName: appName,
        commitSha: naisDep.commitSha,
        deployerUsername: naisDep.deployerUsername,
        triggerUrl: naisDep.triggerUrl,
        detectedGithubOwner: detectedOwner,
        detectedGithubRepoName: detectedRepoName,
        resources: naisDep.resources.nodes,
      }

      deployment = await createDeployment(deploymentParams)
      newCount++
    }

    const isLegacyDeployment = !naisDep.commitSha
    if (isLegacyDeployment) {
      logger.info(`⏭️  Skipping repository checks for legacy deployment: ${naisDep.id}`)
      continue
    }

    if (!detectedOwner || !detectedRepoName) {
      logger.info(`⏭️  Skipping repository checks for deployment without repository info: ${naisDep.id}`)
      continue
    }

    const repoCheck = await findRepositoryForApp(monitoredApp.id, detectedOwner, detectedRepoName)

    if (!repoCheck.repository) {
      logger.warn(`🆕 New repository detected for app ${appName}: ${detectedOwner}/${detectedRepoName}`)

      const existingRepos = await getRepositoriesByAppId(monitoredApp.id)

      if (existingRepos.length === 0) {
        logger.info(`📝 Auto-approving first repository as active`)
        await upsertApplicationRepository({
          monitoredAppId: monitoredApp.id,
          githubOwner: detectedOwner,
          githubRepoName: detectedRepoName,
          status: 'active',
          approvedBy: 'system',
        })
      } else {
        logger.info(`⏸️  Creating pending approval entry`)
        await upsertApplicationRepository({
          monitoredAppId: monitoredApp.id,
          githubOwner: detectedOwner,
          githubRepoName: detectedRepoName,
          status: 'pending_approval',
        })

        const alertCreated = await createRepositoryAlert({
          monitoredApplicationId: monitoredApp.id,
          deploymentNaisId: naisDep.id,
          detectedGithubOwner: detectedOwner,
          detectedGithubRepoName: detectedRepoName,
          alertType: 'pending_approval',
        })

        if (alertCreated) alertsCreated++
      }
    } else if (repoCheck.repository.status === 'pending_approval') {
      logger.warn(`⏸️  Deployment from pending approval repository: ${detectedOwner}/${detectedRepoName}`)

      const alertCreated = await createRepositoryAlert({
        monitoredApplicationId: monitoredApp.id,
        deploymentNaisId: naisDep.id,
        detectedGithubOwner: detectedOwner,
        detectedGithubRepoName: detectedRepoName,
        alertType: 'pending_approval',
      })

      if (alertCreated) alertsCreated++
    } else if (repoCheck.repository.status === 'historical' && !isDeploymentBeforeBaseline(deployment, baselineDate)) {
      logger.warn(`⚠️  Deployment from historical repository: ${detectedOwner}/${detectedRepoName}`)

      const alertCreated = await createRepositoryAlert({
        monitoredApplicationId: monitoredApp.id,
        deploymentNaisId: naisDep.id,
        detectedGithubOwner: detectedOwner,
        detectedGithubRepoName: detectedRepoName,
        expectedGithubOwner: activeRepo?.github_owner || detectedOwner,
        expectedGithubRepoName: activeRepo?.github_repo_name || detectedRepoName,
        alertType: 'historical_repository',
      })

      if (alertCreated) alertsCreated++
    }
    // else: repository is active - all good, no alert needed
  }

  logger.info(`✅ Nais sync complete:`, {
    newCount,
    skippedCount,
    alertsCreated,
    totalProcessed,
  })

  if (fullHistoryFetched) {
    const syncJobId = getCurrentJobId()
    if (syncJobId === undefined) {
      throw new Error('Cannot mark initial Nais history sync complete without a sync job context')
    }
    const markerUpdated = await markInitialNaisHistorySynced(monitoredApp.id, syncJobId)
    if (!markerUpdated) {
      throw new Error('Cannot mark initial Nais history sync complete: sync job lease is no longer current')
    }
  }

  await runDefaultBranchSync(monitoredApp.id)

  return {
    newCount,
    skippedCount,
    alertsCreated,
    totalProcessed,
    initialHistorySyncStatus: fullHistoryFetched ? 'completed' : 'pending',
    ...(!fullHistoryFetched ? { initialHistorySyncReason: 'application_not_found' as const } : {}),
  }
}

export async function syncNewDeploymentsFromNais(
  teamSlug: string,
  environmentName: string,
  appName: string,
  monitoredAppId: number,
): Promise<{
  newCount: number
  alertsCreated: number
  stoppedEarly: boolean
  initialHistorySyncStatus?: 'completed' | 'pending'
  initialHistorySyncReason?: 'application_not_found'
}> {
  logger.info('📥 Incremental sync - fetching only new deployments:', {
    team: teamSlug,
    environment: environmentName,
    app: appName,
  })

  const monitoredApp = await getMonitoredApplicationById(monitoredAppId)

  if (!monitoredApp) {
    throw new Error(`Application not found in monitored applications: ${monitoredAppId}`)
  }

  const latestDeployment = monitoredApp.nais_history_complete_before
    ? await getLatestDeploymentForApp(monitoredAppId, monitoredApp.nais_history_complete_before)
    : null

  if (!latestDeployment || !monitoredApp.initial_nais_history_synced_at) {
    logger.info(
      latestDeployment
        ? '📋 Initial Nais history sync is incomplete - performing full sync'
        : '📋 No existing deployments - performing full sync instead',
    )
    const result = await syncDeploymentsFromNais(teamSlug, environmentName, appName)
    return {
      newCount: result.newCount,
      alertsCreated: result.alertsCreated,
      stoppedEarly: false,
      initialHistorySyncStatus: result.initialHistorySyncStatus,
      ...(result.initialHistorySyncReason ? { initialHistorySyncReason: result.initialHistorySyncReason } : {}),
    }
  }

  logger.info(`🔍 Looking for deployments newer than ${latestDeployment.nais_deployment_id.substring(0, 20)}...`)

  const result = await markNaisResourceStatus(
    monitoredAppId,
    monitoredApp.not_found_in_nais_at,
    () =>
      fetchNewDeployments(
        teamSlug,
        environmentName,
        appName,
        latestDeployment.nais_deployment_id,
        100, // Smaller page size for incremental
      ),
    null,
  )

  if (!result) {
    return {
      newCount: 0,
      alertsCreated: 0,
      stoppedEarly: false,
      initialHistorySyncStatus: 'pending',
      initialHistorySyncReason: 'application_not_found',
    }
  }
  const { deployments, stoppedEarly } = result

  if (deployments.length === 0) {
    logger.info('✅ No new deployments found')
    return { newCount: 0, alertsCreated: 0, stoppedEarly }
  }

  logger.info(`📦 Processing ${deployments.length} new deployments`)

  let newCount = 0
  const alertsCreated = 0
  let detectedRepository: { owner: string; repo: string } | null = null

  for (const deployment of deployments) {
    const existing = await getDeploymentByNaisId(deployment.id, monitoredAppId)
    if (existing) {
      logger.info(`⏭️  Already exists: ${deployment.id}`)
      continue
    }

    let currentDeploymentRepo: { owner: string; repo: string } | null = null
    if (deployment.repository) {
      currentDeploymentRepo = parseRepository(deployment.repository)
      if (!currentDeploymentRepo) {
        logger.warn(`⚠️  Invalid repository format: ${deployment.repository}`)
      }
    } else {
      logger.info(`ℹ️  Deployment without repository info (likely deployed outside GitHub Actions): ${deployment.id}`)
    }
    if (currentDeploymentRepo) {
      detectedRepository = currentDeploymentRepo
    }

    const resources = deployment.resources?.nodes?.map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
    }))

    logger.info(`➕ Creating new deployment: ${deployment.id}`)
    await createDeployment({
      monitoredApplicationId: monitoredAppId,
      naisDeploymentId: deployment.id,
      createdAt: new Date(deployment.createdAt),
      teamSlug: deployment.teamSlug,
      environmentName: deployment.environmentName,
      appName,
      deployerUsername: deployment.deployerUsername,
      commitSha: deployment.commitSha,
      triggerUrl: deployment.triggerUrl,
      detectedGithubOwner: currentDeploymentRepo?.owner ?? null,
      detectedGithubRepoName: currentDeploymentRepo?.repo ?? null,
      resources,
    })
    newCount++
  }

  if (detectedRepository) {
    const existingRepos = await getRepositoriesByAppId(monitoredAppId)
    const matchingRepo = existingRepos.find(
      (r) => r.github_owner === detectedRepository.owner && r.github_repo_name === detectedRepository.repo,
    )

    if (!matchingRepo) {
      await upsertApplicationRepository({
        monitoredAppId,
        githubOwner: detectedRepository.owner,
        githubRepoName: detectedRepository.repo,
        status: 'active',
      })
      logger.info(`📌 New repository detected: ${detectedRepository.owner}/${detectedRepository.repo}`)
    }
  }

  logger.info(`✅ Incremental sync complete: ${newCount} new, ${alertsCreated} alerts`)

  await runDefaultBranchSync(monitoredAppId)

  return { newCount, alertsCreated, stoppedEarly }
}

async function runDefaultBranchSync(monitoredAppId: number): Promise<void> {
  try {
    const repos = await getRepositoriesByAppId(monitoredAppId)
    const activeRepo = repos.find((r) => r.status === 'active')
    if (!activeRepo) {
      return
    }

    const app = await getMonitoredApplicationById(monitoredAppId)
    if (!app) {
      return
    }

    await syncDefaultBranchForApp({
      monitoredAppId,
      appName: app.app_name,
      currentDefaultBranch: app.default_branch,
      defaultBranchSyncedAt: app.default_branch_synced_at,
      owner: activeRepo.github_owner,
      repo: activeRepo.github_repo_name,
    })
  } catch (error) {
    logger.warn('⚠️ default_branch sync failed (non-fatal):', error as Record<string, unknown>)
  }
}
