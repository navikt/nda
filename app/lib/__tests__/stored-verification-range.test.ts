import { beforeEach, expect, it, vi } from 'vitest'

const { mockSaveVerificationRun, mockQuery } = vi.hoisted(() => ({
  mockSaveVerificationRun: vi.fn(),
  mockQuery: vi.fn(),
}))

vi.mock('~/db/connection.server', () => ({ pool: { query: mockQuery } }))
vi.mock('~/db/github-data.server', () => ({ saveVerificationRun: mockSaveVerificationRun }))
vi.mock('~/db/deployments.server', () => ({ logStatusTransition: vi.fn() }))
vi.mock('~/db/commits.server', () => ({ updateCommitPrVerification: vi.fn() }))

import { storeVerificationResult } from '~/lib/verification/store-data.server'
import type { VerificationInput, VerificationResult } from '~/lib/verification/types'

const baseSha = 'a'.repeat(40)
const headSha = 'b'.repeat(40)
const previousDeployment = { id: 2, commitSha: baseSha, createdAt: '2026-01-01T00:00:00Z' }
const result: VerificationResult = {
  hasFourEyes: false,
  status: 'unverified_commits',
  deployedPr: null,
  unverifiedCommits: [],
  approvalDetails: { method: null, approvers: [], reason: 'Ikke godkjent' },
  verifiedAt: new Date('2026-01-02T00:00:00Z'),
  schemaVersion: 5,
}
const snapshotIds = { prSnapshotIds: [1], commitSnapshotIds: [2] }

beforeEach(() => {
  vi.clearAllMocks()
  mockSaveVerificationRun.mockResolvedValue(42)
  mockQuery.mockResolvedValue({ rows: [], rowCount: 0 })
})

it('persists full input SHAs in the run without mutating the verification result', async () => {
  const returned = await storeVerificationResult(3, result, snapshotIds, { commitSha: headSha, previousDeployment })
  expect(returned).toEqual({ verificationRunId: 42 })
  expect(mockSaveVerificationRun).toHaveBeenCalledWith(
    3,
    {
      status: result.status,
      result: {
        ...result,
        comparisonRange: { baseSha, headSha },
        comparisonCommitHeadSha: headSha,
        comparisonCommitShas: [],
      },
    },
    snapshotIds,
    undefined,
  )
  expect(result).not.toHaveProperty('comparisonRange')
})

it('persists compared commit SHAs for reports when a transformed compare cache is reused', async () => {
  const commitsBetween: VerificationInput['commitsBetween'] = ['c'.repeat(40), 'd'.repeat(40)].map((sha) => ({
    sha,
    message: 'commit',
    authorUsername: 'author',
    authorDate: '2026-01-01T00:00:00Z',
    isMergeCommit: false,
    parentShas: [],
    htmlUrl: `https://github.com/navikt/nda/commit/${sha}`,
    pr: null,
  }))

  await storeVerificationResult(3, result, snapshotIds, { commitSha: headSha, previousDeployment, commitsBetween })

  expect(mockSaveVerificationRun.mock.calls[0][1].result.comparisonCommitHeadSha).toBe(headSha)
  expect(mockSaveVerificationRun.mock.calls[0][1].result.comparisonCommitShas).toEqual(['c'.repeat(40), 'd'.repeat(40)])
})

it('preserves identical base and head for same-SHA comparisons', async () => {
  await storeVerificationResult(3, result, snapshotIds, { commitSha: baseSha, previousDeployment })
  expect(mockSaveVerificationRun.mock.calls[0][1].result.comparisonRange).toEqual({ baseSha, headSha: baseSha })
})

it('persists coauthor lookup evidence before updating an unapproved deployment', async () => {
  const coauthorLookup = { repository: 'navikt/example', githubRepoId: '12', shas: [baseSha] }
  await storeVerificationResult(3, result, snapshotIds, { commitSha: baseSha, previousDeployment }, undefined, {
    repository: coauthorLookup.repository,
    commitsBetween: [],
    coauthorLookup,
  })

  expect(mockSaveVerificationRun.mock.calls[0][1].result).toMatchObject({
    coauthorLookup,
    comparisonCommitHeadSha: baseSha,
  })
  expect(mockSaveVerificationRun).toHaveBeenCalledBefore(mockQuery)
})

it.each([1, 2])('records diagnostic sibling source only for a different app (source app %i)', async (sourceApp) => {
  await storeVerificationResult(3, result, snapshotIds, {
    commitSha: headSha,
    monitoredAppId: 1,
    previousDeployment: { ...previousDeployment, monitoredAppId: sourceApp, fourEyesStatus: 'unverified_commits' },
  })
  expect(mockSaveVerificationRun.mock.calls[0][1].result.siblingSource).toEqual(
    sourceApp === 1 ? undefined : { deploymentId: 2, monitoredAppId: 2, status: 'unverified_commits' },
  )
})

it.each([
  { previousDeployment: null },
  { previousDeployment: { ...previousDeployment, commitSha: '' } },
  { commitSha: '' },
  { commitSha: headSha.slice(0, 7) },
  { previousDeployment: { ...previousDeployment, commitSha: baseSha.slice(0, 7) } },
  { commitSha: 'g'.repeat(40) },
  { previousDeployment: { ...previousDeployment, commitSha: 'g'.repeat(40) } },
  { commitSha: 'b'.repeat(39) },
  { commitSha: 'b'.repeat(41) },
  { commitSha: `${headSha}\n` },
  { commitSha: ` ${headSha}` },
  { commitSha: 'refs/heads/main' },
  { previousDeploymentLookupFailed: true },
  { previousDeploymentRateLimited: true },
])('persists no interval when input does not establish both ends: %j', async (override) => {
  const input: Pick<
    VerificationInput,
    'commitSha' | 'previousDeployment' | 'previousDeploymentLookupFailed' | 'previousDeploymentRateLimited'
  > = { commitSha: headSha, previousDeployment, ...override }
  await storeVerificationResult(3, result, snapshotIds, input)
  expect(mockSaveVerificationRun.mock.calls[0][1].result.comparisonRange).toBeNull()
  expect(mockSaveVerificationRun.mock.calls[0][1].status).toBe(result.status)
})

it('accepts full hexadecimal SHAs without changing their input values', async () => {
  const uppercaseHead = headSha.toUpperCase()
  await storeVerificationResult(3, result, snapshotIds, { commitSha: uppercaseHead, previousDeployment })
  expect(mockSaveVerificationRun.mock.calls[0][1].result.comparisonRange).toEqual({
    baseSha,
    headSha: uppercaseHead,
  })
})
