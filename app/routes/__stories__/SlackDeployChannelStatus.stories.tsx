import type { Meta, StoryObj } from '@storybook/react'
import { SlackDeployChannelStatus } from '~/components/SlackDeployChannelStatus'

const meta: Meta<typeof SlackDeployChannelStatus> = {
  title: 'Slack/Kanalsjekk for deployvarsler',
  component: SlackDeployChannelStatus,
  args: { showDetails: true },
}

export default meta
type Story = StoryObj<typeof SlackDeployChannelStatus>

export const IkkeSynlig: Story = {
  args: { check: { status: 'not_visible', checkedAt: '2026-12-26T14:11:00Z' } },
}

export const Medlem: Story = {
  args: { check: { status: 'member', checkedAt: '2026-12-26T14:11:00Z' } },
}
