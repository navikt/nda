import { Link as AkselLink, Alert, BodyShort, List, VStack } from '@navikt/ds-react'
import { Link } from 'react-router'
import type { getSlackDeployNotificationFailures } from '~/db/slack-deploy-notification-failures.server'

export interface SlackDeployFailureNoticeProps {
  appUrl: string
  failedDeploymentIds?: number[]
  history?: Awaited<ReturnType<typeof getSlackDeployNotificationFailures>>
  canAccessAdmin?: boolean
}

const statusLabels = {
  retrying: 'NDA prøver igjen',
  sent: 'Varsel senere sendt for deploymentet',
  stopped: 'NDA prøver ikke lenger',
}

const dateFormatter = new Intl.DateTimeFormat('nb-NO', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'Europe/Oslo',
})

function getErrorText(code: string): string {
  switch (code) {
    case 'channel_not_found':
      return 'NDA finner ikke kanalen eller har ikke tilgang. Sjekk kanal-ID-en og inviter NDA i Slack ved behov.'
    case 'not_in_channel':
      return 'NDA er ikke medlem av kanalen. Inviter NDA i Slack.'
    case 'is_archived':
      return 'Kanalen er arkivert. Velg en annen kanal.'
    case 'missing_scope':
      return 'NDA mangler en Slack-rettighet. Kontakt den som administrerer Slack-appen.'
    default:
      return 'Slack-varselet ble ikke bekreftet sendt.'
  }
}

export function SlackDeployFailureNotice({
  appUrl,
  failedDeploymentIds = [],
  history = [],
  canAccessAdmin,
}: SlackDeployFailureNoticeProps) {
  if (!failedDeploymentIds.length && !history.length) return null
  const hasActiveFailures = failedDeploymentIds.length > 0 || history.some(({ status }) => status === 'retrying')
  return (
    <Alert variant={hasActiveFailures ? 'warning' : 'info'} size="small">
      <VStack gap="space-8">
        <BodyShort weight="semibold">
          {hasActiveFailures ? 'NDA kunne ikke sende deployvarsler til Slack' : 'Tidligere sendefeil for deployvarsler'}
        </BodyShort>
        <List as="ul" size="small">
          {failedDeploymentIds.map((id) => (
            <List.Item key={id}>
              <AkselLink as={Link} to={`${appUrl}/deployments/${id}`}>
                Deployment {id}
              </AkselLink>
            </List.Item>
          ))}
          {history.map((failure) => (
            <List.Item key={`${failure.deployment_id}:${failure.channel}`}>
              <AkselLink as={Link} to={`${appUrl}/deployments/${failure.deployment_id}`}>
                Deployment {failure.deployment_id}
              </AkselLink>
              {` – ${failure.channel}. ${statusLabels[failure.status]}. Siste feil: ${dateFormatter.format(new Date(failure.last_failed_at))} (${failure.attempt_count} forsøk).`}
              {failure.status === 'retrying' && <BodyShort size="small">{getErrorText(failure.error_code)}</BodyShort>}
            </List.Item>
          ))}
        </List>
        {canAccessAdmin && (
          <AkselLink as={Link} to={`${appUrl}/admin#deployment-varsler`}>
            Gå til innstillinger for deployvarsler
          </AkselLink>
        )}
      </VStack>
    </Alert>
  )
}
