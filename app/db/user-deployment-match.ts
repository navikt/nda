import { notApprovedWhereClause } from '~/lib/four-eyes-status'

export function userDeploymentMatchSql(paramIndex: number): string {
  return `(LOWER(d.deployer_username) = LOWER($${paramIndex}) OR d.pr_creator_username = LOWER($${paramIndex}))`
}

export function userDeploymentMatchAnySql(paramIndex: number, tableAlias = 'd'): string {
  const t = tableAlias ? `${tableAlias}.` : ''
  return `(LOWER(${t}deployer_username) = ANY($${paramIndex}::text[]) OR ${t}pr_creator_username = ANY($${paramIndex}::text[]))`
}

export function userDeploymentFollowUpMatchSql(paramIndex: number): string {
  return `(${userDeploymentMatchSql(paramIndex)} OR
    (${notApprovedWhereClause('d.four_eyes_status')}
     AND d.commit_coauthor_usernames @> ARRAY[LOWER($${paramIndex})]))`
}

export function userDeploymentFollowUpMatchAnySql(paramIndex: number, tableAlias = 'd'): string {
  return `(${userDeploymentMatchAnySql(paramIndex, tableAlias)} OR
    (${notApprovedWhereClause(`${tableAlias}.four_eyes_status`)}
     AND ${tableAlias}.commit_coauthor_usernames && $${paramIndex}::text[]))`
}

export function lowerUsernames(usernames: string[]): string[] {
  return usernames.filter((u) => u && u.length > 0).map((u) => u.toLowerCase())
}
