export const SLACK_CONFIG_SETTING_KEYS = [
  'slack_notifications_enabled',
  'slack_deploy_notify_enabled',
  'reminder_enabled',
] as const

export type SlackConfigSettingKey = (typeof SLACK_CONFIG_SETTING_KEYS)[number]

export const SLACK_CHANNEL_INVITE_HINT = 'Inviter NDA i kanalen hvis den ikke har tilgang (/invite @nda).'

export const SLACK_CHANNEL_NAME_OR_ID_HINT = `Kanal-ID (f.eks. C01234567) eller kanalnavn (f.eks. #min-kanal). ${SLACK_CHANNEL_INVITE_HINT}`
