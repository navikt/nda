import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { getDeployerDeploymentsPaginated } from '~/db/deployer-stats.server'
import { getDevTeamAppsWithIssues } from '~/db/deployments/home.server'
import { getAppDeploymentStatsBatch } from '~/db/deployments/stats.server'
import { saveVerificationRun } from '~/db/github-data.server'
import { collectCommitCoauthors } from '~/lib/github/commit-coauthors.server'
import { syncDeploymentCoauthors } from '~/lib/sync/commit-coauthor-sync.server'
import { seedApp, truncateAllTables } from './helpers'

vi.mock('~/lib/github/commit-coauthors.server', () => ({ collectCommitCoauthors: vi.fn() }))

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

async function seedDeployment(
  monitoredAppId: number,
  teamSlug: string,
  fourEyesStatus: string,
  deployerUsername: string,
): Promise<number> {
  const naisId = `dep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO deployments (
       monitored_app_id, nais_deployment_id, team_slug, app_name, environment_name,
       commit_sha, created_at, four_eyes_status, deployer_username
     ) VALUES ($1, $2, $3, 'app', 'prod', $4, NOW(), $5, $6)
     RETURNING id`,
    [monitoredAppId, naisId, teamSlug, `sha-${naisId}`, fourEyesStatus, deployerUsername],
  )
  return rows[0].id
}

describe('getDevTeamAppsWithIssues deployer filter', () => {
  it('app-scope (no filter) counts every deployment regardless of deployer', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-x', appName: 'svc', environment: 'prod' })
    await seedDeployment(appId, 'team-x', 'direct_push', 'alice')
    await seedDeployment(appId, 'team-x', 'direct_push', 'bob')
    await seedDeployment(appId, 'team-x', 'direct_push', 'outsider')

    const apps = await getDevTeamAppsWithIssues(['team-x'])
    expect(apps).toHaveLength(1)
    expect(apps[0].without_four_eyes).toBe(3)
  })

  it('person-scope restricts deployment counts to the given GitHub usernames', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-x', appName: 'svc', environment: 'prod' })
    await seedDeployment(appId, 'team-x', 'direct_push', 'alice')
    await seedDeployment(appId, 'team-x', 'direct_push', 'bob')
    await seedDeployment(appId, 'team-x', 'direct_push', 'outsider')

    const apps = await getDevTeamAppsWithIssues(['team-x'], undefined, ['alice', 'bob'])
    expect(apps).toHaveLength(1)
    expect(apps[0].without_four_eyes).toBe(2)
  })

  it('person-scope filters missing_goal_links the same way', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-x', appName: 'svc', environment: 'prod' })
    await seedDeployment(appId, 'team-x', 'approved_pr', 'alice')
    await seedDeployment(appId, 'team-x', 'approved_pr', 'alice')
    await seedDeployment(appId, 'team-x', 'approved_pr', 'outsider')

    const personScope = await getDevTeamAppsWithIssues(['team-x'], undefined, ['alice'])
    expect(personScope[0].missing_goal_links).toBe(2)

    const appScope = await getDevTeamAppsWithIssues(['team-x'])
    expect(appScope[0].missing_goal_links).toBe(3)
  })

  it('includes unapproved coauthored deployments once in follow-up but not as missing goal links', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-x', appName: 'svc', environment: 'prod' })
    const unapproved = await seedDeployment(appId, 'team-x', 'direct_push', 'outsider')
    const both = await seedDeployment(appId, 'team-x', 'direct_push', 'glad-fjord')
    const approved = await seedDeployment(appId, 'team-x', 'approved', 'outsider')
    const pending = await seedDeployment(appId, 'team-x', 'pending', 'outsider')
    await seedDeployment(appId, 'team-x', 'direct_push', 'outsider')
    await pool.query(`UPDATE deployments SET commit_coauthor_usernames = '{glad-fjord}' WHERE id = ANY($1)`, [
      [unapproved, both, approved, pending],
    ])

    const apps = await getDevTeamAppsWithIssues(['team-x'], undefined, ['Glad-Fjord'])
    expect(apps[0]).toMatchObject({ without_four_eyes: 2, missing_goal_links: 1, pending_verification: 0 })
    const stats = await getAppDeploymentStatsBatch([{ id: appId }], ['Glad-Fjord'], { includeCoauthorFollowUp: true })
    expect(stats.get(appId)).toMatchObject({ without_four_eyes: 2, missing_goal_links: 1 })

    const result = await getDeployerDeploymentsPaginated('Glad-Fjord', 1, 20)
    expect(result.total).toBe(2)
    expect(result.deployments.map(({ id }) => id)).toEqual(expect.arrayContaining([unapproved, both]))
  })

  it('retries a finalized unapproved deployment without repeating successful empty lookups', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-x', appName: 'svc', environment: 'prod' })
    const unavailable = await seedDeployment(appId, 'team-x', 'unauthorized_branch', 'outsider')
    const empty = await seedDeployment(appId, 'team-x', 'unverified_commits', 'outsider')
    const old = await seedDeployment(appId, 'team-x', 'unverified_commits', 'outsider')
    const approved = await seedDeployment(appId, 'team-x', 'approved', 'outsider')
    const pending = await seedDeployment(appId, 'team-x', 'pending', 'outsider')
    const stale = await seedDeployment(appId, 'team-x', 'unverified_commits', 'outsider')
    const sha = 'a'.repeat(40)
    const otherSha = 'b'.repeat(40)
    await pool.query(`UPDATE deployments SET commit_coauthor_usernames = NULL WHERE id = $1`, [old])
    await pool.query(`UPDATE deployments SET commit_sha = $1 WHERE monitored_app_id = $2`, [sha, appId])
    for (const id of [unavailable, empty, old, approved, pending, stale]) {
      const commitSha = id === stale ? otherSha : sha
      await saveVerificationRun(
        id,
        {
          status: id === unavailable ? 'unauthorized_branch' : 'unverified_commits',
          result: {
            comparisonCommitHeadSha: commitSha,
            coauthorLookup: {
              repository: 'navikt/example',
              githubRepoId: String(id),
              ...(id === unavailable
                ? { comparisonRange: { baseSha: otherSha, headSha: commitSha } }
                : { shas: [commitSha] }),
            },
          },
        },
        { prSnapshotIds: [], commitSnapshotIds: [] },
        pool,
      )
    }

    const lookup = vi.mocked(collectCommitCoauthors)
    lookup.mockReset().mockImplementation(async ({ githubRepoId }) => {
      if (githubRepoId === String(empty)) return []
      throw new Error('Temporary GitHub error')
    })
    await syncDeploymentCoauthors(appId)
    expect(lookup.mock.calls.map(([work]) => work.githubRepoId)).toEqual([String(unavailable), String(empty)])
    const failure = await pool.query(
      'SELECT commit_coauthor_attempts, commit_coauthors_checked_at FROM deployments WHERE id = $1',
      [unavailable],
    )
    expect(failure.rows[0]).toEqual({ commit_coauthor_attempts: 1, commit_coauthors_checked_at: null })

    lookup.mockReset().mockResolvedValue(['glad-fjord'])
    await syncDeploymentCoauthors(appId)
    await syncDeploymentCoauthors(appId)
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        githubRepoId: String(unavailable),
        comparisonRange: { baseSha: otherSha, headSha: sha },
      }),
      expect.any(Function),
    )
    const result = await getDeployerDeploymentsPaginated('Glad-Fjord', 1, 20)
    expect(result.deployments.map(({ id }) => id)).toEqual([unavailable])
    expect(result.deployments[0].four_eyes_status).toBe('unauthorized_branch')
  })

  it('empty deployerUsernames array yields zero deployment counts', async () => {
    const appId = await seedApp(pool, { teamSlug: 'team-x', appName: 'svc', environment: 'prod' })
    await seedDeployment(appId, 'team-x', 'direct_push', 'alice')
    await pool.query(
      `INSERT INTO repository_alerts (monitored_app_id, detected_github_owner, detected_github_repo_name, status)
       VALUES ($1, 'navikt', 'svc', 'open')`,
      [appId],
    )

    const apps = await getDevTeamAppsWithIssues(['team-x'], undefined, [])
    expect(apps).toHaveLength(1)
    expect(apps[0].without_four_eyes).toBe(0)
    expect(apps[0].missing_goal_links).toBe(0)
    expect(apps[0].alert_count).toBe(1)
  })
})
