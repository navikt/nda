import { afterAll, describe, expect, it } from 'vitest'
import { closePool, pool } from '~/db/connection.server'
import {
  isWorkflowRunLookupSuppressed,
  recordWorkflowRunLookupSuccess,
  recordWorkflowRunNotFound,
} from '~/db/workflow-run-lookup-state.server'

const oldDeployment = new Date('2024-01-01T00:00:00Z')
const newerDeployment = new Date('2025-01-01T00:00:00Z')
const failedAt = new Date('2026-01-10T12:00:00Z')
const freshSuccess = new Date('2026-01-09T12:00:00Z')
const staleSuccess = new Date('2026-01-01T12:00:00Z')

afterAll(closePool)

describe('workflow run lookup state', () => {
  it('stops automatic lookups using fresh access evidence and clears the stop after success', async () => {
    const key = { githubRepoId: 100, installationId: 10, runId: 1000 }
    await recordWorkflowRunLookupSuccess({ ...key, runId: 1001 }, newerDeployment, freshSuccess)
    expect(await recordWorkflowRunNotFound(key, oldDeployment, failedAt)).toBe(true)
    expect(await isWorkflowRunLookupSuppressed(key)).toBe(true)
    expect(await isWorkflowRunLookupSuppressed({ ...key, runId: 1002 })).toBe(false)

    await recordWorkflowRunLookupSuccess(key, oldDeployment, new Date('2026-01-11T12:00:00Z'))
    expect(await isWorkflowRunLookupSuppressed(key)).toBe(false)
  })

  it('does not stop for stale evidence, the same run, or evidence from another repo or installation', async () => {
    const key = { githubRepoId: 200, installationId: 20, runId: 2000 }
    await recordWorkflowRunLookupSuccess({ ...key, runId: 2001 }, newerDeployment, staleSuccess)
    await recordWorkflowRunLookupSuccess({ ...key, githubRepoId: 201, runId: 2002 }, newerDeployment, freshSuccess)
    await recordWorkflowRunLookupSuccess({ ...key, installationId: 21, runId: 2003 }, newerDeployment, freshSuccess)
    await recordWorkflowRunLookupSuccess(key, newerDeployment, freshSuccess)

    expect(await recordWorkflowRunNotFound(key, oldDeployment, failedAt)).toBe(false)
    expect(await isWorkflowRunLookupSuppressed(key)).toBe(false)
  })

  it('does not suppress a run when an older 404 overlaps an uncommitted newer success', async () => {
    const key = { githubRepoId: 400, installationId: 40, runId: 4000 }
    const laterSuccess = new Date('2026-01-11T12:00:00Z')
    await recordWorkflowRunLookupSuccess({ ...key, runId: 4001 }, newerDeployment, freshSuccess)
    const client = await pool.connect()
    const pending: Promise<boolean>[] = []

    try {
      await client.query('BEGIN')
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const pid = rows[0].pid
      await client.query(
        `INSERT INTO github_workflow_run_lookup_state
           (github_repo_id, installation_id, run_id, deployment_created_at, fetched_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [key.githubRepoId, key.installationId, key.runId, oldDeployment, laterSuccess],
      )

      const failure = recordWorkflowRunNotFound(key, oldDeployment, failedAt)
      pending.push(failure)
      await expect
        .poll(async () => {
          const { rows } = await pool.query<{ blocked: boolean }>(
            'SELECT EXISTS (SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked',
            [pid],
          )
          return rows[0]?.blocked
        })
        .toBe(true)
      await client.query('COMMIT')

      expect(await failure).toBe(false)
      expect(await isWorkflowRunLookupSuppressed(key)).toBe(false)
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await Promise.allSettled(pending)
    }
  })

  it('preserves newer deployment evidence when the same run is fetched for an older deployment', async () => {
    const key = { githubRepoId: 500, installationId: 50, runId: 5000 }
    const evidenceKey = { ...key, runId: 5001 }
    await recordWorkflowRunLookupSuccess(evidenceKey, newerDeployment, staleSuccess)
    await recordWorkflowRunLookupSuccess(evidenceKey, oldDeployment, freshSuccess)

    expect(await recordWorkflowRunNotFound(key, oldDeployment, failedAt)).toBe(true)
    expect(await isWorkflowRunLookupSuppressed(key)).toBe(true)
  })

  it('backs off instead of stopping for a recent deployment', async () => {
    const key = { githubRepoId: 300, installationId: 30, runId: 3000 }
    const now = new Date()
    const recentDeployment = new Date(now.getTime() - 60_000)
    await recordWorkflowRunLookupSuccess({ ...key, runId: 3001 }, now, now)

    expect(await recordWorkflowRunNotFound(key, recentDeployment, now)).toBe(false)
    expect(await isWorkflowRunLookupSuppressed(key)).toBe(true)
  })
})
