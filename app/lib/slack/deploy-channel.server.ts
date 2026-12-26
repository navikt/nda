import { fetchWithLogging } from '~/lib/logger.server'
import { isSlackDeployChannelId, type SlackDeployChannelCheck } from './deploy-channel'

const CACHE_DURATION_MS = 2 * 60_000
const ERROR_CACHE_DURATION_MS = 30_000
const REFRESH_COOLDOWN_MS = 5_000
const MAX_CACHE_ENTRIES = 512
const cache = new Map<string, { check: SlackDeployChannelCheck; expiresAt: number }>()
const inFlight = new Map<string, Promise<SlackDeployChannelCheck>>()
let rateLimitedUntil = 0

type SlackChannelResponse = {
  ok?: boolean
  error?: string
  channel?: { is_member?: boolean; is_archived?: boolean }
}

async function checkChannel(channel: string, token: string): Promise<SlackDeployChannelCheck['status']> {
  const url = new URL('https://slack.com/api/conversations.info')
  url.searchParams.set('channel', channel)
  try {
    const response = await fetchWithLogging('slack', url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2500),
    })
    if (response.status === 429) {
      const retryAfterSeconds = Number(response.headers.get('Retry-After'))
      const retryDeadline = Date.now() + Math.max(retryAfterSeconds || 0, 1) * 1000
      rateLimitedUntil = Math.max(rateLimitedUntil, retryDeadline)
    }
    if (!response.ok) return 'unavailable'
    const result: SlackChannelResponse = await response.json()
    if (!result.ok) {
      if (result.error === 'missing_scope') return 'missing_scope'
      if (
        result.error === 'channel_not_found' ||
        result.error === 'access_denied' ||
        result.error === 'not_in_channel'
      ) {
        return 'not_visible'
      }
      return 'unavailable'
    }
    if (!result.channel) return 'unavailable'
    if (result.channel.is_archived) return 'archived'
    if (result.channel.is_member === true) return 'member'
    if (result.channel.is_member === false) return 'not_member'
    return 'membership_unknown'
  } catch {
    return 'unavailable'
  }
}

export async function getSlackDeployChannelCheck(
  app: { slack_deploy_notify_enabled: boolean; slack_deploy_channel_id: string | null },
  refresh = false,
): Promise<SlackDeployChannelCheck | null> {
  const channel = app.slack_deploy_channel_id
  if (!app.slack_deploy_notify_enabled) return null
  if (!channel) return { status: 'not_configured', checkedAt: null }
  if (!isSlackDeployChannelId(channel)) return { status: 'requires_id', checkedAt: null }
  const token = process.env.SLACK_BOT_TOKEN
  if (!token) return { status: 'unavailable', checkedAt: null }

  const now = Date.now()
  const cached = cache.get(channel)
  if (
    cached &&
    cached.expiresAt > now &&
    (!refresh || (cached.check.checkedAt && now - Date.parse(cached.check.checkedAt) < REFRESH_COOLDOWN_MS))
  ) {
    return cached.check
  }
  const active = inFlight.get(channel)
  if (active) return active
  if (rateLimitedUntil > now) return { status: 'unavailable', checkedAt: null }

  const pending = checkChannel(channel, token)
    .then((status) => {
      const check = { status, checkedAt: new Date().toISOString() }
      cache.delete(channel)
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(channel, {
        check,
        expiresAt: Date.now() + (status === 'unavailable' ? ERROR_CACHE_DURATION_MS : CACHE_DURATION_MS),
      })
      return check
    })
    .finally(() => inFlight.delete(channel))
  inFlight.set(channel, pending)
  return pending
}
