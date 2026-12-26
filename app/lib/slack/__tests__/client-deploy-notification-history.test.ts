import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('~/db/boards.server', () => ({ getActiveBoardsWithKeywordsForDevTeam: vi.fn() }))
vi.mock('~/db/deployments/home.server', () => ({
  getDevTeamAppsWithIssues: vi.fn(),
  getUnmappedContributors: vi.fn(),
  resolveDevTeamScope: vi.fn(),
}))

const claimDeploymentForDeployNotifyMock = vi.fn()
const getDeploymentsNeedingDeployNotifyMock = vi.fn()
const getPreviousDeploymentForDiffMock = vi.fn().mockResolvedValue(null)

vi.mock('~/db/deployments.server', () => ({
  claimDeploymentForDeployNotify: claimDeploymentForDeployNotifyMock,
  claimDeploymentForSlackNotification: vi.fn(),
  getDeploymentsNeedingDeployNotify: getDeploymentsNeedingDeployNotifyMock,
  getPersonalDeploymentsMissingGoalLinks: vi.fn(),
  getPreviousDeploymentForDiff: getPreviousDeploymentForDiffMock,
}))

vi.mock('~/db/role-assignments.server', () => ({ getUserDevTeamsByRole: vi.fn() }))

const createSlackNotificationMock = vi.fn()
const recordSlackDeployNotificationFailureMock = vi.fn()

vi.mock('~/db/slack-deploy-notification-failures.server', () => ({
  recordSlackDeployNotificationFailure: recordSlackDeployNotificationFailureMock,
}))

vi.mock('~/db/slack-notifications.server', () => ({
  createSlackNotification: createSlackNotificationMock,
  getSlackNotificationByMessage: vi.fn(),
  logSlackInteraction: vi.fn(),
  updateSlackNotification: vi.fn(),
}))

vi.mock('~/db/user-github-lookups.server', () => ({
  getUserBySlackMemberId: vi.fn(),
  getGithubUserLookups: vi.fn().mockResolvedValue(new Map()),
}))

const loggerErrorMock = vi.fn()
const loggerInfoMock = vi.fn()
const logSyncJobMessageMock = vi.fn().mockResolvedValue(undefined)

vi.mock('~/db/sync-jobs.server', () => ({ logSyncJobMessage: logSyncJobMessageMock }))
vi.mock('winston', async (importOriginal) => {
  const { default: winston } = await importOriginal<{ default: typeof import('winston') }>()
  return {
    default: {
      ...winston,
      createLogger: () => ({ info: loggerInfoMock, error: loggerErrorMock, warn: vi.fn(), debug: vi.fn() }),
    },
  }
})

const postMessageMock = vi.fn()
const chatDeleteMock = vi.fn()

vi.mock('@slack/bolt', () => ({
  App: vi.fn().mockImplementation(function MockApp() {
    return {
      client: { chat: { postMessage: postMessageMock, delete: chatDeleteMock } },
      start: vi.fn(),
      stop: vi.fn(),
      action: vi.fn(),
      event: vi.fn(),
    }
  }),
  LogLevel: { DEBUG: 'debug', INFO: 'info' },
}))

function buildDeployment(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    monitored_app_id: 10,
    commit_sha: 'abc1234def5678901234567890abcdef1234567',
    deployer_username: 'glad-fjord',
    github_pr_number: null,
    github_pr_url: null,
    github_pr_data: null,
    four_eyes_status: 'implicitly_approved',
    title: 'Deploy pensjon-pen',
    branch_name: 'main',
    slack_deploy_message_ts: null,
    team_slug: 'pensjondeployer',
    environment_name: 'prod-fss',
    app_name: 'pensjon-pen',
    repository_id: null,
    github_repo: null,
    repository_code_delivery_id: null,
    slack_deploy_channel_id: 'C0DEPLOY123',
    slack_deploy_notify_enabled: true,
    ...overrides,
  }
}

describe('sendPendingDeployNotifications', () => {
  beforeEach(() => {
    vi.resetModules()
    postMessageMock.mockReset()
    chatDeleteMock.mockReset()
    claimDeploymentForDeployNotifyMock.mockReset()
    getDeploymentsNeedingDeployNotifyMock.mockReset()
    getPreviousDeploymentForDiffMock.mockReset()
    getPreviousDeploymentForDiffMock.mockResolvedValue(null)
    createSlackNotificationMock.mockReset()
    recordSlackDeployNotificationFailureMock.mockReset()
    loggerErrorMock.mockReset()
    loggerInfoMock.mockReset()
    logSyncJobMessageMock.mockClear()
    process.env.SLACK_BOT_TOKEN = 'xoxb-test'
    process.env.SLACK_APP_TOKEN = 'xapp-test'
  })

  afterEach(() => {
    delete process.env.SLACK_BOT_TOKEN
    delete process.env.SLACK_APP_TOKEN
  })

  async function getClientModule() {
    return import('../client.server')
  }

  it('records a deploy notification in Slack notification history so it appears in the message log', async () => {
    const deployment = buildDeployment()
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(deployment)

    const { sendPendingDeployNotifications } = await getClientModule()
    const { runWithJobContext } = await import('~/lib/logger.server')

    const sentCount = await runWithJobContext(42, 'nais_sync', deployment.monitored_app_id, false, () =>
      sendPendingDeployNotifications('https://nda.ansatt.nav.no'),
    )

    expect(sentCount).toBe(1)
    expect(recordSlackDeployNotificationFailureMock).not.toHaveBeenCalled()
    expect(createSlackNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        deploymentId: deployment.id,
        channelId: 'C0DEPLOY123',
        messageTs: '1234.5678',
        notificationType: 'deploy',
      }),
    )
    expect(loggerInfoMock).toHaveBeenCalledWith(
      'Deploy notification sent',
      expect.objectContaining({ log_type: 'slack_deploy_notification', deployment_id: deployment.id, job_id: 42 }),
    )
    expect(logSyncJobMessageMock).toHaveBeenCalledWith(
      42,
      'info',
      'Deploy notification sent',
      expect.objectContaining({ log_type: 'slack_deploy_notification', deployment_id: deployment.id }),
    )
  })

  it('logs the deployment, repository, delivery and Slack error when posting the notification fails', async () => {
    const deployment = buildDeployment({
      id: 42501,
      team_slug: 'pensjonselvbetjening',
      environment_name: 'prod-gcp',
      app_name: 'alderspensjon-endringssoknad-backend',
      repository_id: 42,
      github_repo: 'navikt/alderspensjon-endringssoknad',
      repository_code_delivery_id: 51,
      github_pr_number: 17,
    })
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    const error = Object.assign(new Error('An API error occurred: channel_not_found'), {
      code: 'slack_webapi_platform_error',
      data: { error: 'channel_not_found', response_metadata: { messages: ['not logged'] } },
    })
    postMessageMock.mockRejectedValue(error)

    const { sendPendingDeployNotifications } = await getClientModule()

    expect(await sendPendingDeployNotifications('https://nda.ansatt.nav.no/')).toBe(0)
    expect(claimDeploymentForDeployNotifyMock).not.toHaveBeenCalled()
    expect(recordSlackDeployNotificationFailureMock).toHaveBeenCalledWith(
      deployment.id,
      deployment.slack_deploy_channel_id,
      'channel_not_found',
    )
    expect(loggerErrorMock).toHaveBeenCalledWith('Failed to send deploy notification', {
      trace_id: undefined,
      log_type: 'slack_deploy_notification',
      deployment_id: 42501,
      deployment_url:
        'https://nda.ansatt.nav.no/team/pensjonselvbetjening/env/prod-gcp/app/alderspensjon-endringssoknad-backend/deployments/42501',
      app_id: deployment.monitored_app_id,
      app_name: deployment.app_name,
      team_slug: deployment.team_slug,
      environment_name: deployment.environment_name,
      repository_id: 42,
      github_repo: 'navikt/alderspensjon-endringssoknad',
      repository_code_delivery_id: 51,
      commit_sha: deployment.commit_sha,
      pr_number: 17,
      four_eyes_status: deployment.four_eyes_status,
      slack_channel_id: deployment.slack_deploy_channel_id,
      slack_error_code: 'channel_not_found',
      error: error.message,
      stack_trace: error.stack,
    })
    expect(loggerInfoMock).toHaveBeenCalledWith(
      'Outgoing HTTP request',
      expect.objectContaining({
        log_type: 'outgoing_http',
        area: 'slack',
        deployment_id: 42501,
        github_repo: 'navikt/alderspensjon-endringssoknad',
        repository_code_delivery_id: 51,
        error: error.message,
      }),
    )
    const [, httpLog] = loggerInfoMock.mock.calls.find(([message]) => message === 'Outgoing HTTP request') ?? []
    expect(httpLog).not.toHaveProperty('slack_error_code')
  })

  it('isolates deployment context per notification and excludes it from the batch summary', async () => {
    const first = buildDeployment({ id: 1, github_repo: 'navikt/first', repository_code_delivery_id: 51 })
    const second = buildDeployment({ id: 2, github_repo: 'navikt/second', repository_code_delivery_id: 52 })
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([first, second])
    postMessageMock.mockResolvedValueOnce({ ts: '1234.5678' }).mockResolvedValueOnce({ ts: '1234.5679' })
    claimDeploymentForDeployNotifyMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second)

    const { sendPendingDeployNotifications } = await getClientModule()

    expect(await sendPendingDeployNotifications('https://nda.ansatt.nav.no')).toBe(2)
    const httpLogs = loggerInfoMock.mock.calls.filter(([message]) => message === 'Outgoing HTTP request')
    expect(httpLogs.map(([, details]) => details)).toEqual([
      expect.objectContaining({ deployment_id: 1, github_repo: 'navikt/first', repository_code_delivery_id: 51 }),
      expect.objectContaining({ deployment_id: 2, github_repo: 'navikt/second', repository_code_delivery_id: 52 }),
    ])
    expect(loggerInfoMock).toHaveBeenLastCalledWith('📬 Sent 2 deploy notifications', { trace_id: undefined })
  })

  it('does not fail the notification when recording history throws', async () => {
    const deployment = buildDeployment()
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(deployment)
    createSlackNotificationMock.mockRejectedValue(new Error('db unavailable'))

    const { sendPendingDeployNotifications } = await getClientModule()

    const sentCount = await sendPendingDeployNotifications('https://nda.ansatt.nav.no')

    expect(sentCount).toBe(1)
    expect(loggerErrorMock).toHaveBeenCalled()
  })

  it('does not record history when another process already claimed the deployment', async () => {
    const deployment = buildDeployment()
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(null)

    const { sendPendingDeployNotifications } = await getClientModule()

    const sentCount = await sendPendingDeployNotifications('https://nda.ansatt.nav.no')

    expect(sentCount).toBe(0)
    expect(createSlackNotificationMock).not.toHaveBeenCalled()
    expect(chatDeleteMock).toHaveBeenCalled()
  })

  it('links to a compare URL when a previous deployment is found for a direct_push deploy', async () => {
    const deployment = buildDeployment({
      monitored_app_id: 10,
      detected_github_owner: 'navikt',
      detected_github_repo_name: 'pensjon-pen',
    })
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    getPreviousDeploymentForDiffMock.mockResolvedValue({ commit_sha: 'prev1230def567890123456789012345678901234' })
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(deployment)

    const { sendPendingDeployNotifications } = await getClientModule()

    await sendPendingDeployNotifications('https://nda.ansatt.nav.no')

    const blocks = JSON.stringify(postMessageMock.mock.calls[0][0].blocks)
    expect(blocks).toContain(
      'https://github.com/navikt/pensjon-pen/compare/prev1230def567890123456789012345678901234...abc1234def5678901234567890abcdef1234567',
    )
  })

  it('links to a commit URL when no previous deployment is found for a direct_push deploy', async () => {
    const deployment = buildDeployment({
      monitored_app_id: 10,
      detected_github_owner: 'navikt',
      detected_github_repo_name: 'pensjon-pen',
    })
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    getPreviousDeploymentForDiffMock.mockResolvedValue(null)
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(deployment)

    const { sendPendingDeployNotifications } = await getClientModule()

    await sendPendingDeployNotifications('https://nda.ansatt.nav.no')

    const blocks = JSON.stringify(postMessageMock.mock.calls[0][0].blocks)
    expect(blocks).toContain('https://github.com/navikt/pensjon-pen/commit/abc1234def5678901234567890abcdef1234567')
  })

  it('falls back to a commit URL and logs when resolving the previous deployment throws', async () => {
    const deployment = buildDeployment({
      monitored_app_id: 10,
      detected_github_owner: 'navikt',
      detected_github_repo_name: 'pensjon-pen',
    })
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    getPreviousDeploymentForDiffMock.mockRejectedValue(new Error('db unavailable'))
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(deployment)

    const { sendPendingDeployNotifications } = await getClientModule()

    await sendPendingDeployNotifications('https://nda.ansatt.nav.no')

    const blocks = JSON.stringify(postMessageMock.mock.calls[0][0].blocks)
    expect(blocks).toContain('https://github.com/navikt/pensjon-pen/commit/abc1234def5678901234567890abcdef1234567')
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'Failed to resolve previous deployment for GitHub link',
      expect.objectContaining({ deployment_id: deployment.id, error: 'db unavailable' }),
    )
  })

  it('omits the GitHub link when commit_sha is not a valid commit SHA (e.g. a ref)', async () => {
    const deployment = buildDeployment({
      commit_sha: 'refs/heads/main',
      monitored_app_id: 10,
      detected_github_owner: 'navikt',
      detected_github_repo_name: 'pensjon-pen',
    })
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(deployment)

    const { sendPendingDeployNotifications } = await getClientModule()

    await sendPendingDeployNotifications('https://nda.ansatt.nav.no')

    expect(getPreviousDeploymentForDiffMock).not.toHaveBeenCalled()
    const blocks = JSON.stringify(postMessageMock.mock.calls[0][0].blocks)
    expect(blocks).not.toContain('github.com')
  })

  it('falls back to a commit URL when the previous deployment has an invalid commit SHA', async () => {
    const deployment = buildDeployment({
      monitored_app_id: 10,
      detected_github_owner: 'navikt',
      detected_github_repo_name: 'pensjon-pen',
    })
    getDeploymentsNeedingDeployNotifyMock.mockResolvedValue([deployment])
    getPreviousDeploymentForDiffMock.mockResolvedValue({ commit_sha: 'refs/heads/main' })
    postMessageMock.mockResolvedValue({ ts: '1234.5678' })
    claimDeploymentForDeployNotifyMock.mockResolvedValue(deployment)

    const { sendPendingDeployNotifications } = await getClientModule()

    await sendPendingDeployNotifications('https://nda.ansatt.nav.no')

    const blocks = JSON.stringify(postMessageMock.mock.calls[0][0].blocks)
    expect(blocks).toContain('https://github.com/navikt/pensjon-pen/commit/abc1234def5678901234567890abcdef1234567')
  })
})
