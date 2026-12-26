import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toDateString } from '~/lib/date-utils'

const {
  mockRequireUser,
  mockRequireAppAdminAccess,
  mockGetSlackDeployChannelCheck,
  mockCanAccessAppAdmin,
  mockGetMonitoredApplicationById,
  mockUpdateMonitoredApplication,
  mockRecordAppConfigAuditLog,
  mockGetEffectiveAuditStartYear,
  mockCheckAuditReadiness,
  mockHasActiveReportForPeriod,
  mockCreateReportJob,
  mockProcessReportJobAsync,
  mockGetRepositoryAuditReportData,
  mockTransactionClientQuery,
} = vi.hoisted(() => ({
  mockRequireUser: vi.fn(),
  mockRequireAppAdminAccess: vi.fn(),
  mockGetSlackDeployChannelCheck: vi.fn(),
  mockCanAccessAppAdmin: vi.fn(),
  mockGetMonitoredApplicationById: vi.fn(),
  mockUpdateMonitoredApplication: vi.fn(),
  mockRecordAppConfigAuditLog: vi.fn(),
  mockGetEffectiveAuditStartYear: vi.fn(),
  mockCheckAuditReadiness: vi.fn(),
  mockHasActiveReportForPeriod: vi.fn(),
  mockCreateReportJob: vi.fn(),
  mockProcessReportJobAsync: vi.fn(),
  mockGetRepositoryAuditReportData: vi.fn(),
  mockTransactionClientQuery: vi.fn(),
}))

vi.mock('~/lib/auth.server', () => ({ requireUser: mockRequireUser }))
vi.mock('~/db/audit-reports/repository-data.server', () => ({
  getRepositoryAuditReportData: mockGetRepositoryAuditReportData,
}))

vi.mock('~/lib/authorization.server', () => ({
  canAccessAppAdmin: mockCanAccessAppAdmin,
  requireAppAdminAccess: mockRequireAppAdminAccess,
}))
vi.mock('~/lib/slack/deploy-channel.server', () => ({ getSlackDeployChannelCheck: mockGetSlackDeployChannelCheck }))

vi.mock('~/db/app-settings.server', () => ({
  recordAppConfigAuditLog: mockRecordAppConfigAuditLog,
}))

vi.mock('~/db/audit-reports.server', () => ({
  archiveAuditReport: vi.fn(),
  checkAuditReadiness: mockCheckAuditReadiness,
  hasActiveReportForPeriod: mockHasActiveReportForPeriod,
  restoreAuditReport: vi.fn(),
}))

vi.mock('~/db/connection.server', () => ({
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => fn({ query: mockTransactionClientQuery }),
}))

vi.mock('~/db/monitored-applications.server', () => ({
  getMonitoredApplicationById: mockGetMonitoredApplicationById,
  getMonitoredApplicationByIdentity: vi.fn(),
  updateMonitoredApplication: mockUpdateMonitoredApplication,
}))

vi.mock('~/db/repositories.server', () => ({
  getEffectiveAuditStartYear: mockGetEffectiveAuditStartYear,
}))

vi.mock('~/db/report-jobs.server', () => ({
  createReportJob: mockCreateReportJob,
  isStaleJob: vi.fn(),
  ReportJobModelConflictError: class extends Error {},
}))

vi.mock('~/db/sync-jobs.server', () => ({
  acquireSyncLock: vi.fn(),
  cancelSyncJob: vi.fn(),
  forceReleaseSyncJob: vi.fn(),
  getLatestSyncJob: vi.fn(),
  getSyncJobById: vi.fn(),
  getSyncJobOptions: vi.fn(),
  heartbeatSyncJob: vi.fn(),
  releaseSyncLock: vi.fn(),
  SYNC_INTERVAL_MS: 60_000,
  updateSyncJobProgress: vi.fn(),
}))

vi.mock('~/db/user-github-lookups.server', () => ({ getGithubUserLookups: vi.fn() }))

vi.mock('~/lib/logger.server', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  runWithJobContext: vi.fn(),
}))

vi.mock('~/lib/report-job-processor.server', () => ({ processReportJobAsync: mockProcessReportJobAsync }))
vi.mock('~/lib/user-display', () => ({ serializeUserLookups: vi.fn() }))
vi.mock('~/lib/verification', () => ({ fetchVerificationDataForAllDeployments: vi.fn() }))
vi.mock('~/lib/verification/compute-diffs.server', () => ({ computeVerificationDiffs: vi.fn() }))

function buildFormData(fields: Record<string, string>): FormData {
  const formData = new FormData()
  for (const [key, value] of Object.entries(fields)) {
    formData.set(key, value)
  }
  return formData
}

function buildRequest(fields: Record<string, string>): Request {
  return {
    formData: async () => buildFormData(fields),
  } as unknown as Request
}

describe('admin actions - Slack config toggles', () => {
  it('refreshes only the saved channel of the app the user can administer', async () => {
    const app = { id: 42, slack_deploy_notify_enabled: true, slack_deploy_channel_id: 'C01234567' }
    const params = { team: 'proaktiv', env: 'prod-gcp', app: 'vise-api' }
    mockRequireAppAdminAccess.mockResolvedValue({ app })
    mockGetSlackDeployChannelCheck.mockResolvedValue({ status: 'member', checkedAt: '2026-12-26T14:11:00Z' })
    const action = await getAction()
    const request = buildRequest({
      action: 'check_slack_deploy_channel',
      app_id: '999',
      slack_deploy_channel_id: 'C99999999',
    })

    expect(await action({ request, params })).toEqual({
      slackChannelCheck: { status: 'member', checkedAt: '2026-12-26T14:11:00Z' },
    })
    expect(mockRequireAppAdminAccess).toHaveBeenCalledWith(request, params)
    expect(mockGetSlackDeployChannelCheck).toHaveBeenCalledWith(app, true)
  })

  it.each([
    ['#ny-kanal', false],
    ['#gammel-kanal', true],
    ['G01234567', true],
  ])('accepts a channel ID or the unchanged legacy channel, but not a new name (%s)', async (channel, accepted) => {
    mockGetMonitoredApplicationById.mockResolvedValue({
      slack_deploy_notify_enabled: true,
      slack_deploy_channel_id: '#gammel-kanal',
    })
    const action = await getAction()
    const result = await action({
      request: buildRequest({
        action: 'update_slack_deploy_config',
        app_id: '42',
        slack_deploy_notify_enabled: 'true',
        slack_deploy_channel_id: channel,
      }),
      params: {},
    })
    if (accepted) {
      expect(result).toEqual({ success: 'Deployment-varsler oppdatert!' })
      expect(mockUpdateMonitoredApplication).toHaveBeenCalled()
    } else {
      expect(result).toEqual({ error: expect.stringContaining('kanal-ID') })
      expect(mockUpdateMonitoredApplication).not.toHaveBeenCalled()
    }
  })

  beforeEach(() => {
    vi.resetModules()
    mockRequireUser.mockReset()
    mockRequireAppAdminAccess.mockReset()
    mockGetSlackDeployChannelCheck.mockReset()
    mockCanAccessAppAdmin.mockReset()
    mockGetMonitoredApplicationById.mockReset()
    mockUpdateMonitoredApplication.mockReset()
    mockRecordAppConfigAuditLog.mockReset()
    mockTransactionClientQuery.mockReset().mockResolvedValue({ rows: [] })
    mockRequireUser.mockResolvedValue({ navIdent: 'Z990001', name: 'Glad Fjord', role: 'admin', isActualAdmin: true })
    mockCanAccessAppAdmin.mockResolvedValue(true)
    mockUpdateMonitoredApplication.mockResolvedValue(undefined)
  })

  async function getAction() {
    const mod = await import('../$team.env.$env.app.$app.admin.actions.server')
    return mod.action
  }

  it('records an audit log entry when approval notifications are toggled on', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({
      slack_notifications_enabled: false,
      slack_channel_id: null,
    })
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'update_slack_config',
        app_id: '42',
        slack_notifications_enabled: 'true',
        slack_channel_id: 'C0123456',
      }),
      params: {},
    })

    expect(result).toEqual({ success: 'Slack-innstillinger oppdatert!' })
    expect(mockRecordAppConfigAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        monitoredAppId: 42,
        settingKey: 'slack_notifications_enabled',
        oldValue: { enabled: false, channel_id: null },
        newValue: { enabled: true, channel_id: 'C0123456' },
        changedByNavIdent: 'Z990001',
        changedByName: 'Glad Fjord',
      }),
      expect.anything(),
    )
  })

  it('records an audit log entry when deploy notifications are toggled off', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({
      slack_deploy_notify_enabled: true,
      slack_deploy_channel_id: 'C0DEPLOY1',
    })
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'update_slack_deploy_config',
        app_id: '42',
        slack_deploy_notify_enabled: 'false',
        slack_deploy_channel_id: 'C0DEPLOY1',
      }),
      params: {},
    })

    expect(result).toEqual({ success: 'Deployment-varsler oppdatert!' })
    expect(mockRecordAppConfigAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        monitoredAppId: 42,
        settingKey: 'slack_deploy_notify_enabled',
        oldValue: { enabled: true, channel_id: 'C0DEPLOY1' },
        newValue: { enabled: false, channel_id: 'C0DEPLOY1' },
      }),
      expect.anything(),
    )
  })

  it('does not record an audit log entry when nothing changed', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({
      slack_notifications_enabled: true,
      slack_channel_id: 'C0123456',
    })
    const action = await getAction()

    await action({
      request: buildRequest({
        action: 'update_slack_config',
        app_id: '42',
        slack_notifications_enabled: 'true',
        slack_channel_id: 'C0123456',
      }),
      params: {},
    })

    expect(mockRecordAppConfigAuditLog).not.toHaveBeenCalled()
  })

  it('records an audit log entry when only the channel changes and the enabled flag is unchanged', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({
      slack_notifications_enabled: true,
      slack_channel_id: 'C0123456',
    })
    const action = await getAction()

    await action({
      request: buildRequest({
        action: 'update_slack_config',
        app_id: '42',
        slack_notifications_enabled: 'true',
        slack_channel_id: 'C0999999',
      }),
      params: {},
    })

    expect(mockRecordAppConfigAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        oldValue: { enabled: true, channel_id: 'C0123456' },
        newValue: { enabled: true, channel_id: 'C0999999' },
      }),
      expect.anything(),
    )
  })

  it('does not update the retired Nais Apply setting', async () => {
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'update_nais_apply_setting',
        app_id: '42',
        nais_apply_enabled: 'false',
      }),
      params: {},
    })

    expect(result).toBeNull()
    expect(mockUpdateMonitoredApplication).not.toHaveBeenCalled()
    expect(mockRecordAppConfigAuditLog).not.toHaveBeenCalled()
  })

  it('returns an error and does not update or log when the app is not found (approval config)', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue(null)
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'update_slack_config',
        app_id: '42',
        slack_notifications_enabled: 'true',
        slack_channel_id: 'C0123456',
      }),
      params: {},
    })

    expect(result).toEqual({ error: 'Fant ikke applikasjonen' })
    expect(mockUpdateMonitoredApplication).not.toHaveBeenCalled()
    expect(mockRecordAppConfigAuditLog).not.toHaveBeenCalled()
  })

  it('returns an error and does not update or log when the app is not found (deploy config)', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue(null)
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'update_slack_deploy_config',
        app_id: '42',
        slack_deploy_notify_enabled: 'true',
        slack_deploy_channel_id: 'C0DEPLOY1',
      }),
      params: {},
    })

    expect(result).toEqual({ error: 'Fant ikke applikasjonen' })
    expect(mockUpdateMonitoredApplication).not.toHaveBeenCalled()
    expect(mockRecordAppConfigAuditLog).not.toHaveBeenCalled()
  })

  it('records an audit log entry when the reminder Slack channel is changed', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({
      reminder_enabled: true,
      reminder_channel_id: 'C0OLDCHAN',
    })
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'update_reminder_config',
        app_id: '42',
        reminder_enabled: 'true',
        reminder_channel_id: 'C0NEWCHAN',
        reminder_time: '09:00',
      }),
      params: {},
    })

    expect(result).toEqual({ success: 'Purre-innstillinger oppdatert!' })
    expect(mockRecordAppConfigAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        monitoredAppId: 42,
        settingKey: 'reminder_enabled',
        oldValue: { enabled: true, channel_id: 'C0OLDCHAN' },
        newValue: { enabled: true, channel_id: 'C0NEWCHAN' },
      }),
      expect.anything(),
    )
    expect(mockUpdateMonitoredApplication).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ reminder_time: '09:00' }),
      expect.anything(),
    )
  })

  it('rejects an invalid reminder Slack channel format', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({
      reminder_enabled: false,
      reminder_channel_id: null,
    })
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'update_reminder_config',
        app_id: '42',
        reminder_enabled: 'true',
        reminder_channel_id: 'not a channel!',
        reminder_time: '09:00',
      }),
      params: {},
    })

    expect(result).toEqual({
      error: 'Ugyldig kanal-format. Bruk kanal-ID (C01234567) eller kanalnavn (#kanal-navn)',
    })
    expect(mockUpdateMonitoredApplication).not.toHaveBeenCalled()
    expect(mockRecordAppConfigAuditLog).not.toHaveBeenCalled()
  })
})

describe('admin actions - audit report scope validation', () => {
  beforeEach(() => {
    vi.resetModules()
    mockRequireUser.mockReset()
    mockCanAccessAppAdmin.mockReset()
    mockGetMonitoredApplicationById.mockReset()
    mockGetEffectiveAuditStartYear.mockReset()
    mockCheckAuditReadiness.mockReset()
    mockHasActiveReportForPeriod.mockReset()
    mockCreateReportJob.mockReset()
    mockProcessReportJobAsync.mockReset()
    mockProcessReportJobAsync.mockResolvedValue(undefined)
    mockRequireUser.mockResolvedValue({ navIdent: 'Z990001', name: 'Glad Fjord', role: 'admin', isActualAdmin: true })
    mockCanAccessAppAdmin.mockResolvedValue(true)
    mockGetMonitoredApplicationById.mockResolvedValue({ id: 42, environment_name: 'prod-gcp' })
    mockGetEffectiveAuditStartYear.mockResolvedValue(2024)
  })

  async function getAction() {
    const mod = await import('../$team.env.$env.app.$app.admin.actions.server')
    return mod.action
  }

  it('rejects check_readiness when periodStart is after periodEnd', async () => {
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'check_readiness',
        app_id: '42',
        period_type: 'custom',
        period_start: '2026-06-01',
        period_end: '2026-01-01',
      }),
      params: {},
    })

    expect(result).toEqual({ error: 'Ugyldig periode: fra-dato kan ikke være etter til-dato' })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
  })

  it('rejects check_readiness for a non-production app environment', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({ id: 42, environment_name: 'dev-gcp' })
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'check_readiness',
        app_id: '42',
        period_type: 'yearly',
        period_start: '2026-01-01',
        period_end: '2026-12-31',
      }),
      params: {},
    })

    expect(result).toEqual({
      error: 'Leveranserapporter kan kun genereres for produksjonsmiljøer (prod-fss, prod-gcp)',
    })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
  })

  it('rejects check_readiness for a period before the effective audit start year', async () => {
    mockGetEffectiveAuditStartYear.mockResolvedValue(2026)
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'check_readiness',
        app_id: '42',
        period_type: 'yearly',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
      }),
      params: {},
    })

    expect(result).toEqual({ error: 'Perioden starter før appens revisjonsstartår (2026)' })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
  })

  it('allows check_readiness for a valid production period within the audit start year', async () => {
    mockCheckAuditReadiness.mockResolvedValue({
      is_ready: true,
      no_deployments: true,
      total_deployments: 0,
      approved_count: 0,
      legacy_count: 0,
      unverifiable_count: 0,
      pending_count: 0,
      pending_deployments: [],
      unverifiable_deployments: [],
      missing_approver_count: 0,
      missing_approver_deployments: [],
      manual_trigger_count: 0,
    })
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'check_readiness',
        app_id: '42',
        period_type: 'yearly',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
      }),
      params: {},
    })

    expect(mockCheckAuditReadiness).toHaveBeenCalledWith(42, expect.any(Date), expect.any(Date))
    expect(result).toMatchObject({ readiness: expect.objectContaining({ is_ready: true, no_deployments: true }) })
  })

  it('checks repository readiness without invoking application readiness', async () => {
    const readiness = { isReady: true, noDeployments: true, totalDeployments: 0, deployments: [] }
    mockGetRepositoryAuditReportData.mockResolvedValue({ readiness })
    const action = await getAction()
    const result = await action({
      request: buildRequest({
        action: 'check_readiness',
        app_id: '42',
        assessment_model: 'repository',
        period_type: 'yearly',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
      }),
      params: {},
    })
    expect(result).toMatchObject({ repositoryReadiness: readiness, readinessAssessmentModel: 'repository' })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
  })

  it.each([true, false])('only starts a repository job when repository readiness is %s', async (isReady) => {
    mockGetRepositoryAuditReportData.mockResolvedValue({
      readiness: { isReady, noDeployments: false, totalDeployments: 1, deployments: [] },
    })
    mockHasActiveReportForPeriod.mockResolvedValue(false)
    mockCreateReportJob.mockResolvedValue({ created: true, jobId: 'repository-job', status: 'pending' })
    const action = await getAction()
    const result = await action({
      request: buildRequest({
        action: 'generate_report',
        app_id: '42',
        assessment_model: 'repository',
        period_type: 'yearly',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
      }),
      params: {},
    })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
    if (isReady) {
      expect(result).toEqual({ jobStarted: 'repository-job', jobAssessmentModel: 'repository' })
      expect(mockHasActiveReportForPeriod).toHaveBeenCalledWith(
        42,
        'yearly',
        expect.any(Date),
        expect.any(Date),
        'repository',
      )
      expect(mockCreateReportJob).toHaveBeenCalledWith(
        42,
        2025,
        'yearly',
        '2025',
        expect.any(Date),
        expect.any(Date),
        'repository',
      )
      expect(mockProcessReportJobAsync).toHaveBeenCalledWith(expect.objectContaining({ assessmentModel: 'repository' }))
    } else {
      expect(result).toMatchObject({ error: expect.stringContaining('repositorygrunnlaget') })
      expect(mockCreateReportJob).not.toHaveBeenCalled()
    }
  })

  it('rejects an unsupported assessment model before reading report data', async () => {
    const action = await getAction()
    expect(
      await action({
        request: buildRequest({ action: 'check_readiness', app_id: '42', assessment_model: 'mixed' }),
        params: {},
      }),
    ).toEqual({ error: 'Ugyldig vurderingsmodell' })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
  })

  it('rejects generate_report when periodStart is after periodEnd without creating a job', async () => {
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'generate_report',
        app_id: '42',
        period_type: 'custom',
        period_label: 'Custom',
        period_start: '2026-06-01',
        period_end: '2026-01-01',
        year: '2026',
      }),
      params: {},
    })

    expect(result).toEqual({ error: 'Ugyldig periode: fra-dato kan ikke være etter til-dato' })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
    expect(mockCreateReportJob).not.toHaveBeenCalled()
  })

  it('rejects generate_report for a non-production app environment without creating a job', async () => {
    mockGetMonitoredApplicationById.mockResolvedValue({ id: 42, environment_name: 'dev-gcp' })
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'generate_report',
        app_id: '42',
        period_type: 'yearly',
        period_label: '2025',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
        year: '2025',
      }),
      params: {},
    })

    expect(result).toEqual({
      error: 'Leveranserapporter kan kun genereres for produksjonsmiljøer (prod-fss, prod-gcp)',
    })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
    expect(mockCreateReportJob).not.toHaveBeenCalled()
  })

  it('rejects generate_report for a period before the effective audit start year without creating a job', async () => {
    mockGetEffectiveAuditStartYear.mockResolvedValue(2026)
    const action = await getAction()

    const result = await action({
      request: buildRequest({
        action: 'generate_report',
        app_id: '42',
        period_type: 'yearly',
        period_label: '2025',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
        year: '2025',
      }),
      params: {},
    })

    expect(result).toEqual({ error: 'Perioden starter før appens revisjonsstartår (2026)' })
    expect(mockCheckAuditReadiness).not.toHaveBeenCalled()
    expect(mockCreateReportJob).not.toHaveBeenCalled()
  })

  it('ignores a forged narrow period_end and re-derives the full canonical year boundaries for generate_report', async () => {
    mockCheckAuditReadiness.mockResolvedValue({
      is_ready: true,
      no_deployments: true,
      total_deployments: 0,
      approved_count: 0,
      legacy_count: 0,
      unverifiable_count: 0,
      pending_count: 0,
      pending_deployments: [],
      unverifiable_deployments: [],
      missing_approver_count: 0,
      missing_approver_deployments: [],
      manual_trigger_count: 0,
    })
    mockHasActiveReportForPeriod.mockResolvedValue(false)
    mockCreateReportJob.mockResolvedValue({ created: true, jobId: 'job-1', status: 'pending' })
    const action = await getAction()

    await action({
      request: buildRequest({
        action: 'generate_report',
        app_id: '42',
        period_type: 'yearly',
        period_label: '2025',
        period_start: '2025-01-01',
        period_end: '2025-01-02',
        year: '2025',
      }),
      params: {},
    })

    expect(mockCheckAuditReadiness).toHaveBeenCalledTimes(1)
    const [, readinessStart, readinessEnd] = mockCheckAuditReadiness.mock.calls[0]
    expect(toDateString(readinessStart)).toBe('2025-01-01')
    expect(toDateString(readinessEnd)).toBe('2025-12-31')

    expect(mockCreateReportJob).toHaveBeenCalledTimes(1)
    const [, , , , , createJobEnd] = mockCreateReportJob.mock.calls[0]
    expect(toDateString(createJobEnd)).toBe('2025-12-31')
  })

  it('uses the same exact custom dates for repository readiness and report generation', async () => {
    const readiness = { isReady: true, noDeployments: false, totalDeployments: 1, deployments: [] }
    mockGetRepositoryAuditReportData.mockClear()
    mockGetRepositoryAuditReportData.mockResolvedValue({ readiness })
    mockHasActiveReportForPeriod.mockResolvedValue(false)
    mockCreateReportJob.mockResolvedValue({ created: true, jobId: 'repository-job', status: 'pending' })
    const action = await getAction()

    const fields = {
      app_id: '42',
      assessment_model: 'repository',
      period_type: 'custom',
      period_start: '2025-01-05',
      period_end: '2025-01-16',
    }
    const checked = await action({ request: buildRequest({ ...fields, action: 'check_readiness' }), params: {} })
    expect(checked).toMatchObject({
      repositoryReadiness: readiness,
      readinessPeriodKey: 'custom:2025-01-05:2025-01-16',
    })

    const generated = await action({ request: buildRequest({ ...fields, action: 'generate_report' }), params: {} })
    expect(generated).toEqual({ jobStarted: 'repository-job', jobAssessmentModel: 'repository' })
    const start = new Date(2025, 0, 5)
    const end = new Date(2025, 0, 16, 23, 59, 59, 999)
    expect(mockGetRepositoryAuditReportData.mock.calls).toEqual([
      [42, start, end],
      [42, start, end],
    ])
    expect(mockCreateReportJob).toHaveBeenCalledWith(
      42,
      2025,
      'custom',
      '2025-01-05 - 2025-01-16',
      start,
      end,
      'repository',
    )
  })

  it.each([
    { assessmentModel: 'repository', replace: false },
    { assessmentModel: 'repository', replace: true },
    { assessmentModel: 'application', replace: false },
    { assessmentModel: 'application', replace: true },
  ])(
    'requires manual acceptance for $assessmentModel reports (replace: $replace)',
    async ({ assessmentModel, replace }) => {
      const deployment = { id: 8, date: '2025-01-10T10:00:00.000Z', triggerEvent: 'workflow_dispatch' }
      const readiness = {
        isReady: true,
        noDeployments: false,
        totalDeployments: 1,
        deployments: [],
        manualDeployments: [deployment],
      }
      mockGetRepositoryAuditReportData.mockResolvedValue({ readiness })
      mockCheckAuditReadiness.mockResolvedValue({
        is_ready: true,
        no_deployments: false,
        pending_deployments: [],
        missing_approver_deployments: [],
        manualDeployments: [deployment],
        manual_trigger_count: 1,
      })
      mockHasActiveReportForPeriod.mockResolvedValue(replace)
      mockCreateReportJob.mockResolvedValue({ created: true, jobId: 'report-job', status: 'pending' })
      const action = await getAction()
      const fields = {
        app_id: '42',
        assessment_model: assessmentModel,
        period_type: 'yearly',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
        ...(replace ? { supersede_reason: 'Oppdaterer rapporten' } : {}),
      }
      const submit = (values: Record<string, string>) =>
        action({ request: buildRequest({ ...fields, ...values }), params: {} })
      const checked = await submit({ action: 'check_readiness' })
      const basis = checked?.manualPreviewBasis ?? ''
      expect(basis).not.toBe('')

      expect(await submit({ action: 'generate_report', manual_preview_basis: basis })).toMatchObject({
        manualAcceptanceError: expect.stringContaining('Bekreft'),
      })
      expect(
        await submit({
          action: 'generate_report',
          manual_preview_basis: 'stale',
          accept_manual_deployments: 'yes',
        }),
      ).toMatchObject({ error: expect.stringContaining('Kontroller grunnlaget') })
      expect(mockCreateReportJob).not.toHaveBeenCalled()

      expect(
        await submit({ action: 'generate_report', manual_preview_basis: basis, accept_manual_deployments: 'yes' }),
      ).toEqual({ jobStarted: 'report-job', jobAssessmentModel: assessmentModel })
      expect(mockProcessReportJobAsync).toHaveBeenCalledWith(
        expect.objectContaining({ manualDeploymentAcceptance: expect.objectContaining({ basis }) }),
      )
    },
  )
})
