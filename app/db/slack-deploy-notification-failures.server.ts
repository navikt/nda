import { PENDING_STATUSES } from '~/lib/four-eyes-status'
import { pool } from './connection.server'

export interface SlackDeployNotificationFailure {
  deployment_id: number
  channel: string
  error_code: string
  attempt_count: number
  last_failed_at: Date
  status: 'retrying' | 'sent' | 'stopped'
}

export async function recordSlackDeployNotificationFailure(deploymentId: number, channel: string, errorCode: string) {
  await pool.query(
    `INSERT INTO slack_deploy_notification_failures (deployment_id, channel, error_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (deployment_id, channel) DO UPDATE
     SET error_code = EXCLUDED.error_code,
         attempt_count = slack_deploy_notification_failures.attempt_count + 1,
         last_failed_at = EXCLUDED.last_failed_at`,
    [deploymentId, channel, errorCode],
  )
}

export async function getSlackDeployNotificationFailures(appId: number, includeHistory = false) {
  const { rows } = await pool.query<SlackDeployNotificationFailure>(
    `WITH failures AS (
       SELECT f.deployment_id, f.channel, f.error_code, f.attempt_count, f.last_failed_at,
         CASE
           WHEN d.slack_deploy_message_ts IS NOT NULL THEN 'sent'
           WHEN ma.slack_deploy_notify_enabled
             AND f.channel = ma.slack_deploy_channel_id
             AND d.slack_notifications_suppressed_at IS NULL
             AND d.created_at >= ma.slack_deploy_notify_enabled_at
             AND d.created_at > NOW() - INTERVAL '7 days'
             AND COALESCE(d.four_eyes_status, 'unknown') != ALL($2::text[])
             THEN 'retrying'
           ELSE 'stopped'
         END AS status
       FROM deployments d
       JOIN monitored_applications ma ON ma.id = d.monitored_app_id
       JOIN slack_deploy_notification_failures f ON f.deployment_id = d.id
       WHERE d.monitored_app_id = $1
     )
     SELECT * FROM failures
     WHERE $3 OR status = 'retrying'
     ORDER BY (status = 'retrying') DESC, last_failed_at DESC, deployment_id DESC, channel
     LIMIT 10`,
    [appId, PENDING_STATUSES, includeHistory],
  )
  return rows.map((row) => ({ ...row, last_failed_at: row.last_failed_at.toISOString() }))
}
