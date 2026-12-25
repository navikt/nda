import type { PrRawDataType } from '~/lib/verification/types'

type SerializedSnapshot = { dataType: PrRawDataType; json: string | undefined }
type PullRequestIdentity = { owner: string; repo: string; githubRepoId: number; prNumber: number }
type NullCharacterLocation = {
  snapshot_type: PrRawDataType
  path: string
  location: 'key' | 'value'
  comment_id?: number
}

const MAX_LOCATIONS = 20

function classifyUnicodeRejection(detail: unknown) {
  if (typeof detail !== 'string' || detail.length === 0) return 'detail_missing'
  if (detail.includes('\\u0000 cannot be converted to text')) return 'null_character'
  if (detail.startsWith('Unicode low surrogate ') || detail.startsWith('Unicode high surrogate ')) {
    return 'invalid_surrogate'
  }
  return 'other'
}

function githubId(value: unknown): number | undefined {
  if (!value || typeof value !== 'object' || !('id' in value)) return undefined
  return typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0 ? value.id : undefined
}

function visitNullCharacters(
  value: unknown,
  path: string,
  onMatch: (path: string, location: NullCharacterLocation['location']) => void,
) {
  if (typeof value === 'string') {
    if (value.includes('\u0000')) onMatch(path, 'value')
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      visitNullCharacters(item, `${path}[${index}]`, onMatch)
    })
  } else if (value !== null && typeof value === 'object') {
    Object.entries(value).forEach(([key, child], index) => {
      const fieldPath = /^[a-z][a-z0-9_]{0,63}$/.test(key) ? `${path}.${key}` : `${path}[#${index}]`
      if (key.includes('\u0000')) onMatch(fieldPath, 'key')
      visitNullCharacters(child, fieldPath, onMatch)
    })
  }
}

function locateNullCharacters(snapshots: SerializedSnapshot[]) {
  const locations: NullCharacterLocation[] = []
  const affectedTypes = new Set<PrRawDataType>()
  let locationCount = 0
  let githubPrId: number | undefined

  for (const { dataType, json } of snapshots) {
    if (json === undefined || (dataType !== 'pr' && !json.includes('\\u0000'))) continue
    const data: unknown = JSON.parse(json)
    if (dataType === 'pr') githubPrId = githubId(data)

    const scan = (value: unknown, path: string, commentId?: number) =>
      visitNullCharacters(value, path, (fieldPath, location) => {
        affectedTypes.add(dataType)
        locationCount++
        if (locations.length < MAX_LOCATIONS) {
          locations.push({
            snapshot_type: dataType,
            path: fieldPath,
            location,
            ...(commentId === undefined ? {} : { comment_id: commentId }),
          })
        }
      })

    if ((dataType === 'review_comments' || dataType === 'comments') && Array.isArray(data)) {
      data.forEach((comment, index) => {
        scan(comment, `$[${index}]`, githubId(comment))
      })
    } else {
      scan(data, '$')
    }
  }

  return {
    ...(githubPrId === undefined ? {} : { github_pr_id: githubPrId }),
    snapshot_types_with_null_character: [...affectedTypes],
    null_character_location_count: locationCount,
    null_character_locations: locations,
  }
}

export class PrRawSnapshotUnicodeError extends Error {
  private constructor(
    readonly diagnostics: {
      github_repo_id: number
      github_repo: string
      pr_number: number
      github_pr_url: string
      sql_state: string
      unicode_rejection: ReturnType<typeof classifyUnicodeRejection>
    } & ReturnType<typeof locateNullCharacters>,
    cause: Error,
  ) {
    super('PostgreSQL rejected a Unicode escape in a raw GitHub PR snapshot', { cause })
  }

  static from(
    error: unknown,
    { owner, repo, githubRepoId, prNumber }: PullRequestIdentity,
    snapshots: SerializedSnapshot[],
  ) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== '22P05') return null

    return new PrRawSnapshotUnicodeError(
      {
        github_repo_id: githubRepoId,
        github_repo: `${owner}/${repo}`,
        pr_number: prNumber,
        github_pr_url: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${prNumber}`,
        sql_state: error.code,
        unicode_rejection: classifyUnicodeRejection('detail' in error ? error.detail : undefined),
        ...locateNullCharacters(snapshots),
      },
      error,
    )
  }
}
