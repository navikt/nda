import type { Meta, StoryObj } from '@storybook/react'
import { SlackDeployFailureNotice } from '~/components/SlackDeployFailureNotice'

const meta: Meta<typeof SlackDeployFailureNotice> = {
  title: 'Slack/Deployvarsel feilet',
  component: SlackDeployFailureNotice,
  args: { appUrl: '/team/proaktiv/env/prod-gcp/app/vise-api' },
}

export default meta
type Story = StoryObj<typeof SlackDeployFailureNotice>

export const Appside: Story = {
  args: { failedDeploymentIds: [42501], canAccessAdmin: true },
}

export const Administrasjon: Story = {
  args: {
    history: [
      {
        deployment_id: 42501,
        channel: '#deployvarsler',
        error_code: 'channel_not_found',
        attempt_count: 2,
        last_failed_at: '2026-12-26T14:11:00Z',
        status: 'retrying',
      },
    ],
  },
}
