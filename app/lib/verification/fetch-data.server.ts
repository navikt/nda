import { findRepositoryForApp } from '~/db/application-repositories.server'
import { pool } from '~/db/connection.server'
import { getLatestCommitRawSnapshot } from '~/db/github-data/commit-raw-snapshots.server'
import { nearbyApprovedDeploymentSql } from '~/db/previous-deployment-sql'
import {
  getEffectiveSettingsForApp,
  getEffectiveSettingsForRepository,
  getRepositoryIdByGithubRepoId,
  isCurrentOrHistoricalNameForRepositoryId,
} from '~/db/repositories.server'
import {
  automaticChecksBasisSql,
  type BranchObservation,
  recordAutomaticChecksOutcome,
  saveBranchObservation,
} from '~/db/verification-observations.server'
import { isFullCommitSha } from '~/lib/git-constants'
import { getBranchFromWorkflowRun, getSingleCommitMessage, isCommitOnBranch } from '~/lib/github'
import { getGitHubRetryAt } from '~/lib/github/client.server'
import {
  getRepositoryId,
  getRepositoryIdentityById,
  getWorkflowRunLookup,
  isCommitMissingOnGitHub,
  parseWorkflowRunUrl,
  type WorkflowRunResolution,
} from '~/lib/github/git.server'
import { logger, runWithOperationStepLogContext } from '~/lib/logger.server'
import { buildBranchMismatch } from './branch-mismatch'
import { fetchCommitChecks, getCachedCommitChecks } from './fetch-data/commit-checks.server'
import { fetchCommitsBetween } from './fetch-data/commits-between.server'
import { type FetchOptions, fetchDeployedPrData } from './fetch-data/pr-data.server'
import { getPreviousDeployment, preferRootApprovedSibling } from './fetch-data/previous-deployment.server'
import { fetchWorkflowTriggerConfig } from './fetch-data/workflow-triggers.server'
import type { RepositoryStatus } from './types'
import {
  type CompareSummary,
  CURRENT_SCHEMA_VERSION,
  DeploymentCommitNotFoundError,
  type ImplicitApprovalSettings,
  type VerificationInput,
} from './types'

export async function fetchVerificationData(
  deploymentId: number,
  commitSha: string,
  repository: string,
  environmentName: string,
  baseBranchInput: string,
  monitoredAppId: number,
  options?: FetchOptions & { skipMissingCommit?: boolean },
  triggerUrl?: string | null,
  repositoryId?: number,
  resolvedWorkflowRun?: WorkflowRunResolution,
): Promise<VerificationInput> {
  let baseBranch = baseBranchInput
  let [owner, repo] = repository.split('/')
  if (!owner || !repo) {
    throw new Error(`Invalid repository format: ${repository}`)
  }

  const deploymentResult = await pool.query<{
    deployment_source: string
    repository_id: number | null
    trigger_url: string | null
    unavailable_workflow_url: string | null
    workflow_may_have_expired: boolean
    automatic_branch_observation: BranchObservation | null
    automatic_checks_basis: string | null
    automatic_checks_input: string
    repository_default_branch: string | null
    branch_name: string | null
    workflow_trigger_config: VerificationInput['workflowTrigger'] | null
  }>(
    `SELECT d.deployment_source, d.repository_id, d.trigger_url, d.unavailable_workflow_url,
            d.automatic_branch_observation, d.automatic_checks_basis, ${automaticChecksBasisSql} AS automatic_checks_input,
            r.default_branch AS repository_default_branch, d.branch_name, d.workflow_trigger_config,
            d.created_at <= CURRENT_TIMESTAMP - 90 * INTERVAL '24 hours' AS workflow_may_have_expired
     FROM deployments d
     LEFT JOIN repositories r ON r.id = d.repository_id
     WHERE d.id = $1`,
    [deploymentId],
  )
  const deployment = deploymentResult.rows[0]
  if (!deployment) {
    throw new Error(`Deployment ${deploymentId} not found`)
  }
  if (deployment.deployment_source === 'nais_apply' && deployment.repository_id === null) {
    throw new Error(`Cannot verify Nais Apply deployment ${deploymentId} without an immutable repository association`)
  }

  const deploymentRepositoryId =
    (deployment.deployment_source === 'nais_apply'
      ? deployment.repository_id
      : (repositoryId ?? deployment.repository_id)) ?? undefined

  const appSettings =
    deploymentRepositoryId != null
      ? await getEffectiveSettingsForRepository(deploymentRepositoryId, monitoredAppId)
      : await getAppSettings(monitoredAppId)

  const repoCheck = await findRepositoryForApp(monitoredAppId, owner, repo, deploymentRepositoryId)
  const repositoryStatus: RepositoryStatus = repoCheck.repository
    ? (repoCheck.repository.status as RepositoryStatus)
    : 'unknown'
  const githubRepoId = repoCheck.repository?.github_repo_id ?? null
  const canonicalRepositoryId = githubRepoId ? await getRepositoryIdByGithubRepoId(githubRepoId) : null
  const automatic = options?.skipMissingCommit === true
  const observation = automatic && githubRepoId ? deployment.automatic_branch_observation : null
  if (deployment.deployment_source === 'nais_apply') {
    const numericGithubRepoId = Number(githubRepoId)
    const cachedIdentity =
      observation &&
      observation.githubRepoId === githubRepoId &&
      observation.owner === repoCheck.effectiveOwner &&
      observation.repo === repoCheck.effectiveRepo &&
      observation.branch === deployment.repository_default_branch
        ? {
            id: numericGithubRepoId,
            owner: observation.owner,
            name: observation.repo,
            defaultBranch: observation.branch,
          }
        : null
    const identity =
      githubRepoId && Number.isSafeInteger(numericGithubRepoId)
        ? (cachedIdentity ?? (await getRepositoryIdentityById(numericGithubRepoId)))
        : null
    if (!identity || String(identity.id) !== githubRepoId) {
      throw new Error(`Cannot resolve the GitHub repository for Nais Apply deployment ${deploymentId}`)
    }
    owner = identity.owner
    repo = identity.name
    if (!identity.defaultBranch) {
      throw new Error(`Cannot verify Nais Apply deployment ${deploymentId} without the GitHub default branch`)
    }
    baseBranch = identity.defaultBranch
  } else if (deploymentRepositoryId != null && repoCheck.repository) {
    owner = repoCheck.effectiveOwner
    repo = repoCheck.effectiveRepo
  }

  const verificationOptions = automatic
    ? { ...options, reuseObservedEvidence: true, ...(githubRepoId ? { githubRepoId } : {}) }
    : deployment.deployment_source === 'nais_apply' && githubRepoId
      ? { ...options, githubRepoId }
      : options
  const cachedBranch =
    observation &&
    observation.owner === owner &&
    observation.repo === repo &&
    observation.githubRepoId === githubRepoId &&
    observation.commitSha === commitSha &&
    observation.branch === baseBranch
      ? observation.outcome
      : undefined
  if (
    automatic &&
    githubRepoId &&
    cachedBranch === undefined &&
    deployment.deployment_source !== 'nais_apply' &&
    String(await getRepositoryId(owner, repo)) !== githubRepoId
  ) {
    throw new Error(`Cannot confirm the GitHub repository for deployment ${deploymentId}`)
  }
  const branchOutcome =
    cachedBranch ??
    (await isCommitOnBranch(owner, repo, commitSha, baseBranch)) ??
    (automatic && (await isCommitMissingOnGitHub(owner, repo, commitSha)) ? 'missing' : null)
  if (automatic && githubRepoId && cachedBranch === undefined && branchOutcome !== null) {
    await saveBranchObservation(deploymentId, {
      owner,
      repo,
      githubRepoId,
      commitSha,
      branch: baseBranch,
      outcome: branchOutcome,
    })
  }
  if (branchOutcome === 'missing') {
    throw new DeploymentCommitNotFoundError(`GitHub could not find deployment commit ${commitSha} in ${owner}/${repo}`)
  }
  const commitOnBaseBranch = branchOutcome

  let previousDeploymentAncestryLookupFailed = false
  const previousDeploymentResult =
    githubRepoId && canonicalRepositoryId
      ? await getPreviousDeployment(
          deploymentId,
          owner,
          repo,
          githubRepoId,
          appSettings.auditStartYear,
          commitSha,
          () => {
            previousDeploymentAncestryLookupFailed = true
          },
          automatic,
        )
      : null
  const previousDeploymentRateLimited = previousDeploymentResult === 'rate_limited'
  const previousDeployment = previousDeploymentRateLimited
    ? null
    : await preferRootApprovedSibling(previousDeploymentResult, commitSha, githubRepoId, monitoredAppId, deploymentId)
  previousDeploymentAncestryLookupFailed &&= previousDeployment === null
  const previousDeploymentLookupFailed =
    (repositoryStatus === 'active' && (!githubRepoId || !canonicalRepositoryId)) || previousDeploymentRateLimited

  const deployedPrResult = await fetchDeployedPrData(owner, repo, commitSha, baseBranch, verificationOptions)
  const deployedPr = deployedPrResult.deployedPr

  let commitsBetween: VerificationInput['commitsBetween'] = []
  let compareSummary: CompareSummary | null = null
  let compareFailed = false
  let compareTreeLookupFailed = false
  let compareDerivedFromRaw = false
  if (previousDeployment) {
    const result = await fetchCommitsBetween(
      owner,
      repo,
      previousDeployment.commitSha,
      commitSha,
      baseBranch,
      previousDeployment.createdAt,
      verificationOptions,
    )
    if (result === null) {
      compareFailed = true
    } else {
      commitsBetween = result.commitsBetween
      compareSummary = result.compareSummary
      compareDerivedFromRaw = result.derivedFromRaw
      compareTreeLookupFailed = result.treeLookupFailed
    }
  }
  const noDiffAlreadyConfirmed = compareSummary?.noDiffDetected === true
  const currentDeploymentSql = {
    id: '$1',
    appId: '(SELECT monitored_app_id FROM deployments WHERE id = $1)',
    createdAt: '(SELECT created_at FROM deployments WHERE id = $1)',
  }

  const branchMismatch = buildBranchMismatch(
    deployedPr,
    deployedPrResult.mismatchedBaseBranches,
    deployedPrResult.mismatchedPrNumbers,
    commitsBetween,
    baseBranch,
  )

  let nearbyApprovedDeployWithSameCommit: VerificationInput['nearbyApprovedDeployWithSameCommit']
  if (
    previousDeployment &&
    commitsBetween.length === 0 &&
    !compareFailed &&
    commitSha !== previousDeployment.commitSha &&
    !noDiffAlreadyConfirmed
  ) {
    const nearbyResult = await pool.query(
      `SELECT d.id, d.four_eyes_status
       FROM deployments d
       JOIN monitored_applications ma ON ma.id = d.monitored_app_id
       WHERE ${nearbyApprovedDeploymentSql('(SELECT id FROM repositories WHERE github_repo_id = $3)', currentDeploymentSql)}
         AND d.commit_sha = $2
       ORDER BY d.created_at DESC
       LIMIT 1`,
      [deploymentId, commitSha, githubRepoId],
    )
    if (nearbyResult.rows.length > 0) {
      nearbyApprovedDeployWithSameCommit = {
        deploymentId: nearbyResult.rows[0].id,
        status: nearbyResult.rows[0].four_eyes_status,
      }
    }
  }

  let nearbyApprovedDeploy: VerificationInput['nearbyApprovedDeploy']
  if (
    previousDeployment &&
    commitsBetween.length === 0 &&
    !compareFailed &&
    commitSha !== previousDeployment.commitSha &&
    !noDiffAlreadyConfirmed &&
    !nearbyApprovedDeployWithSameCommit
  ) {
    const nearbyAnyResult = await pool.query(
      `SELECT d.id, d.commit_sha, d.four_eyes_status
       FROM deployments d
       JOIN monitored_applications ma ON ma.id = d.monitored_app_id
       WHERE ${nearbyApprovedDeploymentSql('(SELECT id FROM repositories WHERE github_repo_id = $2)', currentDeploymentSql)}
       ORDER BY d.created_at DESC
       LIMIT 1`,
      [deploymentId, githubRepoId],
    )
    if (nearbyAnyResult.rows.length > 0) {
      nearbyApprovedDeploy = {
        deploymentId: nearbyAnyResult.rows[0].id,
        commitSha: nearbyAnyResult.rows[0].commit_sha,
        status: nearbyAnyResult.rows[0].four_eyes_status,
      }
    }
  }

  let workflowRun: WorkflowRunResolution | undefined = resolvedWorkflowRun
  const workflowAlreadyObserved = automatic && deployment.automatic_checks_basis === deployment.automatic_checks_input
  if (!workflowRun && workflowAlreadyObserved) {
    workflowRun = {
      branchName: deployment.branch_name,
      workflowTriggerConfig: deployment.workflow_trigger_config ?? null,
    }
  }
  let lookupWorkflowRun: (() => Promise<WorkflowRunResolution>) | undefined
  const parsed =
    workflowRun === undefined && deployment.workflow_may_have_expired && triggerUrl === deployment.trigger_url
      ? parseWorkflowRunUrl(triggerUrl)
      : null
  let workflowLookupSuppressed = false
  if (
    triggerUrl &&
    parsed &&
    ((parsed.owner.toLowerCase() === owner.toLowerCase() && parsed.repo.toLowerCase() === repo.toLowerCase()) ||
      (canonicalRepositoryId !== null &&
        (await isCurrentOrHistoricalNameForRepositoryId(canonicalRepositoryId, parsed.owner, parsed.repo))))
  ) {
    workflowLookupSuppressed =
      !options?.retryUnavailableWorkflowRun && deployment.unavailable_workflow_url === triggerUrl
    if (workflowLookupSuppressed) {
      workflowRun = { branchName: null, workflowTriggerConfig: null }
    } else {
      let lookup: Promise<WorkflowRunResolution> | undefined
      lookupWorkflowRun = () =>
        (lookup ??= (async () => {
          const { resolution, status } = await runWithOperationStepLogContext(
            { operation_step: 'lookup_workflow_run' },
            () => getWorkflowRunLookup(owner, repo, triggerUrl),
          )
          if (
            status !== 'unknown' ||
            (deployment.unavailable_workflow_url && deployment.unavailable_workflow_url !== triggerUrl)
          ) {
            const unavailableUrl = status === 'not_found' ? triggerUrl : null
            await runWithOperationStepLogContext({ operation_step: 'persist_workflow_availability' }, async () => {
              const details = {
                deployment_id: deploymentId,
                github_repo: `${owner}/${repo}`,
                github_workflow_run_id: parsed.runId,
              }
              try {
                const { rowCount } = await pool.query(
                  `UPDATE deployments SET unavailable_workflow_url = $3
                   WHERE id = $1 AND trigger_url = $2 AND unavailable_workflow_url IS DISTINCT FROM $3`,
                  [deploymentId, triggerUrl, unavailableUrl],
                )
                if (status === 'not_found') {
                  logger.info('Deployment workflow availability checked', {
                    ...details,
                    workflow_marker_outcome: rowCount ? 'saved' : 'unchanged',
                  })
                }
              } catch {
                logger.warn('Could not save deployment workflow availability', {
                  ...details,
                  workflow_marker_outcome: 'write_failed',
                  stack_trace: new Error('Workflow availability write failed').stack,
                })
              }
            })
          }
          return resolution
        })())
    }
  }

  const fallbackLookupContext = {
    operation_step: 'lookup_workflow_run',
    workflow_marker_ineligible_reason: !deployment.workflow_may_have_expired
      ? 'deployment_under_90_days'
      : triggerUrl !== deployment.trigger_url
        ? 'trigger_url_changed'
        : 'trigger_url_not_in_repository',
  } as const

  const detectedBranchName: string | undefined =
    deployedPr?.metadata.headBranch ??
    (workflowRun
      ? workflowRun.branchName
      : lookupWorkflowRun
        ? (await lookupWorkflowRun()).branchName
        : await runWithOperationStepLogContext(fallbackLookupContext, () =>
            getBranchFromWorkflowRun(owner, repo, triggerUrl),
          )) ??
    undefined

  const workflowTrigger = await runWithOperationStepLogContext(fallbackLookupContext, () =>
    fetchWorkflowTriggerConfig(
      deploymentId,
      owner,
      repo,
      triggerUrl,
      workflowLookupSuppressed ? undefined : options,
      workflowRun ?? lookupWorkflowRun,
    ),
  )

  const rawFirstCommitMessage = await resolveRawCommitMessage({
    deployedPr,
    commitsBetween,
    previousDeployment,
    owner,
    repo,
    commitSha,
    githubRepoId: automatic ? githubRepoId : null,
  })
  const detectedTitle: string | undefined = rawFirstCommitMessage
    ? rawFirstCommitMessage.split('\n')[0].trim().slice(0, 500) || undefined
    : undefined

  let commitChecks: VerificationInput['commitChecks']
  let commitChecksAttempted: boolean | undefined
  if (!options?.forceRefresh) {
    const cached = await getCachedCommitChecks(deploymentId)
    const differentChecksInput =
      automatic &&
      deployment.automatic_checks_basis != null &&
      deployment.automatic_checks_basis !== deployment.automatic_checks_input
    if (cached.isCached && !differentChecksInput) {
      commitChecks = cached.commitChecks
      commitChecksAttempted = true
    }
  }
  if (
    commitChecksAttempted === undefined &&
    (!automatic || deployment.automatic_checks_basis !== deployment.automatic_checks_input)
  ) {
    const fetched = await fetchCommitChecks(
      owner,
      repo,
      commitSha,
      deployedPr?.metadata.headSha,
      workflowTrigger?.checkSuiteId,
    )
    commitChecks = fetched.commitChecks
    commitChecksAttempted = fetched.attempted
    if (automatic) {
      await recordAutomaticChecksOutcome(
        deploymentId,
        deployment.automatic_checks_input,
        fetched.outcome,
        0,
        getGitHubRetryAt(),
        fetched.commitChecks,
      )
    }
  }

  return {
    deploymentId,
    commitSha,
    repository: `${owner}/${repo}`,
    githubRepoId,
    environmentName,
    baseBranch,
    repositoryStatus,
    commitOnBaseBranch,
    detectedBranchName: detectedBranchName ?? undefined,
    detectedTitle,
    auditStartYear: appSettings.auditStartYear,
    implicitApprovalSettings: appSettings.implicitApprovalSettings,
    monitoredAppId,
    previousDeployment,
    previousDeploymentLookupFailed,
    previousDeploymentRateLimited,
    previousDeploymentAncestryLookupFailed,
    automaticPreviousDeploymentId:
      automatic && previousDeploymentResult !== 'rate_limited' ? (previousDeploymentResult?.id ?? null) : undefined,
    deployedPr,
    commitsBetween,
    compareFailed,
    compareTreeLookupFailed,
    compareSummary,
    nearbyApprovedDeployWithSameCommit,
    nearbyApprovedDeploy,
    branchMismatch,
    workflowTrigger,
    commitChecks,
    commitChecksAttempted,
    dataFreshness: {
      deployedPrFetchedAt: deployedPr ? new Date() : null,
      commitsFetchedAt: commitsBetween.length > 0 ? new Date() : null,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      prDerivedFromRaw: deployedPrResult.derivedFromRaw,
      compareDerivedFromRaw,
    },
  }
}

export { fetchCommitChecks, refreshCommitChecksOnly } from './fetch-data/commit-checks.server'
export { buildCommitsBetweenFromCache, resolveNoDiffDetection } from './fetch-data/commits-between.server'
export type { FetchOptions } from './fetch-data/pr-data.server'
export { findPrForCommit, getPrDataForDiff } from './fetch-data/pr-data.server'
export type { WorkflowTriggerBackfillResult } from './fetch-data/workflow-triggers.server'
export {
  backfillWorkflowTriggerConfigForAllApps,
  countDeploymentsMissingWorkflowTriggerConfig,
} from './fetch-data/workflow-triggers.server'

async function getAppSettings(monitoredAppId: number): Promise<{
  auditStartYear: number | null
  implicitApprovalSettings: ImplicitApprovalSettings
}> {
  const effective = await getEffectiveSettingsForApp(monitoredAppId)

  return {
    auditStartYear: effective.auditStartYear,
    implicitApprovalSettings: effective.implicitApprovalSettings,
  }
}

export async function resolveRawCommitMessage({
  deployedPr,
  commitsBetween,
  previousDeployment,
  owner,
  repo,
  commitSha,
  githubRepoId,
}: {
  deployedPr: VerificationInput['deployedPr']
  commitsBetween: VerificationInput['commitsBetween']
  previousDeployment: VerificationInput['previousDeployment']
  owner: string
  repo: string
  commitSha: string
  githubRepoId?: string | null
}): Promise<string | undefined> {
  if (deployedPr) return undefined
  const fromBetween = commitsBetween[0]?.message
  if (fromBetween) return fromBetween
  if (!previousDeployment) {
    if (githubRepoId && isFullCommitSha(commitSha)) {
      const snapshot = await getLatestCommitRawSnapshot(owner, repo, commitSha, githubRepoId)
      const raw = snapshot?.data as { commit?: { message?: string } } | undefined
      if (raw?.commit?.message != null) return raw.commit.message
    }
    const commitMsg = await getSingleCommitMessage(owner, repo, commitSha)
    return commitMsg ?? undefined
  }
  return undefined
}
