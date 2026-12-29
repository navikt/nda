import { readFile } from 'node:fs/promises'
import { GraphQLClient } from 'graphql-request'
import { fetchWithLogging, logger, runWithOperationStepLogContext } from '~/lib/logger.server'
import {
  type CompleteNaisDeploymentEnumeration,
  haveSameNaisDeploymentIds,
  type NaisDeploymentEnumerationPage,
  type NaisDeploymentEnumerationValidation,
  validateNaisDeploymentEnumeration,
} from '~/lib/nais-deployment-enumeration'

export class NaisResourceNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NaisResourceNotFoundError'
  }
}

export class NaisDeploymentEnumerationError extends Error {
  constructor(readonly validation: Extract<NaisDeploymentEnumerationValidation, { status: 'incomplete' }>) {
    super(`Nais deployment enumeration is incomplete: ${validation.reason}`)
    this.name = 'NaisDeploymentEnumerationError'
  }
}

function isResourceNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Resource not found')
}

let lastTokenLogAt = 0

async function getNaisToken(): Promise<string | undefined> {
  const tokenPath = process.env.NAIS_SERVICE_ACCOUNT_TOKEN_PATH
  if (tokenPath) {
    try {
      const token = (await readFile(tokenPath, 'utf-8')).trim()
      if (token) return token
      const now = Date.now()
      if (now - lastTokenLogAt > 60_000) {
        lastTokenLogAt = now
        logger.warn(`[nais] NAIS_SERVICE_ACCOUNT_TOKEN_PATH peker til tom fil: ${tokenPath}`)
      }
    } catch (err) {
      const now = Date.now()
      if (now - lastTokenLogAt > 60_000) {
        lastTokenLogAt = now
        logger.error(`[nais] Kunne ikke lese NAIS_SERVICE_ACCOUNT_TOKEN_PATH (${tokenPath})`, err)
      }
    }
  }
  return undefined
}

function getNaisClient(): GraphQLClient {
  const baseUrl = process.env.NAIS_GRAPHQL_URL || 'http://localhost:4242'
  const url = baseUrl.endsWith('/graphql') ? baseUrl : `${baseUrl}/graphql`

  return new GraphQLClient(url, {
    fetch: async (reqUrl, options) => {
      const token = await getNaisToken()
      const headers = new Headers(options?.headers)
      headers.set('Content-Type', 'application/json')
      if (token) {
        headers.set('Authorization', `Bearer ${token}`)
      }
      return fetchWithLogging('nais_graphql', reqUrl, { ...options, headers })
    },
  })
}

interface NaisResource {
  id: string
  kind: string
  name: string
}

interface NaisDeployment {
  id: string
  createdAt: string
  environmentName: string
  teamSlug: string
  triggerUrl: string
  repository: string | null
  commitSha: string | null
  deployerUsername: string | null
  resources: {
    nodes: NaisResource[]
  }
}

export interface NaisApplicationUpdatedActivity {
  id: string
  createdAt: string
  actor: string
  message: string
  resourceName: string
  teamSlug: string
  environmentName: string | null
  gitHubActorClaims: {
    actor: string
    repository: string
    repositoryID: string
    workflow: string
    runID: string
    runAttempt: string
    checkRunID: string | null
    workflowSha: string | null
    workflowRef: string | null
    ref: string
    eventName: string
  } | null
  changedFields: Array<{
    field: string
    oldValue: string | null
    newValue: string | null
  }>
}

export interface NaisApplicationUpdatedActivityPage {
  nodes: NaisApplicationUpdatedActivity[]
  pageInfo: {
    hasNextPage: boolean
    endCursor: string | null
  }
}

interface NaisApplication {
  name: string
  team: {
    slug: string
  }
  teamEnvironment: {
    environment: {
      name: string
    }
  }
  deployments: {
    pageInfo: {
      totalCount: number
      hasNextPage: boolean
      hasPreviousPage: boolean
      pageEnd: number
      pageStart: number
      startCursor: string
      endCursor: string
    }
    nodes: NaisDeployment[]
  }
}

interface TeamEnvironment {
  environment: {
    name: string
  }
  application: NaisApplication
}

interface TeamEnvironmentResponse {
  team: {
    environment: TeamEnvironment
  }
}

interface ApplicationWithEnv {
  name: string
  teamEnvironment: {
    environment: {
      name: string
    }
  }
}

interface TeamApplicationsResponse {
  team: {
    applications: {
      pageInfo: {
        hasNextPage: boolean
        endCursor: string
      }
      nodes: ApplicationWithEnv[]
    }
  }
}

const APP_DEPLOYMENTS_QUERY = `
  query AppDeploys(
    $team: Slug!
    $env: String!
    $app: String!
    $first: Int
    $last: Int
    $before: Cursor
    $after: Cursor
  ) {
    team(slug: $team) {
      environment(name: $env) {
        application(name: $app) {
          name
          team { slug }
          teamEnvironment { environment { name } }

          deployments(first: $first, last: $last, before: $before, after: $after) {
            pageInfo {
              totalCount
              hasNextPage
              hasPreviousPage
              pageEnd
              pageStart
              startCursor
              endCursor
            }
            nodes {
              id
              environmentName
              teamSlug
              triggerUrl
              createdAt
              repository
              commitSha
              deployerUsername

              resources {
                nodes { id kind name }
              }
            }
          }
        }
      }
    }
  }
`

const APP_UPDATED_ACTIVITY_QUERY = `
  query AppUpdatedActivity(
    $team: Slug!
    $env: String!
    $app: String!
    $first: Int!
    $after: Cursor
    $from: Time
  ) {
    team(slug: $team) {
      environment(name: $env) {
        application(name: $app) {
          activityLog(
            first: $first
            after: $after
            filter: {
              activityTypes: [APPLICATION_UPDATED]
              from: $from
            }
          ) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              ... on ApplicationUpdatedActivityLogEntry {
                id
                createdAt
                actor
                message
                resourceName
                teamSlug
                environmentName
                gitHubActorClaims {
                  actor
                  repository
                  repositoryID
                  workflow
                  runID
                  runAttempt
                  checkRunID
                  workflowSha
                  workflowRef
                  ref
                  eventName
                }
                data {
                  changedFields {
                    field
                    oldValue
                    newValue
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`

const TEAM_ENVIRONMENTS_QUERY = `
  query TeamEnvironments($team: Slug!, $first: Int!) {
    team(slug: $team) {
      applications(first: $first) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          name
          teamEnvironment {
            environment {
              name
            }
          }
        }
      }
    }
  }
`

const MAX_NAIS_DEPLOYMENT_ENUMERATIONS = 3
const NAIS_DEPLOYMENT_ENUMERATION_RETRY_DELAY_MS = 1000
const NAIS_ACTIVITY_PAGE_SIZE = 100

export async function fetchApplicationUpdatedActivityPage(
  teamSlug: string,
  environmentName: string,
  appName: string,
  after: string | null,
  from: string | null,
): Promise<NaisApplicationUpdatedActivityPage> {
  const client = getNaisClient()

  try {
    const response = await client.request<{
      team: {
        environment: {
          application: {
            activityLog: {
              nodes: Array<
                Omit<NaisApplicationUpdatedActivity, 'changedFields'> & {
                  data: { changedFields: NaisApplicationUpdatedActivity['changedFields'] }
                }
              >
              pageInfo: NaisApplicationUpdatedActivityPage['pageInfo']
            }
          } | null
        } | null
      } | null
    }>(APP_UPDATED_ACTIVITY_QUERY, {
      team: teamSlug,
      env: environmentName,
      app: appName,
      first: NAIS_ACTIVITY_PAGE_SIZE,
      after,
      from,
    })

    const application = response.team?.environment?.application
    if (!application) {
      throw new NaisResourceNotFoundError(`Application not found in Nais: ${teamSlug}/${environmentName}/${appName}`)
    }

    const activityLog = application.activityLog
    return {
      pageInfo: activityLog.pageInfo,
      nodes: activityLog.nodes.map(({ data, ...activity }) => ({
        ...activity,
        changedFields: data.changedFields,
      })),
    }
  } catch (error) {
    if (error instanceof NaisResourceNotFoundError) {
      throw error
    }
    logger.error('❌ Error fetching Nais application activity:', error)
    throw error
  }
}

async function fetchApplicationDeploymentsOnce(
  teamSlug: string,
  environmentName: string,
  appName: string,
  limit: number = 1000,
): Promise<{ deployments: NaisDeployment[]; enumeration: CompleteNaisDeploymentEnumeration }> {
  const client = getNaisClient()

  logger.info('📡 Fetching deployments from Nais API:', {
    team: teamSlug,
    environment: environmentName,
    app: appName,
    limit,
  })

  const allDeployments: NaisDeployment[] = []
  const pages: NaisDeploymentEnumerationPage[] = []
  const requestedCursors = new Set<string>()
  let after: string | undefined
  let pageCount = 0
  let hasMore = true

  try {
    while (hasMore) {
      pageCount++
      logger.info(`📄 Fetching deployments page ${pageCount}${after ? ` (cursor: ${after.substring(0, 20)}...)` : ''}`)

      const response: TeamEnvironmentResponse = await client.request(APP_DEPLOYMENTS_QUERY, {
        team: teamSlug,
        env: environmentName,
        app: appName,
        first: limit,
        after: after,
        last: null,
        before: null,
      })

      if (!response.team?.environment?.application) {
        throw new NaisDeploymentEnumerationError({ status: 'incomplete', reason: 'application_unavailable' })
      }

      const deployments = response.team.environment.application.deployments
      const deploymentsCount = deployments.nodes.length

      logger.info(
        `📦 Received ${deploymentsCount} deployments on page ${pageCount} (total: ${deployments.pageInfo.totalCount})`,
      )

      allDeployments.push(...deployments.nodes)
      pages.push({
        deploymentIds: deployments.nodes.map((deployment) => deployment.id),
        totalCount: deployments.pageInfo.totalCount,
        hasNextPage: deployments.pageInfo.hasNextPage,
        endCursor: deployments.pageInfo.endCursor || null,
      })

      after = deployments.pageInfo.endCursor
      hasMore = deployments.pageInfo.hasNextPage

      if (hasMore) {
        if (!after?.trim()) {
          throw new NaisDeploymentEnumerationError({
            status: 'incomplete',
            reason: 'missing_cursor',
            pageIndex: pageCount - 1,
          })
        }
        if (requestedCursors.has(after)) {
          throw new NaisDeploymentEnumerationError({
            status: 'incomplete',
            reason: 'duplicate_cursor',
            pageIndex: pageCount - 1,
          })
        }
        requestedCursors.add(after)
        logger.info(`  ➡️  More deployments available, fetching next page...`)
      }
    }

    const validation = validateNaisDeploymentEnumeration(pages)
    if (validation.status === 'incomplete') {
      throw new NaisDeploymentEnumerationError(validation)
    }

    logger.info(`✨ Total deployments fetched: ${allDeployments.length} (from ${pageCount} page(s))`)
    return { deployments: allDeployments, enumeration: validation }
  } catch (error) {
    if (isResourceNotFoundError(error)) {
      logger.warn('⚠️  Resource not found in Nais (application may have been removed):', {
        error: (error as Error).message,
        stack_trace: (error as Error).stack,
      })
      throw new NaisResourceNotFoundError((error as Error).message)
    }

    logger.error('❌ Error fetching deployments from Nais:', error)

    if (error instanceof Error && error.message.includes('Unexpected token')) {
      throw new Error(
        'Nais GraphQL API returnerte HTML i stedet for JSON. ' +
          'Sjekk at NAIS_GRAPHQL_URL peker til GraphQL endpoint (typisk /graphql), ' +
          'ikke til playground-siden.',
      )
    }

    throw error
  }
}

export async function fetchApplicationDeployments(
  teamSlug: string,
  environmentName: string,
  appName: string,
  limit: number = 1000,
): Promise<NaisDeployment[]> {
  logger.info('🔍 Verifying Nais deployment history with consecutive complete enumerations', {
    team: teamSlug,
    environment: environmentName,
    app: appName,
  })

  let previous = await fetchApplicationDeploymentsOnce(teamSlug, environmentName, appName, limit)

  for (let enumerationNumber = 2; enumerationNumber <= MAX_NAIS_DEPLOYMENT_ENUMERATIONS; enumerationNumber++) {
    if (enumerationNumber > 2) {
      await new Promise((resolve) => setTimeout(resolve, NAIS_DEPLOYMENT_ENUMERATION_RETRY_DELAY_MS))
    }

    const current = await fetchApplicationDeploymentsOnce(teamSlug, environmentName, appName, limit)
    if (haveSameNaisDeploymentIds(previous.enumeration, current.enumeration)) {
      logger.info('✅ Nais deployment history matched across consecutive complete enumerations', {
        team: teamSlug,
        environment: environmentName,
        app: appName,
        deploymentCount: current.enumeration.totalCount,
        enumerationCount: enumerationNumber,
      })
      return current.deployments
    }

    if (enumerationNumber < MAX_NAIS_DEPLOYMENT_ENUMERATIONS) {
      logger.warn('⚠️ Nais deployment IDs changed between complete enumerations; checking again', {
        team: teamSlug,
        environment: environmentName,
        app: appName,
        previousTotalCount: previous.enumeration.totalCount,
        currentTotalCount: current.enumeration.totalCount,
        enumerationCount: enumerationNumber,
      })
    }
    previous = current
  }

  logger.error('❌ Nais deployment IDs did not stabilize across consecutive complete enumerations:', {
    team: teamSlug,
    environment: environmentName,
    app: appName,
    maxEnumerations: MAX_NAIS_DEPLOYMENT_ENUMERATIONS,
    retryDelayMs: NAIS_DEPLOYMENT_ENUMERATION_RETRY_DELAY_MS,
  })
  throw new NaisDeploymentEnumerationError({ status: 'incomplete', reason: 'deployment_id_set_changed' })
}

export async function fetchNewDeployments(
  teamSlug: string,
  environmentName: string,
  appName: string,
  stopAtDeploymentId: string,
  pageSize: number = 100,
): Promise<{ deployments: NaisDeployment[]; stoppedEarly: boolean }> {
  return runWithOperationStepLogContext(
    {
      operation_step: 'fetch_new_nais_deployments',
      team_slug: teamSlug,
      environment_name: environmentName,
      app_name: appName,
      stop_at_nais_deployment_id: stopAtDeploymentId,
    },
    async () => {
      const client = getNaisClient()
      logger.info('📡 Fetching new deployments incrementally', { page_size: pageSize })

      const newDeployments: NaisDeployment[] = []
      const requestedCursors = new Set<string>()
      let after: string | undefined
      let pageCount = 0
      let hasMore = true
      let stoppedEarly = false

      try {
        while (hasMore) {
          pageCount++
          logger.info('📄 Fetching Nais deployment page', { page_number: pageCount })

          const response: TeamEnvironmentResponse = await client.request(APP_DEPLOYMENTS_QUERY, {
            team: teamSlug,
            env: environmentName,
            app: appName,
            first: pageSize,
            after,
            last: null,
            before: null,
          })

          if (!response.team?.environment?.application) {
            throw new NaisResourceNotFoundError(
              `Application not found in Nais: ${teamSlug}/${environmentName}/${appName}`,
            )
          }

          const deployments = response.team.environment.application.deployments

          for (const deployment of deployments.nodes) {
            if (deployment.id === stopAtDeploymentId) {
              logger.info('🛑 Found known deployment - stopping', {
                page_number: pageCount,
                new_deployment_count: newDeployments.length,
              })
              stoppedEarly = true
              hasMore = false
              break
            }
            newDeployments.push(deployment)
          }

          if (!stoppedEarly) {
            after = deployments.pageInfo.endCursor
            hasMore = deployments.pageInfo.hasNextPage
            if (hasMore) {
              if (!after?.trim() || requestedCursors.has(after)) {
                throw new Error('Nais incremental deployment pagination did not advance')
              }
              requestedCursors.add(after)
            }
          }
        }

        logger.info('✨ Finished fetching new Nais deployments', {
          new_deployment_count: newDeployments.length,
          page_count: pageCount,
          stopped_early: stoppedEarly,
        })
        return { deployments: newDeployments, stoppedEarly }
      } catch (error) {
        if (isResourceNotFoundError(error)) {
          logger.warn('⚠️  Resource not found in Nais (application may have been removed):', {
            error: (error as Error).message,
            stack_trace: (error as Error).stack,
          })
          throw new NaisResourceNotFoundError((error as Error).message)
        }
        logger.error('❌ Error fetching new deployments from Nais:', error)
        throw error
      }
    },
  )
}

export async function discoverTeamApplications(teamSlug: string): Promise<{
  environments: Map<string, string[]>
}> {
  const client = getNaisClient()

  logger.info('🔍 Discovering applications for team:', { teamSlug })

  try {
    const allApps: ApplicationWithEnv[] = []
    let after: string | undefined
    let hasMore = true

    while (hasMore) {
      const response: TeamApplicationsResponse = await client.request(TEAM_ENVIRONMENTS_QUERY, {
        team: teamSlug,
        first: 1000,
        after: after,
      })

      if (!response.team?.applications) {
        logger.warn('⚠️  No applications found for team')
        break
      }

      allApps.push(...response.team.applications.nodes)
      after = response.team.applications.pageInfo.endCursor
      hasMore = response.team.applications.pageInfo.hasNextPage
    }

    const environments = new Map<string, string[]>()

    for (const app of allApps) {
      const envName = app.teamEnvironment.environment.name
      const existing = environments.get(envName) || []
      existing.push(app.name)
      environments.set(envName, existing)
    }

    for (const [envName, appNames] of environments.entries()) {
      logger.info(`  📁 ${envName}: ${appNames.length} applications`)
    }

    logger.info(`✨ Found ${environments.size} environments with ${allApps.length} total applications`)
    return { environments }
  } catch (error) {
    logger.error('❌ Error discovering applications:', error)
    throw error
  }
}

export async function getApplicationInfo(
  teamSlug: string,
  environmentName: string,
  appName: string,
): Promise<{
  name: string
  team: string
  environment: string
  repository: string | null
} | null> {
  const client = getNaisClient()

  try {
    const response: TeamEnvironmentResponse = await client.request(APP_DEPLOYMENTS_QUERY, {
      team: teamSlug,
      env: environmentName,
      app: appName,
      first: 1,
      after: null,
      last: null,
      before: null,
    })

    const app = response.team?.environment?.application
    if (!app) {
      return null
    }

    return {
      name: app.name,
      team: app.team.slug,
      environment: app.teamEnvironment.environment.name,
      repository: app.deployments.nodes[0]?.repository || null,
    }
  } catch (error) {
    logger.error('❌ Error fetching application info:', error)
    return null
  }
}

const TEAMS_AND_APPLICATIONS_QUERY = `
  query TeamsAndApplications(
    $teamsFirst: Int!
    $teamsAfter: Cursor
    $appsFirst: Int!
  ) {
    teams(first: $teamsFirst, after: $teamsAfter) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        slug
        applications(first: $appsFirst) {
          nodes {
            name
            teamEnvironment {
              environment {
                name
              }
            }
          }
        }
      }
    }
  }
`

interface TeamWithApps {
  slug: string
  applications: {
    nodes: Array<{
      name: string
      teamEnvironment: {
        environment: {
          name: string
        }
      }
    }>
  }
}

interface TeamsAndApplicationsResponse {
  teams: {
    pageInfo: {
      hasNextPage: boolean
      endCursor: string | null
    }
    nodes: TeamWithApps[]
  }
}

export async function fetchAllTeamsAndApplications(): Promise<
  Array<{
    teamSlug: string
    appName: string
    environmentName: string
  }>
> {
  const client = getNaisClient()
  logger.info('🔍 Fetching all teams and applications for search')

  try {
    const allResults: Array<{ teamSlug: string; appName: string; environmentName: string }> = []
    let after: string | null = null
    let hasMore = true

    while (hasMore) {
      const response: TeamsAndApplicationsResponse = await client.request(TEAMS_AND_APPLICATIONS_QUERY, {
        teamsFirst: 100, // Fetch 100 teams at a time
        teamsAfter: after,
        appsFirst: 1000, // Fetch up to 1000 apps per team
      })

      if (!response.teams?.nodes) {
        break
      }

      for (const team of response.teams.nodes) {
        for (const app of team.applications.nodes) {
          allResults.push({
            teamSlug: team.slug,
            appName: app.name,
            environmentName: app.teamEnvironment.environment.name,
          })
        }
      }

      after = response.teams.pageInfo.endCursor
      hasMore = response.teams.pageInfo.hasNextPage

      logger.info(`  📦 Processed ${response.teams.nodes.length} teams, total results: ${allResults.length}`)
    }

    logger.info(`✨ Found ${allResults.length} team+app combinations`)
    return allResults
  } catch (error) {
    logger.error('❌ Error fetching teams and applications:', error)
    throw error
  }
}
