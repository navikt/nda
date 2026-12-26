import { Button, InlineMessage, VStack } from '@navikt/ds-react'
import { Suspense, useState } from 'react'
import { Await, useFetcher } from 'react-router'
import type { SlackDeployChannelCheck } from '~/lib/slack/deploy-channel'

const messages = {
  member: 'NDA er medlem av Slack-kanalen for deployvarsler.',
  not_member: 'NDA finner Slack-kanalen for deployvarsler, men er ikke medlem.',
  membership_unknown: 'NDA finner Slack-kanalen, men Slack oppgir ikke om NDA er medlem.',
  not_visible: 'NDA finner ikke Slack-kanalen for deployvarsler eller har ikke tilgang til den.',
  archived: 'Slack-kanalen for deployvarsler er arkivert.',
  missing_scope: 'NDA mangler Slack-rettigheter til å sjekke kanalen for deployvarsler.',
  unavailable: 'NDA kunne ikke sjekke Slack-kanalen nå.',
  requires_id: 'Bytt fra kanalnavn til kanal-ID for at NDA skal kunne sjekke Slack-kanalen.',
  not_configured: 'Deployvarsler er slått på, men det er ikke valgt en Slack-kanal.',
}

const dateFormatter = new Intl.DateTimeFormat('nb-NO', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'Europe/Oslo',
})

export interface SlackDeployChannelStatusProps {
  check: SlackDeployChannelCheck | null
  showDetails?: boolean
}

export function SlackDeployChannelStatus({ check, showDetails }: SlackDeployChannelStatusProps) {
  if (!check) return null
  return (
    <InlineMessage
      size="small"
      status={
        check.status === 'member'
          ? 'success'
          : ['membership_unknown', 'unavailable'].includes(check.status)
            ? 'info'
            : 'warning'
      }
    >
      {messages[check.status]}
      {showDetails && check.status === 'not_member' && ' Inviter NDA i kanalen dersom den ikke kan poste der.'}
      {showDetails && check.status === 'not_visible' && ' Sjekk kanal-ID-en og inviter NDA i Slack ved behov.'}
      {check.checkedAt && ` Sist sjekket ${dateFormatter.format(new Date(check.checkedAt))}.`}
    </InlineMessage>
  )
}

export function SlackDeployChannelStatusPanel({
  check,
  allowRefresh,
}: {
  check: Promise<SlackDeployChannelCheck | null>
  allowRefresh?: boolean
}) {
  const fetcher = useFetcher<{ slackChannelCheck?: SlackDeployChannelCheck | null }>()
  const [submittedCheck, setSubmittedCheck] = useState<typeof check>()
  return (
    <Suspense fallback={<InlineMessage status="info">Sjekker Slack-kanalen for deployvarsler …</InlineMessage>}>
      <Await resolve={check}>
        {(initial: SlackDeployChannelCheck | null) => {
          const current = fetcher.data?.slackChannelCheck
          const useRefreshResult = submittedCheck === check && fetcher.state === 'idle' && current !== undefined
          const latest = useRefreshResult ? current : initial
          return (
            <VStack gap="space-8" align="start">
              <div role="status">
                <SlackDeployChannelStatus check={latest} showDetails={allowRefresh} />
              </div>
              {allowRefresh && initial && !['requires_id', 'not_configured'].includes(initial.status) && (
                <fetcher.Form method="post" onSubmit={() => setSubmittedCheck(check)}>
                  <Button
                    name="action"
                    value="check_slack_deploy_channel"
                    type="submit"
                    variant="tertiary"
                    size="small"
                    loading={fetcher.state !== 'idle'}
                  >
                    Sjekk kanalen på nytt
                  </Button>
                </fetcher.Form>
              )}
            </VStack>
          )
        }}
      </Await>
    </Suspense>
  )
}
