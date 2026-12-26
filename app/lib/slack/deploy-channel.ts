export function isSlackDeployChannelId(channel: string): boolean {
  return /^[CG][A-Z0-9]+$/.test(channel)
}

export interface SlackDeployChannelCheck {
  status:
    | 'member'
    | 'not_member'
    | 'membership_unknown'
    | 'not_visible'
    | 'archived'
    | 'missing_scope'
    | 'unavailable'
    | 'requires_id'
    | 'not_configured'
  checkedAt: string | null
}
