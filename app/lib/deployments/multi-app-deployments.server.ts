import { pool } from '~/db/connection.server'
import { getLinkedObjectivesForApps } from '~/db/deployment-goal-links.server'
import { getRepositoryDeploymentsPaginated } from '~/db/deployment-repository-list.server'
import { type DeploymentFilters, getDeploymentsPaginated } from '~/db/deployments.server'
import { getDevTeamBySlug, getDevTeamsForApps } from '~/db/dev-teams.server'
import { getLatestVerificationRanges } from '~/db/github-data/verification-runs.server'
import { repositoryDeploymentSql } from '~/db/repository-deployment-sql'
import { effectiveAuditStartYearSql } from '~/db/repository-settings-sql'
import {
  getDevTeamsForGithubUsernamesByRole,
  getMembersGithubUsernamesForDevTeamRoles,
  getUserDevTeamsByRole,
} from '~/db/role-assignments.server'
import { getGithubUserLookups, getUserByIdentifier } from '~/db/user-github-lookups.server'
import type { UserIdentity } from '~/lib/auth.server'
import type { DeploymentRepositorySummary } from '~/lib/deployment-repository-status'
import type { DeploymentView } from '~/lib/deployment-view'
import { logger } from '~/lib/logger.server'
import { DEFAULT_PER_PAGE } from '~/lib/pagination'
import { serializeUserLookups } from '~/lib/user-display'
import { getWorkflowTriggerLabel } from '~/lib/workflow-trigger-label'

export interface MultiAppDeploymentsFilters {
  view?: DeploymentView
  repositoryStatus?: string
  repositoryId?: number
  groupBySha?: boolean
  page: number
  perPage?: number
  status?: string
  method?: 'pr' | 'direct_push' | 'legacy'
  goal?: 'missing' | 'linked'
  goalObjectiveId?: number
  deployer?: string
  sha?: string
  triggerEvent?: string
  workflowPath?: string
  startDate?: Date
  endDate?: Date
  teamFilter?: string
}

export async function getMultiAppDeploymentsPageData(
  apps: { id: number; team_slug: string }[],
  filters: MultiAppDeploymentsFilters,
  currentUser: UserIdentity | null,
) {
  const appIds = apps.map((a) => a.id)
  const metadataParams = filters.repositoryId == null ? [appIds] : [appIds, filters.repositoryId]
  const repositoryScope = filters.repositoryId == null ? '' : `AND ${repositoryDeploymentSql('$2')}`
  const auditStartYearSql =
    filters.repositoryId == null
      ? effectiveAuditStartYearSql('ma')
      : '(SELECT audit_start_year FROM repositories WHERE id = $2)'

  const owningDevTeams = await getDevTeamsForApps(apps.map((a) => ({ monitoredAppId: a.id, teamSlug: a.team_slug })))

  let userDevTeams: Awaited<ReturnType<typeof getUserDevTeamsByRole>> | null = null
  if (currentUser?.navIdent) {
    try {
      userDevTeams = await getUserDevTeamsByRole(currentUser.navIdent)
    } catch {
      // Graceful degradation if role assignments query fails
    }
  }

  let deployerUsernamesFilter: string[] | undefined
  let teamFilterEmptyReason: 'no-user-teams' | 'no-team-members' | null = null
  const teamFilter = filters.teamFilter ?? ''
  if (teamFilter === 'mine') {
    if (userDevTeams === null) {
      deployerUsernamesFilter = undefined
    } else if (userDevTeams.length === 0) {
      deployerUsernamesFilter = []
      teamFilterEmptyReason = 'no-user-teams'
    } else {
      try {
        deployerUsernamesFilter = await getMembersGithubUsernamesForDevTeamRoles(userDevTeams.map((t) => t.id))
        if (deployerUsernamesFilter.length === 0) teamFilterEmptyReason = 'no-team-members'
      } catch {
        deployerUsernamesFilter = undefined
      }
    }
  } else if (teamFilter) {
    const matched = owningDevTeams.find((t) => t.slug === teamFilter) ?? (await getDevTeamBySlug(teamFilter))
    if (matched) {
      try {
        deployerUsernamesFilter = await getMembersGithubUsernamesForDevTeamRoles([matched.id])
        if (deployerUsernamesFilter.length === 0) teamFilterEmptyReason = 'no-team-members'
      } catch {
        deployerUsernamesFilter = undefined
      }
    }
    // If the slug doesn't match any known team, silently ignore (treat as "Alle")
  }

  const isUnmappedFilter = filters.deployer === '__unmapped__'

  const deploymentFilters: DeploymentFilters = {
    repository_id: filters.repositoryId,
    group_by_sha: filters.groupBySha,
    monitored_app_ids: appIds,
    per_app_audit_start_year: true,
    page: filters.page,
    per_page: filters.perPage ?? DEFAULT_PER_PAGE,
    four_eyes_status: filters.view === 'repository' ? undefined : filters.status,
    method: filters.method,
    workflow_trigger_event: filters.triggerEvent,
    workflow_path: filters.workflowPath,
    goal_filter: filters.goal,
    goal_objective_id: filters.goalObjectiveId,
    deployer_username: isUnmappedFilter ? undefined : filters.deployer,
    unmapped_deployers: isUnmappedFilter || undefined,
    deployer_usernames: deployerUsernamesFilter,
    include_coauthor_follow_up: teamFilter === 'mine' && !filters.goal && !filters.goalObjectiveId,
    commit_sha: filters.sha,
    start_date: filters.startDate,
    end_date: filters.endDate,
  }

  const result =
    filters.view === 'repository'
      ? await getRepositoryDeploymentsPaginated(deploymentFilters, filters.repositoryStatus)
      : {
          ...(await getDeploymentsPaginated(deploymentFilters)),
          repositorySummaries: {} as Record<number, DeploymentRepositorySummary>,
        }

  const errorDeploymentIds = result.deployments.filter((d) => d.four_eyes_status === 'error').map((d) => d.id)

  const [
    comparisonRanges,
    errorReasonsResult,
    allDeployersResult,
    allContributorsResult,
    currentUserMapping,
    goalOptions,
    workflowTriggerOptionsResult,
  ] = await Promise.all([
    filters.repositoryId != null && filters.groupBySha
      ? getLatestVerificationRanges(result.deployments.map((deployment) => deployment.id))
      : Promise.resolve({}),
    errorDeploymentIds.length > 0
      ? pool.query(
          `SELECT DISTINCT ON (deployment_id) deployment_id, result
           FROM verification_runs
           WHERE deployment_id = ANY($1)
           ORDER BY deployment_id, run_at DESC`,
          [errorDeploymentIds],
        )
      : Promise.resolve({ rows: [] as any[] }),
    pool.query(
      `SELECT DISTINCT d.deployer_username
       FROM deployments d
       INNER JOIN monitored_applications ma ON d.monitored_app_id = ma.id
       WHERE d.monitored_app_id = ANY($1)
         ${repositoryScope}
         AND d.deployer_username IS NOT NULL
         AND d.deployer_username != ''
         AND d.created_at >= make_date(COALESCE(${auditStartYearSql}, 1), 1, 1)
       ORDER BY d.deployer_username`,
      metadataParams,
    ),
    pool.query(
      `SELECT username FROM (
         SELECT d.deployer_username AS username
         FROM deployments d
         INNER JOIN monitored_applications ma ON d.monitored_app_id = ma.id
         WHERE d.monitored_app_id = ANY($1)
           ${repositoryScope}
           AND d.deployer_username IS NOT NULL AND d.deployer_username != ''
           AND d.created_at >= make_date(COALESCE(${auditStartYearSql}, 1), 1, 1)
         UNION
         SELECT d.pr_creator_username
         FROM deployments d
         INNER JOIN monitored_applications ma ON d.monitored_app_id = ma.id
         WHERE d.monitored_app_id = ANY($1)
           ${repositoryScope}
           AND d.pr_creator_username IS NOT NULL
           AND d.created_at >= make_date(COALESCE(${auditStartYearSql}, 1), 1, 1)
         UNION
         SELECT d.github_pr_data->'merged_by'->>'username'
         FROM deployments d
         INNER JOIN monitored_applications ma ON d.monitored_app_id = ma.id
         WHERE d.monitored_app_id = ANY($1)
           ${repositoryScope}
           AND d.github_pr_data->'merged_by'->>'username' IS NOT NULL
           AND d.created_at >= make_date(COALESCE(${auditStartYearSql}, 1), 1, 1)
       ) sub
       WHERE username IS NOT NULL AND username != ''`,
      metadataParams,
    ),
    currentUser?.navIdent ? getUserByIdentifier(currentUser.navIdent) : Promise.resolve(null),
    getLinkedObjectivesForApps(appIds, filters.repositoryId),
    pool.query(
      `SELECT DISTINCT
           d.workflow_trigger_config ->> 'triggerEvent' AS trigger_event,
           d.workflow_trigger_config ->> 'workflowPath' AS workflow_path
       FROM deployments d
       INNER JOIN monitored_applications ma ON d.monitored_app_id = ma.id
       WHERE d.monitored_app_id = ANY($1)
         ${repositoryScope}
         AND d.workflow_trigger_config IS NOT NULL
         AND d.created_at >= make_date(COALESCE(${auditStartYearSql}, 1), 1, 1)`,
      metadataParams,
    ),
  ])

  const errorReasons: Record<number, string> = Object.fromEntries(
    errorReasonsResult.rows
      .filter((row: any) => row.result?.approvalDetails?.reason)
      .map((row: any) => [row.deployment_id, row.result.approvalDetails.reason as string]),
  )

  const allDeployers = allDeployersResult.rows.map((r: any) => r.deployer_username as string)

  const deployerUsernames = [...new Set(result.deployments.map((d) => d.deployer_username).filter(Boolean))] as string[]
  const prCreatorUsernames = result.deployments
    .map((d: any) => d.github_pr_data?.creator?.username)
    .filter(Boolean) as string[]
  const prMergerUsernames = result.deployments
    .map((d: any) => d.github_pr_data?.merged_by?.username)
    .filter(Boolean) as string[]
  const allUsernamesForMapping = [
    ...new Set([...deployerUsernames, ...prCreatorUsernames, ...prMergerUsernames, ...allDeployers]),
  ]
  const userMappings = await getGithubUserLookups(allUsernamesForMapping)

  const deployerOptions = allDeployers.map((username) => {
    const mapping = userMappings.get(username)
    return { value: username, label: mapping?.display_name || username }
  })
  deployerOptions.sort((a, b) => a.label.localeCompare(b.label, 'no'))

  const hasUnmappedDeployers = allDeployers.some((u) => {
    const m = userMappings.get(u)
    return !m || m.account_deleted_at !== null
  })

  let currentUserGithub: string | null = null
  if (currentUserMapping?.github_username && allDeployers.includes(currentUserMapping.github_username)) {
    currentUserGithub = currentUserMapping.github_username
  }

  const allContributors = [...new Set(allContributorsResult.rows.map((r: any) => r.username as string))]
  let contributingTeams: Array<{ id: number; slug: string; name: string }> = []
  try {
    contributingTeams = await getDevTeamsForGithubUsernamesByRole(allContributors)
  } catch (error) {
    logger.warn('Failed to fetch contributing teams for deployment list', { error })
  }

  const teamOptions: { value: string; label: string }[] = []
  if (userDevTeams && userDevTeams.length > 0) {
    teamOptions.push({ value: 'mine', label: 'Mine team' })
  }
  const seenSlugs = new Set<string>()
  const allTeams = [...owningDevTeams, ...contributingTeams]
  allTeams.sort((a, b) => a.name.localeCompare(b.name, 'no'))
  for (const t of allTeams) {
    if (seenSlugs.has(t.slug)) continue
    seenSlugs.add(t.slug)
    teamOptions.push({ value: t.slug, label: t.name })
  }

  const triggerEventOptions = [
    ...new Set(
      workflowTriggerOptionsResult.rows.map((r: any) => r.trigger_event as string | null).filter(Boolean) as string[],
    ),
  ]
    .map((value) => ({ value, label: getWorkflowTriggerLabel(value) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'no'))

  const workflowFileOptions = [
    ...new Set(
      workflowTriggerOptionsResult.rows.map((r: any) => r.workflow_path as string | null).filter(Boolean) as string[],
    ),
  ]
    .map((value) => ({ value, label: value.split('/').pop() ?? value }))
    .sort((a, b) => a.label.localeCompare(b.label, 'no'))

  return {
    ...result,
    comparisonRanges,
    userMappings: serializeUserLookups(userMappings),
    deployerOptions,
    currentUserGithub,
    errorReasons,
    teamOptions,
    teamFilterEmptyReason,
    hasUnmappedDeployers,
    goalOptions,
    triggerEventOptions,
    workflowFileOptions,
  }
}
