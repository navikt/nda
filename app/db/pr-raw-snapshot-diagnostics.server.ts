import type { PrRawDataType } from '~/lib/verification/types'

type RawSnapshot = { dataType: PrRawDataType; data: unknown }

function classifyUnicodeRejection(detail: unknown) {
  if (typeof detail !== 'string' || detail.length === 0) return 'detail_missing'
  if (detail.includes('\\u0000 cannot be converted to text')) return 'null_character'
  if (detail.startsWith('Unicode low surrogate ') || detail.startsWith('Unicode high surrogate ')) {
    return 'invalid_surrogate'
  }
  return 'other'
}

function containsNullCharacter(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000')
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) => key.includes('\u0000') || containsNullCharacter(child))
}

export class PrRawSnapshotUnicodeError extends Error {
  private constructor(
    readonly diagnostics: {
      github_repo_id: number
      pr_number: number
      sql_state: string
      unicode_rejection: ReturnType<typeof classifyUnicodeRejection>
      snapshot_types_with_null_character: PrRawDataType[]
    },
    cause: Error,
  ) {
    super('PostgreSQL rejected a Unicode escape in a raw GitHub PR snapshot', { cause })
  }

  static from(error: unknown, githubRepoId: number, prNumber: number, snapshots: RawSnapshot[]) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== '22P05') return null

    return new PrRawSnapshotUnicodeError(
      {
        github_repo_id: githubRepoId,
        pr_number: prNumber,
        sql_state: error.code,
        unicode_rejection: classifyUnicodeRejection('detail' in error ? error.detail : undefined),
        snapshot_types_with_null_character: snapshots
          .filter(({ data }) => containsNullCharacter(data))
          .map(({ dataType }) => dataType),
      },
      error,
    )
  }
}
