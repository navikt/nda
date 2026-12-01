import { createHash } from 'node:crypto'
import { createRepositoryAlertForDeployment } from '~/db/alerts.server'
import { getRepositoriesByAppId, upsertNaisApplyRepository } from '~/db/application-repositories.server'
import { type Deployment, getBaselineDeploymentForRepo, upsertNaisApplyDeployment } from '~/db/deployments.server'
import { getMonitoredApplicationById, type MonitoredApplication } from '~/db/monitored-applications.server'
import { getNaisApplyActivityEvents, markNaisApplyActivitiesMaterialized } from '~/db/nais-apply-activity.server'
import { ensureRepositoryRowForGithubRepo, syncRepositoryDefaultBranch } from '~/db/repositories.server'
import { fetchWorkflowRunHeadSha, getRepositoryIdentityById } from '~/lib/github/git.server'
import { logger } from '~/lib/logger.server'
import type { NaisApplicationUpdatedActivity } from '~/lib/nais.server'
import { syncDefaultBranchForApp } from './default-branch-sync.server'
import { parseRepository } from './repo-parser'

interface ActivityClaims {
  actor: string
  owner: string
  repo: string
  repositoryId: string
  runId: number
  runAttempt: number
  checkRunId: number | null
}

interface ApplyImageChange {
  activity: NaisApplicationUpdatedActivity
  image: string
  claims: ActivityClaims | null
  sourceId: string
  createdAt: Date
}

interface ApplyRepositoryLink {
  github_owner: string
  github_repo_name: string
  github_repo_id: string | null
  status: 'active' | 'historical' | 'pending_approval'
  redirects_to_owner: string | null
  redirects_to_repo: string | null
  notes: string | null
  approved_at: Date | null
  approved_by: string | null
  canonicalGithubOwner: string
  canonicalGithubRepoName: string
}

function isDeploymentBeforeBaseline(deployment: Deployment, baselineDate: Date | null): boolean {
  if (!baselineDate) {
    return false
  }
  return deployment.created_at < baselineDate
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function parsePositiveInteger(value: string | null | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function parseClaims(activity: NaisApplicationUpdatedActivity): ActivityClaims | null {
  const claims = activity.gitHubActorClaims
  if (!claims) return null

  const repository = parseRepository(claims.repository)
  const repositoryId = parsePositiveInteger(claims.repositoryID)
  const runId = parsePositiveInteger(claims.runID)
  const runAttempt = parsePositiveInteger(claims.runAttempt)
  const checkRunId = claims.checkRunID === null ? null : parsePositiveInteger(claims.checkRunID)
  if (!repository || !repositoryId || !runId || !runAttempt || (claims.checkRunID !== null && !checkRunId)) {
    return null
  }

  return {
    actor: claims.actor,
    owner: repository.owner,
    repo: repository.repo,
    repositoryId: String(repositoryId),
    runId,
    runAttempt,
    checkRunId,
  }
}

function getImageChanges(activity: NaisApplicationUpdatedActivity): ApplyImageChange[] {
  const claims = parseClaims(activity)
  const createdAt = new Date(activity.createdAt)
  if (!Number.isFinite(createdAt.getTime())) {
    throw new Error(`Invalid Nais Apply activity timestamp: ${activity.id}`)
  }

  return activity.changedFields.flatMap((field) => {
    if (field.field !== 'spec.image' || !field.newValue || field.newValue === field.oldValue) return []

    const sourceId =
      claims && claims.checkRunId !== null
        ? `nais-apply:${claims.repositoryId}:${claims.runId}:${claims.runAttempt}:${claims.checkRunId}:${hash(field.newValue)}`
        : `nais-apply:activity:${hash(activity.id)}`
    return [{ activity, image: field.newValue, claims, sourceId, createdAt }]
  })
}

function groupImageChanges(changes: ApplyImageChange[]): ApplyImageChange[][] {
  const groups = new Map<string, ApplyImageChange[]>()
  for (const change of changes) {
    const group = groups.get(change.sourceId) ?? []
    group.push(change)
    groups.set(change.sourceId, group)
  }
  return [...groups.values()]
}

async function ensureApplyRepositoryLink(
  app: MonitoredApplication,
  claims: ActivityClaims,
  identity: Awaited<ReturnType<typeof getRepositoryIdentityById>>,
): Promise<ApplyRepositoryLink | null> {
  const monitoredAppId = app.id
  if (identity === null || String(identity.id) !== claims.repositoryId) {
    logger.warn('Nais Apply GitHub repository claim did not match the current repository identity', {
      monitoredAppId,
      owner: claims.owner,
      repo: claims.repo,
      claimedRepositoryId: claims.repositoryId,
      actualRepositoryId: identity?.id ?? null,
    })
    return null
  }

  const repository = await upsertNaisApplyRepository({
    monitoredAppId,
    githubOwner: identity.owner,
    githubRepoName: identity.name,
    githubRepoId: claims.repositoryId,
  })
  if (!repository) return null

  if (repository.github_repo_id !== claims.repositoryId) {
    logger.warn('Nais Apply repository link could not be verified against the GitHub repository claim', {
      monitoredAppId,
      owner: claims.owner,
      repo: claims.repo,
      claimedRepositoryId: claims.repositoryId,
      linkedRepositoryId: repository.github_repo_id,
    })
    return null
  }

  if (repository.status === 'active') {
    const activeRepositories = await getRepositoriesByAppId(monitoredAppId)
    const latestActiveRepository = activeRepositories.find((linkedRepository) => linkedRepository.status === 'active')
    if (latestActiveRepository?.github_repo_id === claims.repositoryId) {
      try {
        const syncedAt = new Date()
        await syncRepositoryDefaultBranch({
          monitoredAppId,
          defaultBranch: app.default_branch,
          syncedAt,
          onlyIfMissing: true,
          expectedGithubRepoId: claims.repositoryId,
        })
        await syncDefaultBranchForApp({
          monitoredAppId,
          appName: app.app_name,
          currentDefaultBranch: app.default_branch,
          defaultBranchSyncedAt: app.default_branch_synced_at,
          owner: identity.owner,
          repo: identity.name,
          expectedGithubRepoId: claims.repositoryId,
        })
      } catch (error) {
        logger.warn('Nais Apply repository default-branch sync failed', {
          monitoredAppId,
          owner: claims.owner,
          repo: claims.repo,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  return {
    ...repository,
    canonicalGithubOwner: identity.owner,
    canonicalGithubRepoName: identity.name,
  }
}

export async function materializeNaisApplyDeployments(
  monitoredAppId: number,
  options: { suppressNotifications?: boolean; fullHistory?: boolean } = {},
): Promise<number> {
  const app = await getMonitoredApplicationById(monitoredAppId)
  if (!app) throw new Error(`Application not found in monitored applications: ${monitoredAppId}`)

  const events = await getNaisApplyActivityEvents(monitoredAppId, { fullHistory: options.fullHistory ?? false })
  const latestApp = await getMonitoredApplicationById(monitoredAppId)
  if (!latestApp) throw new Error(`Application not found in monitored applications: ${monitoredAppId}`)
  const activeRepository = (await getRepositoriesByAppId(latestApp.id)).find(
    (repository) => repository.status === 'active',
  )
  const baselineDate: Date | null = activeRepository
    ? ((await getBaselineDeploymentForRepo(activeRepository.github_owner, activeRepository.github_repo_name))
        ?.created_at ?? null)
    : null

  const eligibleEvents = events.filter((event) => {
    if (event.environmentName === latestApp.environment_name) return true
    logger.warn('Skipping Nais Apply activity without matching environment', {
      monitoredAppId,
      activityLogId: event.id,
      activityEnvironmentName: event.environmentName,
      monitoredEnvironmentName: latestApp.environment_name,
    })
    return false
  })
  const changes = eligibleEvents.flatMap(getImageChanges)
  const eventSourceIds = new Map<string, Set<string>>()
  for (const change of changes) {
    const ids = eventSourceIds.get(change.activity.id) ?? new Set<string>()
    ids.add(change.sourceId)
    eventSourceIds.set(change.activity.id, ids)
  }
  const sourceIds = [...new Set(changes.map((change) => change.sourceId))]
  const historicalEvents =
    !options.fullHistory && sourceIds.length > 0 ? await getNaisApplyActivityEvents(monitoredAppId, { sourceIds }) : []
  const affectedSourceIds = new Set(sourceIds)
  const combinedEvents = new Map(
    [...historicalEvents, ...eligibleEvents]
      .filter((event) => event.environmentName === latestApp.environment_name)
      .map((event) => [event.id, event]),
  )
  const groups = groupImageChanges(
    [...combinedEvents.values()]
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .flatMap(getImageChanges)
      .filter((change) => affectedSourceIds.has(change.sourceId)),
  )
  const retryActivityIds = new Set<string>()
  const resolvedRuns = new Map<string, Promise<string | null>>()
  const repositoryLinks = new Map<string, Promise<ApplyRepositoryLink | null>>()
  const repositoryIdentities = new Map<string, Promise<Awaited<ReturnType<typeof getRepositoryIdentityById>>>>()
  const ensuredRepositoryRows = new Set<string>()

  for (const group of groups) {
    const representative = group[0]
    const claims = representative.claims
    let commitSha: string | null = null
    let repositoryKey: string | undefined
    let identity: Awaited<ReturnType<typeof getRepositoryIdentityById>> = null

    if (claims) {
      let identityResolution = repositoryIdentities.get(claims.repositoryId)
      if (!identityResolution) {
        identityResolution = getRepositoryIdentityById(Number(claims.repositoryId))
        repositoryIdentities.set(claims.repositoryId, identityResolution)
      }
      identity = await identityResolution

      const runKey = `${claims.repositoryId}:${claims.runId}:${claims.runAttempt}`
      let resolution = resolvedRuns.get(runKey)
      if (!resolution && identity && String(identity.id) === claims.repositoryId) {
        resolution = fetchWorkflowRunHeadSha(
          identity.owner,
          identity.name,
          claims.runId,
          claims.runAttempt,
          claims.repositoryId,
        )
        resolvedRuns.set(runKey, resolution)
      }
      if (resolution) commitSha = await resolution
    }

    let repositoryLink: ApplyRepositoryLink | null = null
    if (claims) {
      repositoryKey = `${claims.repositoryId}:${claims.owner}/${claims.repo}`
      let link = repositoryLinks.get(repositoryKey)
      if (!link) {
        link = ensureApplyRepositoryLink(latestApp, claims, identity)
        repositoryLinks.set(repositoryKey, link)
      }
      repositoryLink = await link
    }

    if (
      repositoryLink &&
      (repositoryLink.status === 'active' || repositoryLink.status === 'historical') &&
      claims &&
      repositoryKey !== undefined &&
      !ensuredRepositoryRows.has(repositoryKey)
    ) {
      await ensureRepositoryRowForGithubRepo({
        githubRepoId: claims.repositoryId,
        githubOwner: repositoryLink.canonicalGithubOwner,
        githubRepoName: repositoryLink.canonicalGithubRepoName,
      })
      ensuredRepositoryRows.add(repositoryKey)
    }

    const firstChange = group.reduce((earliest, change) => (change.createdAt < earliest.createdAt ? change : earliest))
    const deployment = await upsertNaisApplyDeployment({
      monitoredApplicationId: latestApp.id,
      sourceId: representative.sourceId,
      createdAt: firstChange.createdAt,
      teamSlug: latestApp.team_slug,
      environmentName: latestApp.environment_name,
      appName: latestApp.app_name,
      title: `Nais Apply: ${representative.image}`,
      suppressNotifications: options.suppressNotifications,
      deployerUsername: claims?.actor || representative.activity.actor || null,
      commitSha,
      triggerUrl: claims
        ? `https://github.com/${identity?.owner ?? claims.owner}/${identity?.name ?? claims.repo}/actions/runs/${claims.runId}`
        : null,
      detectedGithubOwner: claims?.owner ?? null,
      detectedGithubRepoName: claims?.repo ?? null,
      detectedGithubRepositoryId:
        repositoryLink?.status === 'active' || repositoryLink?.status === 'historical'
          ? (claims?.repositoryId ?? null)
          : null,
      resources: [{ id: representative.sourceId, kind: 'Image', name: representative.image }],
    })

    if (repositoryLink?.status === 'pending_approval' && claims) {
      await createRepositoryAlertForDeployment({
        monitoredApplicationId: latestApp.id,
        deploymentId: deployment.id,
        detectedGithubOwner: claims.owner,
        detectedGithubRepoName: claims.repo,
        alertType: 'pending_approval',
      })
    } else if (
      repositoryLink?.status === 'historical' &&
      claims &&
      !isDeploymentBeforeBaseline(deployment, baselineDate)
    ) {
      await createRepositoryAlertForDeployment({
        monitoredApplicationId: latestApp.id,
        deploymentId: deployment.id,
        detectedGithubOwner: claims.owner,
        detectedGithubRepoName: claims.repo,
        expectedGithubOwner: activeRepository?.github_owner,
        expectedGithubRepoName: activeRepository?.github_repo_name,
        alertType: 'historical_repository',
      })
    }

    if (claims && (!commitSha || !repositoryLink || repositoryLink.status === 'pending_approval')) {
      for (const change of group) retryActivityIds.add(change.activity.id)
    }
  }

  await markNaisApplyActivitiesMaterialized(
    monitoredAppId,
    events.map((event) => ({
      activityLogId: event.id,
      sourceIds: [...(eventSourceIds.get(event.id) ?? [])],
      retry: retryActivityIds.has(event.id),
    })),
  )
  return groups.length
}
