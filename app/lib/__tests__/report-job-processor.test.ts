import { beforeEach, describe, expect, it, vi } from 'vitest'
import { repositoryReportFixture } from './fixtures/repository-audit-report'

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  readRepository: vi.fn(),
  readApplication: vi.fn(),
  buildApplication: vi.fn(),
  checkApplicationReadiness: vi.fn(),
  save: vi.fn(),
  saveFile: vi.fn(),
  archive: vi.fn(),
  setReport: vi.fn(),
  update: vi.fn(),
  repositoryPdf: vi.fn(),
  repositoryExcel: vi.fn(),
  applicationPdf: vi.fn(),
  applicationExcel: vi.fn(),
}))

vi.mock('~/db/audit-reports.server', () => ({
  getAuditReportData: mocks.readApplication,
  buildReportData: mocks.buildApplication,
  checkAuditReadiness: mocks.checkApplicationReadiness,
  saveAuditReport: mocks.save,
  saveAuditReportFile: mocks.saveFile,
  archiveAuditReport: mocks.archive,
}))
vi.mock('~/db/audit-reports/repository-data.server', () => ({ getRepositoryAuditReportData: mocks.readRepository }))
vi.mock('~/db/report-jobs.server', () => ({
  claimReportJob: mocks.claim,
  setReportJobAuditReportId: mocks.setReport,
  updateReportJobStatus: mocks.update,
}))
vi.mock('~/lib/audit-report-pdf', () => ({ generateAuditReportPdf: mocks.applicationPdf }))
vi.mock('~/lib/audit-report-excel.server', () => ({ generateAuditReportExcel: mocks.applicationExcel }))
vi.mock('~/lib/repository-audit-report-pdf', () => ({ generateRepositoryAuditReportPdf: mocks.repositoryPdf }))
vi.mock('~/lib/repository-audit-report-excel.server', () => ({
  generateRepositoryAuditReportExcel: mocks.repositoryExcel,
}))
vi.mock('~/lib/logger.server', () => ({ logger: { error: vi.fn() } }))

import { manualDeploymentBasis } from '../audit-report-manual-acceptance.server'
import { MANUAL_DEPLOYMENTS_BASIS_ERROR } from '../audit-report-manual-deployments'
import { processReportJobAsync } from '../report-job-processor.server'

const params = {
  jobId: 'job-1',
  appId: 1,
  year: 2026,
  periodType: 'monthly' as const,
  periodLabel: 'Januar 2026',
  periodStart: new Date('2026-01-01'),
  periodEnd: new Date('2026-01-31'),
}

beforeEach(() => {
  vi.resetAllMocks()
  const props = repositoryReportFixture()
  mocks.claim.mockResolvedValue(true)
  mocks.readRepository.mockResolvedValue({ reportData: props.reportData, readiness: { isReady: true } })
  mocks.readApplication.mockResolvedValue({
    app: {
      app_name: props.appName,
      team_slug: props.teamSlug,
      environment_name: props.environmentName,
      test_requirement: 'none',
    },
    repository: 'navikt/test',
  })
  mocks.buildApplication.mockReturnValue({ deployments: [] })
  mocks.save.mockResolvedValue({
    id: 10,
    app_name: props.appName,
    team_slug: props.teamSlug,
    environment_name: props.environmentName,
    period_start: props.periodStart,
    period_end: props.periodEnd,
    generated_at: props.generatedAt,
    content_hash: props.contentHash,
    report_id: props.reportId,
  })
  for (const generator of [mocks.repositoryPdf, mocks.repositoryExcel, mocks.applicationPdf, mocks.applicationExcel]) {
    generator.mockResolvedValue(Buffer.from('export'))
  }
})

describe('report jobs', () => {
  it('persists acceptance with the exact repository snapshot and rejects a different manual deployment set', async () => {
    const { reportData } = repositoryReportFixture()
    const deployment = { id: 15, date: '2026-01-21T00:00:00.000Z', triggerEvent: 'workflow_dispatch' }
    reportData.manualDeployments = [deployment]
    mocks.readRepository.mockResolvedValue({ reportData, readiness: { isReady: true } })
    const acceptance = {
      acceptedBy: 'Z990001',
      acceptedAt: '2026-02-01T10:00:00.000Z',
      basis: manualDeploymentBasis(params.appId, 'repository', params.periodStart, params.periodEnd, [deployment]),
    }
    const job = {
      ...params,
      assessmentModel: 'repository' as const,
      generatedBy: 'Z990001',
      manualDeploymentAcceptance: acceptance,
    }
    await processReportJobAsync(job)
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ reportData: expect.objectContaining({ manualDeploymentAcceptance: acceptance }) }),
    )

    mocks.save.mockClear()
    reportData.manualDeployments.push({ ...deployment, id: 16 })
    await expect(processReportJobAsync(job)).rejects.toThrow(MANUAL_DEPLOYMENTS_BASIS_ERROR)
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('rejects an API job if a manual deployment appears after the API check', async () => {
    mocks.buildApplication.mockReturnValue({
      deployments: [],
      manualDeployments: [{ id: 15, date: '2026-01-21T00:00:00.000Z', triggerEvent: 'repository_dispatch' }],
    })
    await expect(processReportJobAsync({ ...params, generatedByApp: 'test-client' })).rejects.toThrow(
      MANUAL_DEPLOYMENTS_BASIS_ERROR,
    )
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it.each([
    { scenario: 'valid readiness and acceptance', is_ready: true, changed: false, error: null },
    {
      scenario: 'ineligible application readiness',
      is_ready: false,
      changed: false,
      error: 'Applikasjonsgrunnlaget oppfyller ikke rapportkravene.',
    },
    { scenario: 'changed manual basis', is_ready: true, changed: true, error: MANUAL_DEPLOYMENTS_BASIS_ERROR },
  ])('handles application jobs with $scenario', async ({ is_ready, changed, error }) => {
    const deployment = { id: 15, date: '2026-01-21T00:00:00.000Z', triggerEvent: 'workflow_dispatch' }
    const reportData = { deployments: [], manualDeployments: [deployment] }
    const acceptance = {
      acceptedBy: 'Z990001',
      acceptedAt: '2026-02-01T10:00:00.000Z',
      basis: manualDeploymentBasis(params.appId, 'application', params.periodStart, params.periodEnd, [deployment]),
    }
    mocks.buildApplication.mockReturnValue(reportData)
    mocks.checkApplicationReadiness.mockResolvedValue({
      is_ready,
      manualDeployments: changed ? [deployment, { ...deployment, id: 16 }] : [deployment],
    })
    const job = processReportJobAsync({
      ...params,
      generatedBy: 'Z990001',
      manualDeploymentAcceptance: acceptance,
    })
    if (error) {
      await expect(job).rejects.toThrow(error)
      expect(mocks.save).not.toHaveBeenCalled()
      expect(mocks.applicationExcel).not.toHaveBeenCalled()
    } else {
      await job
      expect(mocks.save).toHaveBeenCalledWith(
        expect.objectContaining({ reportData: { ...reportData, manualDeploymentAcceptance: acceptance } }),
      )
      expect(mocks.applicationPdf).toHaveBeenCalledWith(expect.objectContaining({ reportData }))
      expect(mocks.applicationExcel).toHaveBeenCalledWith(expect.objectContaining({ reportData }))
    }
    expect(mocks.checkApplicationReadiness).toHaveBeenCalledWith(params.appId, params.periodStart, params.periodEnd)
  })

  it('uses the same generation snapshot for persistence and both repository exports', async () => {
    await processReportJobAsync({ ...params, assessmentModel: 'repository' })
    expect(mocks.claim).toHaveBeenCalledWith('job-1', 'repository')
    expect(mocks.readRepository).toHaveBeenCalledTimes(1)
    expect(mocks.readApplication).not.toHaveBeenCalled()
    const savedData = mocks.save.mock.calls[0][0].reportData
    expect(mocks.repositoryPdf.mock.calls[0][0].reportData).toBe(savedData)
    expect(mocks.repositoryExcel.mock.calls[0][0].reportData).toBe(savedData)
    expect(mocks.saveFile).toHaveBeenCalledWith(10, 'pdf', expect.any(Buffer))
    expect(mocks.saveFile).toHaveBeenCalledWith(10, 'xlsx', expect.any(Buffer))
    expect(mocks.update).toHaveBeenCalledWith('job-1', 'completed', expect.any(Buffer))
  })

  it('fails before persistence if repository readiness changed after the UI check', async () => {
    mocks.readRepository.mockResolvedValue({ readiness: { isReady: false } })
    await expect(processReportJobAsync({ ...params, assessmentModel: 'repository' })).rejects.toThrow('not ready')
    expect(mocks.save).not.toHaveBeenCalled()
    expect(mocks.repositoryPdf).not.toHaveBeenCalled()
    expect(mocks.update).toHaveBeenCalledWith('job-1', 'failed', undefined, expect.stringContaining('not ready'))
  })

  it('leaves the default job on the application pipeline', async () => {
    await processReportJobAsync(params)
    expect(mocks.claim).toHaveBeenCalledWith('job-1', 'application')
    expect(mocks.applicationPdf).toHaveBeenCalled()
    expect(mocks.applicationExcel).toHaveBeenCalled()
    expect(mocks.readRepository).not.toHaveBeenCalled()
  })

  it('archives a failed repository export instead of leaving an active report without a PDF', async () => {
    mocks.repositoryPdf.mockRejectedValue(new Error('PDF failed'))
    await expect(processReportJobAsync({ ...params, assessmentModel: 'repository' })).rejects.toThrow('PDF failed')
    expect(mocks.archive).toHaveBeenCalledWith(10, 1, 'system', 'Report generation failed')
    expect(mocks.update).toHaveBeenCalledWith('job-1', 'failed', undefined, 'PDF failed')
  })
})
