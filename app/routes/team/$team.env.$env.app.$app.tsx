import { VStack } from '@navikt/ds-react'
import { useActionData, useLoaderData } from 'react-router'
import { AppDetailPage } from '~/components/AppDetailPage'
import { SlackDeployChannelStatusPanel } from '~/components/SlackDeployChannelStatus'
import { getUnresolvedAlertsByApp, resolveRepositoryAlert } from '~/db/alerts.server'
import {
  approveRepository,
  getRepositoriesByAppId,
  rejectRepository,
  setRepositoryAsActive,
} from '~/db/application-repositories.server'
import { getAuditReportsForApp } from '~/db/audit-reports.server'
import { getAppDeploymentStats, getPendingVerificationCount } from '~/db/deployments.server'
import { getDevTeamsForApp } from '~/db/dev-teams.server'
import { getMonitoredApplicationByIdentity, updateMonitoredApplication } from '~/db/monitored-applications.server'
import { getMonorepoSiblings } from '~/db/monorepo.server'
import { getEffectiveSettingsForApp } from '~/db/repositories.server'
import { getSlackDeployNotificationFailures } from '~/db/slack-deploy-notification-failures.server'
import { getLatestSyncJob, getObservedSyncIntervalMs, SYNC_INTERVAL_MS } from '~/db/sync-jobs.server'
import { getUserIdentity } from '~/lib/auth.server'
import { canAccessAppAdmin, resolveAppCapabilities, resolveRepositoryAdminAccess } from '~/lib/authorization.server'
import { logger } from '~/lib/logger.server'
import { requireTeamEnvAppParams } from '~/lib/route-params.server'
import { getSlackDeployChannelCheck } from '~/lib/slack/deploy-channel.server'
import { VERIFY_LIMIT_PER_APP } from '~/lib/sync'
import { getDateRangeForPeriod, type TimePeriod } from '~/lib/time-periods'
import type { Route } from './+types/$team.env.$env.app.$app'

export async function loader({ params, request, url }: Route.LoaderArgs) {
  const { team, env, app: appName } = requireTeamEnvAppParams(params)

  const period = (url.searchParams.get('period') || 'last-week') as TimePeriod

  const range = getDateRangeForPeriod(period)
  const startDate = range?.startDate
  const endDate = range?.endDate

  const app = await getMonitoredApplicationByIdentity(team, env, appName)
  if (!app) {
    throw new Response('Application not found', { status: 404 })
  }

  const identity = await getUserIdentity(request)

  const capabilitiesPromise =
    (app.not_found_in_nais_at || !app.is_active) && identity
      ? resolveAppCapabilities(identity, app.id)
      : Promise.resolve(null)
  const canAccessAdminPromise = identity ? canAccessAppAdmin(identity, app.id) : Promise.resolve(false)
  const repositoriesPromise = getRepositoriesByAppId(app.id)
  const effectiveSettingsPromise = getEffectiveSettingsForApp(app.id)
  const alertsPromise = getUnresolvedAlertsByApp(app.id)
  const auditReportsPromise = Promise.all([
    getAuditReportsForApp(app.id),
    getAuditReportsForApp(app.id, 'repository'),
  ]).then(([applicationReports, repositoryReports]) => [...applicationReports, ...repositoryReports])
  const monorepoPromise = getMonorepoSiblings(app.id)
  const devTeamsPromise = getDevTeamsForApp(app.id, team)
  const latestSyncJobPromise = getLatestSyncJob(app.id, 'nais_sync')
  const verificationProgressPromise = getPendingVerificationCount(app.id)
  const observedVerifyIntervalMsPromise = getObservedSyncIntervalMs(app.id, 'github_verify')
  const deploymentStatsPromise = effectiveSettingsPromise.then((settings) =>
    getAppDeploymentStats(app.id, startDate, endDate, settings.auditStartYear),
  )

  const [
    capabilities,
    canAccessAdmin,
    repositories,
    alerts,
    auditReports,
    monorepo,
    devTeams,
    latestSyncJob,
    verificationProgress,
    observedVerifyIntervalMs,
    deploymentStats,
    effectiveSettings,
    slackDeployFailures,
  ] = await Promise.all([
    capabilitiesPromise,
    canAccessAdminPromise,
    repositoriesPromise,
    alertsPromise,
    auditReportsPromise,
    monorepoPromise,
    devTeamsPromise,
    latestSyncJobPromise,
    verificationProgressPromise,
    observedVerifyIntervalMsPromise,
    deploymentStatsPromise,
    effectiveSettingsPromise,
    getSlackDeployNotificationFailures(app.id),
  ])

  const canDeactivate = app.not_found_in_nais_at ? (capabilities?.canDeactivate ?? false) : false
  const canReactivate = !app.is_active ? (capabilities?.canReactivate ?? false) : false

  const activeRepo = repositories.find((r) => r.status === 'active')
  const pendingRepos = repositories.filter((r) => r.status === 'pending_approval')
  const historicalRepos = repositories.filter((r) => r.status === 'historical')

  const canAccessRepoAdmin =
    identity && effectiveSettings.repositoryId !== null
      ? (await resolveRepositoryAdminAccess(identity, effectiveSettings.repositoryId)).authorized
      : false

  const verifyLimitPerCycle = VERIFY_LIMIT_PER_APP
  const syncIntervalMs = observedVerifyIntervalMs ?? SYNC_INTERVAL_MS

  return {
    app,
    canDeactivate,
    canReactivate,
    canAccessAdmin,
    canAccessRepoAdmin,
    repositoryId: effectiveSettings.repositoryId,
    repositories,
    activeRepo,
    pendingRepos,
    historicalRepos,
    deploymentStats,
    alerts,
    failedSlackDeployIds: slackDeployFailures.map(({ deployment_id }) => deployment_id),
    auditReports,
    monorepo,
    devTeams,
    latestSyncJob: latestSyncJob
      ? {
          status: latestSyncJob.status,
          started_at: latestSyncJob.started_at,
          completed_at: latestSyncJob.completed_at,
          created_at: latestSyncJob.created_at,
        }
      : null,
    verificationProgress,
    verifyLimitPerCycle,
    syncIntervalMs,
    slackDeployChannelCheck: app.slack_deploy_notify_enabled ? getSlackDeployChannelCheck(app) : null,
  }
}

export function meta({ loaderData: data }: Route.MetaArgs) {
  return [{ title: `${data?.app?.app_name ?? 'App'} - NDA` }]
}

export async function action({ params, request }: Route.ActionArgs) {
  const formData = await request.formData()
  const action = formData.get('action')
  const identity = await getUserIdentity(request)

  try {
    if (action === 'approve_repo') {
      const repoId = parseInt(formData.get('repo_id') as string, 10)
      const setActive = formData.get('set_active') === 'true'
      await approveRepository(repoId, 'web-user', setActive)
      return { success: 'Repository godkjent!' }
    }

    if (action === 'reject_repo') {
      const repoId = parseInt(formData.get('repo_id') as string, 10)
      await rejectRepository(repoId)
      return { success: 'Repository avvist!' }
    }

    if (action === 'set_active') {
      const repoId = parseInt(formData.get('repo_id') as string, 10)
      await setRepositoryAsActive(repoId)
      return { success: 'Aktivt repository oppdatert!' }
    }

    if (action === 'resolve_alert') {
      const alertId = parseInt(formData.get('alert_id') as string, 10)
      const resolutionNote = formData.get('resolution_note') as string

      if (!resolutionNote?.trim()) {
        return { error: 'Vennligst skriv en merknad om hvordan varselet ble løst' }
      }

      await resolveRepositoryAlert(alertId, resolutionNote)
      return { success: 'Varsel markert som løst!' }
    }

    if (action === 'deactivate_app') {
      if (!identity) {
        return { error: 'Du må være innlogget for å deaktivere applikasjonen' }
      }

      const { team, env, app: appName } = requireTeamEnvAppParams(params)
      const targetApp = await getMonitoredApplicationByIdentity(team, env, appName)
      if (!targetApp) {
        return { error: 'Applikasjonen finnes ikke' }
      }
      if (!targetApp.not_found_in_nais_at) {
        return { error: 'Applikasjonen er ikke markert som ikke funnet i Nais' }
      }

      const { canDeactivate } = await resolveAppCapabilities(identity, targetApp.id)
      if (!canDeactivate) {
        return { error: 'Du har ikke tilgang til å deaktivere denne applikasjonen' }
      }

      await updateMonitoredApplication(targetApp.id, { is_active: false })
      return { success: 'Applikasjonen ble deaktivert' }
    }

    if (action === 'reactivate_app') {
      if (!identity) {
        return { error: 'Du må være innlogget for å reaktivere applikasjonen' }
      }

      const { team, env, app: appName } = requireTeamEnvAppParams(params)
      const targetApp = await getMonitoredApplicationByIdentity(team, env, appName)
      if (!targetApp) {
        return { error: 'Applikasjonen finnes ikke' }
      }
      if (targetApp.is_active) {
        return { error: 'Applikasjonen er allerede aktiv' }
      }

      const { canReactivate } = await resolveAppCapabilities(identity, targetApp.id)
      if (!canReactivate) {
        return { error: 'Du har ikke tilgang til å reaktivere denne applikasjonen' }
      }

      await updateMonitoredApplication(targetApp.id, { is_active: true, not_found_in_nais_at: null })
      return { success: 'Applikasjonen ble reaktivert' }
    }

    return { error: 'Ukjent handling' }
  } catch (error) {
    logger.error('Action error:', error)
    return { error: error instanceof Error ? error.message : 'En feil oppstod' }
  }
}

export default function AppDetailRoute() {
  const loaderData = useLoaderData<typeof loader>()
  const actionData = useActionData<typeof action>()

  return (
    <VStack gap="space-16">
      {loaderData.slackDeployChannelCheck && (
        <SlackDeployChannelStatusPanel check={loaderData.slackDeployChannelCheck} />
      )}
      <AppDetailPage
        loaderData={loaderData}
        actionData={actionData}
        canAccessAdmin={loaderData.canAccessAdmin}
        canAccessRepoAdmin={loaderData.canAccessRepoAdmin}
      />
    </VStack>
  )
}
