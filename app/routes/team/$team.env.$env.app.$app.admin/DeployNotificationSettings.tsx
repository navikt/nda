import { BodyShort, Box, Button, Heading, HStack, Switch, TextField, VStack } from '@navikt/ds-react'
import { Form } from 'react-router'
import { SlackDeployFailureNotice, type SlackDeployFailureNoticeProps } from '~/components/SlackDeployFailureNotice'
import { SLACK_CHANNEL_INVITE_HINT } from '~/lib/slack/config-setting-keys'
import type { Route } from '../+types/$team.env.$env.app.$app.admin'
import { SlackHistoryLink } from './SlackHistoryLink'

type LoaderData = Route.ComponentProps['loaderData']

type DeployNotificationSettingsProps = {
  app: LoaderData['app']
  failures?: SlackDeployFailureNoticeProps['history']
}

export function DeployNotificationSettings({ app, failures }: DeployNotificationSettingsProps) {
  const appUrl = `/team/${app.team_slug}/env/${app.environment_name}/app/${app.app_name}`
  return (
    <Box
      id="deployment-varsler"
      padding="space-24"
      borderRadius="8"
      background="raised"
      borderColor="neutral-subtle"
      borderWidth="1"
    >
      <VStack gap="space-16">
        <HStack gap="space-8" align="center" justify="space-between">
          <div>
            <Heading size="small" level="2">
              Deployment-varsler
            </Heading>
            <BodyShort textColor="subtle" size="small">
              Send automatiske varsler til Slack når nye deployments oppdages. Inkluderer PR-tittel, hvem som opprettet,
              godkjente og merget PR-en.
            </BodyShort>
          </div>
          <SlackHistoryLink teamSlug={app.team_slug} environmentName={app.environment_name} appName={app.app_name} />
        </HStack>

        <SlackDeployFailureNotice appUrl={appUrl} history={failures} />

        <Form method="post">
          <input type="hidden" name="action" value="update_slack_deploy_config" />
          <input type="hidden" name="app_id" value={app.id} />
          <VStack gap="space-16">
            <Switch name="slack_deploy_notify_enabled" value="true" defaultChecked={app.slack_deploy_notify_enabled}>
              Aktiver deployment-varsler for denne appen
            </Switch>

            <TextField
              label="Slack-kanal for deployment-varsler"
              name="slack_deploy_channel_id"
              defaultValue={app.slack_deploy_channel_id || ''}
              description={`Kopier kanal-ID-en fra Slack. ${SLACK_CHANNEL_INVITE_HINT}`}
              size="small"
              style={{ maxWidth: '300px' }}
            />

            <Button type="submit" size="small" variant="secondary">
              Lagre deployment-varsler
            </Button>
          </VStack>
        </Form>
      </VStack>
    </Box>
  )
}
