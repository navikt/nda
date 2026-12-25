import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { getAllLatestPrRawSnapshots, savePrRawSnapshotsBatch } from '~/db/github-data.server'
import { truncateAllTables } from './helpers'

let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
})

afterAll(async () => {
  await pool.end()
})

afterEach(async () => {
  await truncateAllTables(pool)
})

const apiVersion = { apiVersion: '2022-11-28', apiDeprecatedAt: null, apiSunsetAt: null }

describe('getAllLatestPrRawSnapshots', () => {
  it('stores searchable review comments and returns their original text to snapshot readers', async () => {
    const original = [{ id: 123, body: 'before\u0000after \\u0000', diff_hunk: 'context' }]
    const clean = [{ id: 124, body: 'literal \\u0000' }]

    await savePrRawSnapshotsBatch('navikt', 'nda', 100, 111, apiVersion, [
      { dataType: 'review_comments', data: original },
      { dataType: 'comments', data: clean },
    ])

    const { rows } = await pool.query(
      `SELECT data_type, data->0->>'body' AS body, data_original
       FROM github_pr_raw_snapshots
       WHERE github_repo_id = $1 AND pr_number = $2
       ORDER BY data_type`,
      [111, 100],
    )
    expect(rows).toEqual([
      { data_type: 'comments', body: 'literal \\u0000', data_original: null },
      { data_type: 'review_comments', body: 'beforeafter \\u0000', data_original: JSON.stringify(original) },
    ])

    const snapshots = await getAllLatestPrRawSnapshots('navikt', 'nda', 100, 111)
    expect(snapshots.get('review_comments')?.data).toEqual(original)
    expect(snapshots.get('comments')?.data).toEqual(clean)
  })

  it('returns only the latest repository id complete set when a repo has been deleted and recreated', async () => {
    await savePrRawSnapshotsBatch('navikt', 'nda', 100, 111, apiVersion, [
      { dataType: 'pr', data: { title: 'Old PR' } },
      { dataType: 'reviews', data: [{ id: 1 }] },
      { dataType: 'commits', data: [{ sha: 'old' }] },
    ])

    await savePrRawSnapshotsBatch('navikt', 'nda', 100, 222, apiVersion, [
      { dataType: 'pr', data: { title: 'New PR' } },
      { dataType: 'reviews', data: [{ id: 2 }] },
      { dataType: 'commits', data: [{ sha: 'new' }] },
    ])

    const result = await getAllLatestPrRawSnapshots('navikt', 'nda', 100)

    expect(result.size).toBe(3)
    expect(result.get('pr')?.data).toEqual({ title: 'New PR' })
    expect(result.get('reviews')?.data).toEqual([{ id: 2 }])
    expect(result.get('commits')?.data).toEqual([{ sha: 'new' }])
    for (const snapshot of result.values()) {
      expect(snapshot.githubRepoId).toBe(222)
    }
  })

  it('returns the latest fetch per data type within the current repository id', async () => {
    await savePrRawSnapshotsBatch('navikt', 'nda', 100, 111, apiVersion, [
      { dataType: 'pr', data: { title: 'First fetch' } },
    ])
    await savePrRawSnapshotsBatch('navikt', 'nda', 100, 111, apiVersion, [
      { dataType: 'pr', data: { title: 'Second fetch' } },
    ])

    const result = await getAllLatestPrRawSnapshots('navikt', 'nda', 100)

    expect(result.get('pr')?.data).toEqual({ title: 'Second fetch' })
  })

  it('uses the immutable repository ID when the stored repository name is stale', async () => {
    await savePrRawSnapshotsBatch('navikt', 'current-name', 100, 111, apiVersion, [
      { dataType: 'pr', data: { title: 'Original repository PR' } },
      { dataType: 'reviews', data: [{ id: 1 }] },
      { dataType: 'commits', data: [{ sha: 'original' }] },
    ])
    await savePrRawSnapshotsBatch('navikt', 'old-name', 100, 222, apiVersion, [
      { dataType: 'pr', data: { title: 'Replacement repository PR' } },
      { dataType: 'reviews', data: [{ id: 2 }] },
      { dataType: 'commits', data: [{ sha: 'replacement' }] },
    ])

    const result = await getAllLatestPrRawSnapshots('navikt', 'old-name', 100, 111)

    expect(result.get('pr')?.data).toEqual({ title: 'Original repository PR' })
    expect(result.get('commits')?.data).toEqual([{ sha: 'original' }])
    for (const snapshot of result.values()) {
      expect(snapshot.githubRepoId).toBe(111)
    }
  })

  it('returns an empty map when no snapshots exist', async () => {
    const result = await getAllLatestPrRawSnapshots('navikt', 'nda', 999)

    expect(result.size).toBe(0)
  })
})
