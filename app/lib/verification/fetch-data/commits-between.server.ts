import { getLatestCommitRawSnapshot } from '~/db/github-data/commit-raw-snapshots.server'
import {
  getDerivedCompareDataFromRawSnapshot,
  getLatestCompareSnapshot,
  saveCommitSnapshot,
  saveCompareRawSnapshot,
  saveCompareSnapshot,
} from '~/db/github-data.server'
import { isFullCommitSha } from '~/lib/git-constants'
import { getCommitsBetween, haveSameCommitTree } from '~/lib/github'
import { logger } from '~/lib/logger.server'
import {
  type FetchOptions,
  fetchOrRefreshMergedPrData,
  findPrForCommit,
  getCachedPrData,
  mapPrDataToVerificationTypes,
} from '../fetch-data/pr-data.server'
import type { CompareData, CompareSummary, VerificationInput } from '../types'

export function resolveNoDiffDetection(
  compareData: CompareData,
  fromSha: string,
  toSha: string,
  hasSameTree: boolean | null,
): { noDiffDetected: boolean; shouldPersistCompare: boolean } {
  const isEmptyCompare = compareData.commits.length === 0 && compareData.compare.changedFiles === 0
  const shouldTryTreeFallback = isEmptyCompare && compareData.compare.status !== 'identical' && fromSha !== toSha
  const noDiffDetected = isEmptyCompare && (compareData.compare.status === 'identical' || hasSameTree === true)
  const shouldPersistCompare = !shouldTryTreeFallback || hasSameTree !== null
  return { noDiffDetected, shouldPersistCompare }
}

async function compareTrees(
  owner: string,
  repo: string,
  fromSha: string,
  toSha: string,
  githubRepoId?: string | number,
): Promise<boolean | null> {
  if (githubRepoId != null && isFullCommitSha(fromSha) && isFullCommitSha(toSha)) {
    const [base, head] = await Promise.all([
      getLatestCommitRawSnapshot(owner, repo, fromSha, githubRepoId),
      getLatestCommitRawSnapshot(owner, repo, toSha, githubRepoId),
    ])
    const baseTree = (base?.data as { commit?: { tree?: { sha?: string } } } | undefined)?.commit?.tree?.sha
    const headTree = (head?.data as { commit?: { tree?: { sha?: string } } } | undefined)?.commit?.tree?.sha
    if (baseTree && headTree) return baseTree === headTree
  }
  return haveSameCommitTree(owner, repo, fromSha, toSha)
}

export async function fetchCommitsBetween(
  owner: string,
  repo: string,
  fromSha: string,
  toSha: string,
  baseBranch: string,
  _previousDeploymentDate: string,
  options?: FetchOptions,
): Promise<{
  commitsBetween: VerificationInput['commitsBetween']
  compareSummary: CompareSummary
  derivedFromRaw: boolean
  treeLookupFailed: boolean
} | null> {
  if (!options?.forceRefresh) {
    const evidenceRepoId = options?.reuseObservedEvidence ? options.githubRepoId : undefined
    const cachedCompare = evidenceRepoId == null ? await getLatestCompareSnapshot(owner, repo, fromSha, toSha) : null
    if (cachedCompare) {
      logger.info(
        `   📦 Using cached compare data (${cachedCompare.data.commits.length} commits, ${cachedCompare.data.compare.changedFiles} files)`,
      )
      return {
        commitsBetween: await buildCommitsBetweenFromCache(owner, repo, baseBranch, cachedCompare.data, options),
        compareSummary: cachedCompare.data.compare,
        derivedFromRaw: false,
        treeLookupFailed: false,
      }
    }

    const derivedCompareData =
      evidenceRepoId == null
        ? await getDerivedCompareDataFromRawSnapshot(owner, repo, fromSha, toSha)
        : isFullCommitSha(fromSha) && isFullCommitSha(toSha)
          ? await getDerivedCompareDataFromRawSnapshot(owner, repo, fromSha, toSha, evidenceRepoId)
          : null
    if (derivedCompareData) {
      logger.info(
        `   🗃️  Deriving compare data from raw snapshot (${derivedCompareData.commits.length} commits, ${derivedCompareData.compare.changedFiles} files)`,
      )

      const isEmptyCompare = derivedCompareData.commits.length === 0 && derivedCompareData.compare.changedFiles === 0
      const shouldTryTreeFallback =
        isEmptyCompare && derivedCompareData.compare.status !== 'identical' && fromSha !== toSha
      let hasSameTree: boolean | null = null
      if (shouldTryTreeFallback) {
        hasSameTree = await compareTrees(owner, repo, fromSha, toSha, evidenceRepoId)
      }

      const { noDiffDetected, shouldPersistCompare } = resolveNoDiffDetection(
        derivedCompareData,
        fromSha,
        toSha,
        hasSameTree,
      )

      const storedDerivedCompareData: CompareData = {
        ...derivedCompareData,
        compare: {
          ...derivedCompareData.compare,
          noDiffDetected,
        },
      }

      if (shouldPersistCompare) {
        await saveCompareSnapshot(owner, repo, fromSha, toSha, storedDerivedCompareData, { source: 'cached' })
      }
      return {
        commitsBetween: await buildCommitsBetweenFromCache(owner, repo, baseBranch, storedDerivedCompareData, options),
        compareSummary: storedDerivedCompareData.compare,
        derivedFromRaw: true,
        treeLookupFailed: !shouldPersistCompare,
      }
    }
  }

  logger.info(`   🌐 Fetching compare from GitHub: ${fromSha.substring(0, 7)}...${toSha.substring(0, 7)}`)
  const compareResult = await getCommitsBetween(owner, repo, fromSha, toSha)

  if (!compareResult) {
    logger.warn(`Could not fetch commits between ${fromSha} and ${toSha}`)
    return null
  }

  const { compareData, rawData, apiVersion, githubRepoId } = compareResult

  const isEmptyCompare = compareData.commits.length === 0 && compareData.compare.changedFiles === 0
  const shouldTryTreeFallback = isEmptyCompare && compareData.compare.status !== 'identical' && fromSha !== toSha
  let hasSameTree: boolean | null = null
  if (shouldTryTreeFallback) {
    hasSameTree = await haveSameCommitTree(owner, repo, fromSha, toSha)
  }

  const { noDiffDetected, shouldPersistCompare } = resolveNoDiffDetection(compareData, fromSha, toSha, hasSameTree)

  const storedCompareData: CompareData = {
    ...compareData,
    compare: {
      ...compareData.compare,
      noDiffDetected,
    },
  }

  if (shouldPersistCompare) {
    await saveCompareSnapshot(owner, repo, fromSha, toSha, storedCompareData)
  } else {
    logger.warn(
      `Skipping compare snapshot cache for ${fromSha.substring(0, 7)}...${toSha.substring(0, 7)}: tree fallback inconclusive`,
    )
  }

  await saveCompareRawSnapshot(owner, repo, githubRepoId, fromSha, toSha, rawData, apiVersion)

  for (const commit of storedCompareData.commits) {
    await saveCommitSnapshot(owner, repo, commit.sha, 'metadata', commit)
  }

  return {
    commitsBetween: await buildCommitsBetweenFromCache(owner, repo, baseBranch, storedCompareData, options),
    compareSummary: storedCompareData.compare,
    derivedFromRaw: false,
    treeLookupFailed: !shouldPersistCompare,
  }
}

const COMMIT_CONCURRENCY_LIMIT = 10

export async function buildCommitsBetweenFromCache(
  owner: string,
  repo: string,
  baseBranch: string,
  compareData: CompareData,
  options?: FetchOptions & { cacheOnly?: boolean },
): Promise<VerificationInput['commitsBetween']> {
  const cacheOnly = options?.cacheOnly ?? false
  const prFetchCache = new Map<number, Promise<Awaited<ReturnType<typeof fetchOrRefreshMergedPrData>>>>()

  const processCommit = async (commit: CompareData['commits'][0]) => {
    const { prNumber, mismatchedBaseBranches, mismatchedPrNumbers } = await findPrForCommit(
      owner,
      repo,
      commit.sha,
      baseBranch,
      {
        cacheOnly,
        forceRefresh: options?.forceRefresh,
        githubRepoId: options?.githubRepoId,
        failOnPrRefreshError: options?.failOnPrRefreshError,
        reuseObservedEvidence: options?.reuseObservedEvidence,
      },
    )

    let prData: VerificationInput['commitsBetween'][0]['pr'] = null

    if (prNumber && !options?.forceRefresh) {
      const cachedPrData = await getCachedPrData(owner, repo, prNumber, ['reviews', 'commits'], options?.githubRepoId)
      if (cachedPrData) {
        const { metadata, reviews, commits: prCommits } = mapPrDataToVerificationTypes(prNumber, cachedPrData)
        prData = {
          number: prNumber,
          title: metadata.title,
          url: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
          reviews,
          commits: prCommits,
          baseBranch: metadata.baseBranch,
          mergedBy: metadata.mergedBy?.username ?? null,
          prCreator: metadata.author.username === 'unknown' ? undefined : metadata.author.username,
        }
      }
    }

    if (prNumber && !prData && !cacheOnly) {
      let prFetch = prFetchCache.get(prNumber)
      if (!prFetch) {
        prFetch = fetchOrRefreshMergedPrData(
          owner,
          repo,
          prNumber,
          options?.forceRefresh ?? false,
          options?.includeComments ?? true,
          options?.includeReviews ?? true,
          options?.githubRepoId,
        ).catch((error) => {
          prFetchCache.delete(prNumber)
          throw error
        })
        prFetchCache.set(prNumber, prFetch)
      }
      try {
        const { metadata, reviews, commits: prCommits } = await prFetch
        prData = {
          number: prNumber,
          title: metadata.title,
          url: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
          reviews,
          commits: prCommits,
          baseBranch: metadata.baseBranch,
          mergedBy: metadata.mergedBy?.username ?? null,
          prCreator: metadata.author.username === 'unknown' ? undefined : metadata.author.username,
        }
      } catch (error) {
        if (options?.failOnPrRefreshError) throw error
        logger.warn(`Failed to fetch PR #${prNumber} for commit ${commit.sha}: ${error}`)
      }
    }

    return {
      sha: commit.sha,
      message: commit.message,
      authorUsername: commit.authorUsername,
      authorDate: commit.authorDate,
      isMergeCommit: commit.isMergeCommit,
      parentShas: commit.parentShas,
      htmlUrl: commit.htmlUrl,
      pr: prData,
      mismatchedBaseBranches: mismatchedBaseBranches.length > 0 ? mismatchedBaseBranches : undefined,
      mismatchedPrNumbers: mismatchedPrNumbers.length > 0 ? mismatchedPrNumbers : undefined,
    }
  }

  const results: VerificationInput['commitsBetween'] = []
  for (let i = 0; i < compareData.commits.length; i += COMMIT_CONCURRENCY_LIMIT) {
    const batch = compareData.commits.slice(i, i + COMMIT_CONCURRENCY_LIMIT)
    const batchResults = await Promise.all(batch.map(processCommit))
    results.push(...batchResults)
  }
  return results
}
