import { APPROVED_STATUSES_SQL, NON_DIFFABLE_STATUSES_SQL, UNAUTHORIZED_STATUSES_SQL } from '~/lib/four-eyes-status'
import { repositoryDeploymentSql } from './repository-deployment-sql'

export const PREVIOUS_DEPLOYMENT_PAGE_SIZE = 20
export const PREVIOUS_DEPLOYMENT_MAX_PAGES = 50

export function previousDeploymentCandidateSql(repositoryId: string, currentPosition: string): string {
  return `(d.created_at, d.id) < (${currentPosition})
    AND ${repositoryDeploymentSql(repositoryId)}
    AND d.commit_sha IS NOT NULL
    AND d.four_eyes_status NOT IN (${NON_DIFFABLE_STATUSES_SQL})
    AND d.four_eyes_status NOT IN (${UNAUTHORIZED_STATUSES_SQL})
    AND d.commit_sha !~ '^refs/'`
}

export function nearbyApprovedDeploymentSql(
  repositoryId: string,
  current: { id: string; appId: string; createdAt: string },
): string {
  return `d.monitored_app_id = ${current.appId}
    AND ${repositoryDeploymentSql(repositoryId)}
    AND d.id != ${current.id}
    AND d.four_eyes_status IN (${APPROVED_STATUSES_SQL})
    AND d.created_at BETWEEN (${current.createdAt} - interval '30 minutes')
                         AND (${current.createdAt} + interval '30 minutes')`
}
