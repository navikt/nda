import { NOT_APPROVED_STATUSES, PENDING_STATUSES } from '~/lib/four-eyes-status'
import { AUDIT_START_YEAR_FILTER } from '../audit-start-year'
import { pool } from '../connection.server'
import type { DeploymentWithApp } from '../deployments.server'
import { getDeploymentById } from '../deployments.server'
import { effectiveAuditStartYearSql, effectiveDefaultBranchSql } from '../repository-settings-sql'

export interface AppReminderConfig {
  id: number
  team_slug: string
  environment_name: string
  app_name: string
  reminder_channel_id: string
  reminder_time: string
  reminder_days: string[]
  reminder_last_sent_at: Date | null
}

export async function claimDeploymentForSlackNotification(
  deploymentId: number,
  channelId: string,
  messageTs: string,
): Promise<DeploymentWithApp | null> {
  const result = await pool.query(
    `UPDATE deployments 
     SET slack_message_ts = $1, slack_channel_id = $2
     WHERE id = $3 AND slack_message_ts IS NULL
       AND EXISTS (
         SELECT 1 FROM monitored_applications ma
         WHERE ma.id = deployments.monitored_app_id
       )
     RETURNING *`,
    [messageTs, channelId, deploymentId],
  )

  if (result.rows.length === 0) {
    return null
  }

  return getDeploymentById(deploymentId)
}

async function _getDeploymentsNeedingSlackNotification(limit = 50): Promise<DeploymentWithApp[]> {
  const result = await pool.query(
    `SELECT d.*, 
            ma.team_slug, ma.environment_name, ma.app_name, ${effectiveDefaultBranchSql('ma')} AS default_branch,
            ma.slack_channel_id as app_slack_channel_id,
            ma.slack_notifications_enabled
     FROM deployments d
     JOIN monitored_applications ma ON d.monitored_app_id = ma.id
     WHERE d.slack_message_ts IS NULL
       AND ma.slack_notifications_enabled = true
       AND ma.slack_channel_id IS NOT NULL
       AND ma.slack_notifications_enabled_at IS NOT NULL
       AND d.slack_notifications_suppressed_at IS NULL
       AND d.created_at >= ma.slack_notifications_enabled_at
       AND d.created_at > NOW() - INTERVAL '7 days'
     ORDER BY d.created_at DESC
     LIMIT $1`,
    [limit],
  )
  return result.rows
}

export async function claimDeploymentForDeployNotify(
  deploymentId: number,
  _channelId: string,
  messageTs: string,
): Promise<DeploymentWithApp | null> {
  const result = await pool.query(
    `UPDATE deployments 
     SET slack_deploy_message_ts = $1
     WHERE id = $2 AND slack_deploy_message_ts IS NULL
       AND EXISTS (
         SELECT 1 FROM monitored_applications ma
         WHERE ma.id = deployments.monitored_app_id
       )
     RETURNING *`,
    [messageTs, deploymentId],
  )

  if (result.rows.length === 0) {
    return null
  }

  return getDeploymentById(deploymentId)
}

export interface DeploymentForDeployNotify extends DeploymentWithApp {
  slack_deploy_channel_id: string | null
  slack_deploy_notify_enabled: boolean
  repository_id: number | null
  repository_code_delivery_id: number | null
  github_repo: string | null
}

export async function getDeploymentsNeedingDeployNotify(limit = 50): Promise<DeploymentForDeployNotify[]> {
  const result = await pool.query<DeploymentForDeployNotify>(
    `SELECT d.*, 
            ma.team_slug, ma.environment_name, ma.app_name, ${effectiveDefaultBranchSql('ma')} AS default_branch,
            ma.slack_deploy_channel_id,
            ma.slack_deploy_notify_enabled,
            COALESCE(r.github_owner || '/' || r.github_repo_name,
                     d.detected_github_owner || '/' || d.detected_github_repo_name) AS github_repo,
            ${effectiveAuditStartYearSql('ma')} AS audit_start_year
     FROM deployments d
     JOIN monitored_applications ma ON d.monitored_app_id = ma.id
     LEFT JOIN repositories r ON r.id = d.repository_id
     WHERE d.slack_deploy_message_ts IS NULL
       AND ma.slack_deploy_notify_enabled = true
       AND ma.slack_deploy_channel_id IS NOT NULL
       AND ma.slack_deploy_notify_enabled_at IS NOT NULL
       AND d.slack_notifications_suppressed_at IS NULL
       AND d.created_at >= ma.slack_deploy_notify_enabled_at
       AND COALESCE(d.four_eyes_status, 'unknown') != ALL($2::text[])
       AND d.created_at > NOW() - INTERVAL '7 days'
     ORDER BY d.created_at DESC
     LIMIT $1`,
    [limit, PENDING_STATUSES],
  )
  return result.rows
}

export async function getAppsWithRemindersEnabled(): Promise<AppReminderConfig[]> {
  const result = await pool.query<AppReminderConfig>(
    `SELECT id, team_slug, environment_name, app_name,
            reminder_channel_id,
            reminder_time, reminder_days, reminder_last_sent_at
     FROM monitored_applications
     WHERE reminder_enabled = true
       AND reminder_channel_id IS NOT NULL
       AND is_active = true`,
  )
  return result.rows
}

export async function getUnapprovedDeployments(monitoredAppId: number): Promise<DeploymentWithApp[]> {
  const result = await pool.query(
    `SELECT d.*,
            ma.team_slug, ma.environment_name, ma.app_name, ${effectiveDefaultBranchSql('ma')} AS default_branch
     FROM deployments d
     JOIN monitored_applications ma ON d.monitored_app_id = ma.id
     WHERE d.monitored_app_id = $1
       AND d.slack_notifications_suppressed_at IS NULL
       AND d.four_eyes_status = ANY($2)
       AND ${AUDIT_START_YEAR_FILTER}
     ORDER BY d.created_at DESC`,
    [monitoredAppId, [...NOT_APPROVED_STATUSES, ...PENDING_STATUSES]],
  )
  return result.rows
}

export async function claimReminderSend(appId: number, minIntervalHours: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE monitored_applications
     SET reminder_last_sent_at = NOW()
     WHERE id = $1
       AND (reminder_last_sent_at IS NULL OR reminder_last_sent_at < NOW() - INTERVAL '1 hour' * $2)
     RETURNING id`,
    [appId, minIntervalHours],
  )
  return result.rowCount !== null && result.rowCount > 0
}
