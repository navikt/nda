import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

vi.mock('~/db/repositories.server', () => ({
  getEffectiveSettingsForApp: vi.fn(),
  getEffectiveSettingsForRepository: vi.fn(),
  getRepositoryIdByGithubRepoId: vi.fn().mockResolvedValue(123),
}))

const { mockGetRepositoryIdentityById } = vi.hoisted(() => ({
  mockGetRepositoryIdentityById: vi.fn(),
}))

vi.mock('~/lib/github/git.server', () => ({
  getRepositoryIdentityById: mockGetRepositoryIdentityById,
}))

vi.mock('~/db/monorepo.server', () => ({
  propagateVerificationToSiblings: vi.fn(),
}))

vi.mock('~/db/connection.server', () => ({
  pool: { query: vi.fn() },
}))

vi.mock('~/db/verification-diff.server', () => ({
  getCompareSnapshotForCommit: vi.fn(),
  getPreviousDeploymentForDiff: vi.fn(),
}))

vi.mock('~/db/application-repositories.server', () => ({
  findRepositoryForApp: vi.fn(),
  LATEST_ACTIVE_REPOSITORY_LINK_SQL: '',
}))

vi.mock('~/lib/four-eyes-status', () => ({
  APPROVED_STATUSES: [
    'approved',
    'approved_pr',
    'implicitly_approved',
    'manually_approved',
    'no_changes',
    'verified_via_sibling',
    'baseline',
  ],
  isProtectedStatus: vi.fn().mockReturnValue(false),
}))

vi.mock('~/lib/logger.server', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('~/lib/verification/fetch-data.server', () => ({
  buildCommitsBetweenFromCache: vi.fn(),
  fetchVerificationData: vi.fn(),
  findPrForCommit: vi.fn(),
  getPrDataForDiff: vi.fn(),
}))

vi.mock('~/lib/verification/store-data.server', () => ({
  storeVerificationResult: vi.fn(),
  updateDeploymentVerification: vi.fn(),
}))

vi.mock('~/lib/verification/verify', () => ({
  verifyDeployment: vi.fn(),
}))

import { findRepositoryForApp } from '~/db/application-repositories.server'
import { pool } from '~/db/connection.server'
import {
  getEffectiveSettingsForApp,
  getEffectiveSettingsForRepository,
  getRepositoryIdByGithubRepoId,
} from '~/db/repositories.server'
import { getCompareSnapshotForCommit, getPreviousDeploymentForDiff } from '~/db/verification-diff.server'
import {
  buildCommitsBetweenFromCache,
  fetchVerificationData,
  findPrForCommit,
  getPrDataForDiff,
} from '~/lib/verification/fetch-data.server'
import { reverifyDeployment, runVerification } from '~/lib/verification/index'
import { storeVerificationResult, updateDeploymentVerification } from '~/lib/verification/store-data.server'
import { verifyDeployment } from '~/lib/verification/verify'

const mockPoolQuery = pool.query as Mock
const mockGetCompareSnapshot = getCompareSnapshotForCommit as Mock
const mockGetPreviousDeployment = getPreviousDeploymentForDiff as Mock
const mockFindRepositoryForApp = findRepositoryForApp as Mock
const mockGetEffectiveSettings = getEffectiveSettingsForApp as Mock
const mockGetEffectiveSettingsForRepository = getEffectiveSettingsForRepository as Mock
const mockGetCanonicalRepositoryId = getRepositoryIdByGithubRepoId as Mock
const mockFetchVerificationData = fetchVerificationData as Mock
const mockFindPrForCommit = findPrForCommit as Mock
const mockGetPrDataForDiff = getPrDataForDiff as Mock
const mockBuildCommitsBetween = buildCommitsBetweenFromCache as Mock
const mockVerifyDeployment = verifyDeployment as Mock
const mockUpdateDeploymentVerification = updateDeploymentVerification as Mock

describe('runVerification coauthor lookup', () => {
  const options = {
    repository: 'navikt/repo',
    commitSha: 'a'.repeat(40),
    environmentName: 'prod-gcp',
    baseBranch: 'main',
    monitoredAppId: 99,
    trackCoauthors: true,
  }
  const input = {
    repository: options.repository,
    commitSha: options.commitSha,
    githubRepoId: '123',
    commitsBetween: [],
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(storeVerificationResult).mockResolvedValue({ verificationRunId: 42 })
  })

  it.each([
    { status: 'error' },
    { status: 'unauthorized_branch', compareFailed: true },
    { status: 'unauthorized_branch', previousDeploymentLookupFailed: true },
  ])('does not store incomplete coauthor lookup evidence: %j', async ({ status, ...flags }) => {
    mockFetchVerificationData.mockResolvedValueOnce({ ...input, ...flags })
    mockVerifyDeployment.mockReturnValueOnce({ status, unverifiedCommits: [] })

    await runVerification(10, options)

    expect(vi.mocked(storeVerificationResult).mock.lastCall?.[5]?.coauthorLookup).toBeUndefined()
  })

  it.each([
    ['unauthorized_branch', { compareFailed: true }],
    ['unauthorized_repository', { compareFailed: true }],
    ['unverified_commits', { compareSummary: { totalCommits: 2 }, commitsBetween: [{ sha: input.commitSha }] }],
  ])('stores the comparison range for %s when commits are missing', async (status, evidence) => {
    const baseSha = 'b'.repeat(40)
    mockFetchVerificationData.mockResolvedValueOnce({
      ...input,
      ...evidence,
      previousDeployment: { id: 9, commitSha: baseSha },
    })
    mockVerifyDeployment.mockReturnValueOnce({ status, unverifiedCommits: [] })

    await expect(runVerification(10, options)).resolves.toMatchObject({ status })

    expect(vi.mocked(storeVerificationResult).mock.lastCall?.[5]?.coauthorLookup).toEqual({
      githubRepoId: input.githubRepoId,
      repository: input.repository,
      comparisonRange: { baseSha, headSha: input.commitSha },
    })
  })

  it('stores the lookup after a failed comparison recovers with an intermediate coauthored commit', async () => {
    const intermediateSha = 'b'.repeat(40)
    mockFetchVerificationData.mockResolvedValueOnce({ ...input, compareFailed: true }).mockResolvedValueOnce({
      ...input,
      commitsBetween: [
        { sha: intermediateSha, message: 'Endring\n\nCo-authored-by: Glad Fjord <glad-fjord@example.test>' },
        { sha: options.commitSha, message: 'Siste endring' },
      ],
    })
    mockVerifyDeployment
      .mockReturnValueOnce({ status: 'error', unverifiedCommits: [] })
      .mockReturnValueOnce({ status: 'unverified_commits', unverifiedCommits: [] })

    await runVerification(10, options)
    await runVerification(10, options)

    const calls = vi.mocked(storeVerificationResult).mock.calls
    expect(calls[0][5]?.coauthorLookup).toBeUndefined()
    expect(calls[1][5]?.coauthorLookup).toMatchObject({ shas: [intermediateSha] })
  })

  it('still tracks the deployed SHA when verification finds no diff but the PR is unapproved', async () => {
    mockFetchVerificationData.mockResolvedValueOnce({ ...input, compareSummary: { noDiffDetected: true } })
    mockVerifyDeployment.mockReturnValueOnce({ status: 'unverified_commits', unverifiedCommits: [] })

    await runVerification(10, options)

    expect(vi.mocked(storeVerificationResult).mock.lastCall?.[5]?.coauthorLookup).toMatchObject({
      shas: [options.commitSha],
    })
  })
})

describe('reverifyDeployment cache base validation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindRepositoryForApp.mockResolvedValue({
      repository: { github_repo_id: '123' },
      effectiveOwner: 'navikt',
      effectiveRepo: 'repo',
      isRedirected: false,
    })
    mockGetRepositoryIdentityById.mockResolvedValue({
      id: 123,
      owner: 'navikt',
      name: 'repo',
      defaultBranch: 'main',
    })
  })

  it('falls back to full refetch when cached base_sha mismatches previous deployment', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 10,
          commit_sha: 'head123',
          four_eyes_status: 'approved',
          github_pr_number: null,
          environment_name: 'prod-gcp',
          monitored_app_id: 99,
          detected_github_owner: 'navikt',
          detected_github_repo_name: 'repo',
          default_branch: 'main',
          audit_start_year: 2026,
        },
      ],
    })
    mockGetEffectiveSettings.mockResolvedValue({
      repositoryId: null,
      auditStartYear: null,
      implicitApprovalSettings: { mode: 'off' },
      defaultBranch: 'main',
    })
    mockGetCompareSnapshot.mockResolvedValue({
      base_sha: 'cached-wrong-base',
      data: { commits: [] },
    })
    mockGetPreviousDeployment.mockResolvedValue({
      id: 9,
      commit_sha: 'expected-base',
      created_at: new Date('2026-01-01T00:00:00Z'),
    })
    mockFetchVerificationData.mockResolvedValue({
      deploymentId: 10,
      commitSha: 'head123',
      repository: 'navikt/repo',
      environmentName: 'prod-gcp',
      baseBranch: 'main',
      repositoryStatus: 'active',
      commitOnBaseBranch: null,
      auditStartYear: 2026,
      implicitApprovalSettings: { mode: 'off' },
      previousDeployment: null,
      deployedPr: null,
      commitsBetween: [],
      compareSummary: null,
      dataFreshness: { deployedPrFetchedAt: null, commitsFetchedAt: null, schemaVersion: 4 },
    })
    mockVerifyDeployment.mockReturnValue({ status: 'approved', unverifiedCommits: [] })
    mockUpdateDeploymentVerification.mockResolvedValue(undefined)

    const result = await reverifyDeployment(10)

    expect(mockFetchVerificationData).toHaveBeenCalledWith(10, 'head123', 'navikt/repo', 'prod-gcp', 'main', 99, {
      forceRefresh: true,
      includeComments: false,
      includeReviews: false,
    })
    expect(mockBuildCommitsBetween).not.toHaveBeenCalled()
    expect(result).toEqual({
      changed: false,
      prBackfilled: false,
      oldStatus: 'approved',
      newStatus: 'approved',
    })
  })

  it('discovers PR via cache-only lookup when deployment has no stored github_pr_number', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 11,
          commit_sha: 'head456',
          four_eyes_status: 'unverified_commits',
          github_pr_number: null,
          environment_name: 'prod-fss',
          monitored_app_id: 99,
          detected_github_owner: 'navikt',
          detected_github_repo_name: 'repo',
          default_branch: 'master',
          audit_start_year: 2026,
        },
      ],
    })
    mockGetEffectiveSettings.mockResolvedValue({
      repositoryId: null,
      auditStartYear: null,
      implicitApprovalSettings: { mode: 'off' },
      defaultBranch: 'master',
    })
    mockGetCompareSnapshot.mockResolvedValue({
      base_sha: 'head456',
      data: { commits: [] },
    })
    mockGetPreviousDeployment.mockResolvedValue(null)
    mockFindPrForCommit.mockResolvedValue({ prNumber: 1812, mismatchedBaseBranches: [], mismatchedPrNumbers: [] })
    mockGetPrDataForDiff.mockResolvedValue({
      metadata: { title: 'PR', baseBranch: 'master' },
      reviews: [{ username: 'reviewer', state: 'APPROVED' }],
      commits: [{ sha: 'head456', message: 'bump' }],
    })
    mockBuildCommitsBetween.mockResolvedValue([])
    mockVerifyDeployment.mockReturnValue({ status: 'approved', unverifiedCommits: [] })
    mockUpdateDeploymentVerification.mockResolvedValue(undefined)

    await reverifyDeployment(11)

    expect(mockFindPrForCommit).toHaveBeenCalledWith('navikt', 'repo', 'head456', 'master', { cacheOnly: true })
    expect(mockGetPrDataForDiff).toHaveBeenCalledWith('navikt', 'repo', 1812)
    expect(mockVerifyDeployment).toHaveBeenCalledWith(
      expect.objectContaining({ deployedPr: expect.objectContaining({ number: 1812 }) }),
    )
  })

  it('marks cached reverification as failed when canonical repository metadata is missing', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 14,
          commit_sha: 'head-missing-metadata',
          four_eyes_status: 'approved',
          github_pr_number: null,
          environment_name: 'prod-fss',
          monitored_app_id: 99,
          detected_github_owner: 'navikt',
          detected_github_repo_name: 'repo',
          default_branch: 'master',
          audit_start_year: 2026,
        },
      ],
    })
    mockFindRepositoryForApp.mockResolvedValue({
      repository: { github_repo_id: '123', status: 'active' },
      effectiveOwner: 'navikt',
      effectiveRepo: 'repo',
      isRedirected: false,
    })
    mockGetCanonicalRepositoryId.mockResolvedValueOnce(null)
    mockGetEffectiveSettings.mockResolvedValue({
      implicitApprovalSettings: { mode: 'off' },
      defaultBranch: 'master',
    })
    mockGetCompareSnapshot.mockResolvedValue({
      base_sha: 'head-missing-metadata',
      data: { commits: [] },
    })
    mockBuildCommitsBetween.mockResolvedValue([])
    mockFindPrForCommit.mockResolvedValue({ prNumber: null, mismatchedBaseBranches: [], mismatchedPrNumbers: [] })
    mockVerifyDeployment.mockReturnValue({ status: 'approved', unverifiedCommits: [] })
    mockUpdateDeploymentVerification.mockResolvedValue(false)

    await reverifyDeployment(14)

    expect(mockGetPreviousDeployment).not.toHaveBeenCalled()
    expect(mockVerifyDeployment).toHaveBeenCalledWith(
      expect.objectContaining({ previousDeployment: null, previousDeploymentLookupFailed: true }),
    )
  })

  it('reports prBackfilled and persists via updateDeploymentVerification when status is unchanged but PR is newly discovered', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 12,
          commit_sha: 'head789',
          four_eyes_status: 'approved',
          github_pr_number: null,
          environment_name: 'prod-fss',
          monitored_app_id: 99,
          detected_github_owner: 'navikt',
          detected_github_repo_name: 'repo',
          default_branch: 'master',
          audit_start_year: 2026,
        },
      ],
    })
    mockGetEffectiveSettings.mockResolvedValue({
      repositoryId: null,
      auditStartYear: null,
      implicitApprovalSettings: { mode: 'off' },
      defaultBranch: 'master',
    })
    mockGetCompareSnapshot.mockResolvedValue({
      base_sha: 'head789',
      data: { commits: [] },
    })
    mockGetPreviousDeployment.mockResolvedValue(null)
    mockFindPrForCommit.mockResolvedValue({ prNumber: 1812, mismatchedBaseBranches: [], mismatchedPrNumbers: [] })
    mockGetPrDataForDiff.mockResolvedValue({
      metadata: { title: 'PR', baseBranch: 'master' },
      reviews: [{ username: 'reviewer', state: 'APPROVED' }],
      commits: [{ sha: 'head789', message: 'bump' }],
    })
    mockBuildCommitsBetween.mockResolvedValue([])
    mockVerifyDeployment.mockReturnValue({
      status: 'approved',
      unverifiedCommits: [],
      deployedPr: { number: 1812 },
    })
    mockUpdateDeploymentVerification.mockResolvedValue(true)

    const result = await reverifyDeployment(12)

    expect(mockUpdateDeploymentVerification).toHaveBeenCalledWith(
      12,
      expect.objectContaining({ status: 'approved', deployedPr: expect.objectContaining({ number: 1812 }) }),
      'reverification',
    )
    expect(result).toEqual({
      changed: false,
      prBackfilled: true,
      oldStatus: 'approved',
      newStatus: 'approved',
    })
  })

  it('uses the current default branch for an Apply repository when reverifying cached data', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 15,
          commit_sha: 'head789',
          four_eyes_status: 'unverified_commits',
          github_pr_number: null,
          environment_name: 'prod-gcp',
          monitored_app_id: 99,
          detected_github_owner: 'navikt',
          detected_github_repo_name: 'old-repo-name',
          deployment_source: 'nais_apply',
          repository_id: 7,
          default_branch: 'master',
          audit_start_year: 2026,
        },
      ],
    })
    mockGetEffectiveSettingsForRepository.mockResolvedValue({
      repositoryId: 7,
      auditStartYear: null,
      implicitApprovalSettings: { mode: 'off' },
      defaultBranch: 'master',
    })
    mockGetCompareSnapshot.mockResolvedValue({
      base_sha: 'head789',
      data: { commits: [] },
    })
    mockGetPreviousDeployment.mockResolvedValue(null)
    mockFindPrForCommit.mockResolvedValue({
      prNumber: null,
      mismatchedBaseBranches: [],
      mismatchedPrNumbers: [],
    })
    mockBuildCommitsBetween.mockResolvedValue([])
    mockVerifyDeployment.mockReturnValue({ status: 'approved', unverifiedCommits: [] })
    mockUpdateDeploymentVerification.mockResolvedValue(true)

    await reverifyDeployment(15)

    expect(mockGetRepositoryIdentityById).toHaveBeenCalledWith(123)
    expect(mockGetCompareSnapshot).toHaveBeenCalledWith('navikt', 'repo', 'head789', null)
    expect(mockBuildCommitsBetween).toHaveBeenCalledWith(
      'navikt',
      'repo',
      'main',
      { commits: [] },
      {
        cacheOnly: true,
        githubRepoId: '123',
      },
    )
    expect(mockVerifyDeployment).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: 'main' }))
  })

  it.each(['historical', 'pending_approval', 'unknown'] as const)(
    'preserves %s repository status in cached reverification',
    async (status) => {
      mockPoolQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 16,
            commit_sha: 'head789',
            four_eyes_status: 'approved',
            github_pr_number: 100,
            environment_name: 'prod-gcp',
            monitored_app_id: 99,
            detected_github_owner: 'navikt',
            detected_github_repo_name: 'old-repo',
            repository_id: 123,
            deployment_source: 'nais_apply',
          },
        ],
      })
      mockFindRepositoryForApp.mockResolvedValue({
        repository: { github_repo_id: '123', status: status === 'unknown' ? undefined : status },
      })
      mockGetEffectiveSettingsForRepository.mockResolvedValue({ implicitApprovalSettings: { mode: 'off' } })
      mockGetPreviousDeployment.mockResolvedValue(null)
      mockGetCompareSnapshot.mockResolvedValue({ base_sha: 'head789', data: { commits: [] } })
      mockGetPrDataForDiff.mockResolvedValue({
        metadata: { title: 'Reviewed change', baseBranch: 'main' },
        reviews: [{ username: 'glad-fjord', state: 'APPROVED' }],
        commits: [{ sha: 'head789', message: 'Change' }],
      })
      mockBuildCommitsBetween.mockResolvedValue([])
      mockVerifyDeployment.mockImplementation((input) => ({
        status: input.repositoryStatus === 'active' ? 'approved' : 'unauthorized_repository',
        unverifiedCommits: [],
      }))
      mockUpdateDeploymentVerification.mockResolvedValue(true)

      const result = await reverifyDeployment(16)

      expect(mockVerifyDeployment).toHaveBeenCalledWith(expect.objectContaining({ repositoryStatus: status }))
      expect(result?.newStatus).toBe('unauthorized_repository')
      expect(mockFetchVerificationData).not.toHaveBeenCalled()
      mockVerifyDeployment.mockReset()
    },
  )

  it('does not report prBackfilled when the deployment update affects zero rows (e.g. status became protected mid-flight)', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 13,
          commit_sha: 'head999',
          four_eyes_status: 'approved',
          github_pr_number: null,
          environment_name: 'prod-fss',
          monitored_app_id: 99,
          detected_github_owner: 'navikt',
          detected_github_repo_name: 'repo',
          default_branch: 'master',
          audit_start_year: 2026,
        },
      ],
    })
    mockGetEffectiveSettings.mockResolvedValue({
      repositoryId: null,
      auditStartYear: null,
      implicitApprovalSettings: { mode: 'off' },
      defaultBranch: 'master',
    })
    mockGetCompareSnapshot.mockResolvedValue({
      base_sha: 'head999',
      data: { commits: [] },
    })
    mockGetPreviousDeployment.mockResolvedValue(null)
    mockFindPrForCommit.mockResolvedValue({ prNumber: 1900, mismatchedBaseBranches: [], mismatchedPrNumbers: [] })
    mockGetPrDataForDiff.mockResolvedValue({
      metadata: { title: 'PR', baseBranch: 'master' },
      reviews: [{ username: 'reviewer', state: 'APPROVED' }],
      commits: [{ sha: 'head999', message: 'bump' }],
    })
    mockBuildCommitsBetween.mockResolvedValue([])
    mockVerifyDeployment.mockReturnValue({
      status: 'approved',
      unverifiedCommits: [],
      deployedPr: { number: 1900 },
    })
    mockUpdateDeploymentVerification.mockResolvedValue(false)

    const result = await reverifyDeployment(13)

    expect(result).toEqual({
      changed: false,
      prBackfilled: false,
      oldStatus: 'approved',
      newStatus: 'approved',
    })
  })
})
