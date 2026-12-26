// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider, useLoaderData } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { SlackDeployChannelStatusPanel } from '~/components/SlackDeployChannelStatus'
import type { SlackDeployChannelCheck } from '~/lib/slack/deploy-channel'
import { shouldRevalidate } from '~/routes/team/$team.env.$env.app.$app.admin'

afterEach(cleanup)

it('announces an unsuccessful refresh and replaces it when a later loader result arrives', async () => {
  let status: SlackDeployChannelCheck['status'] = 'member'
  const loader = vi.fn(() => ({
    check: Promise.resolve<SlackDeployChannelCheck>({ status, checkedAt: '2026-12-26T14:11:00Z' }),
  }))
  const action = vi.fn(() => ({ slackChannelCheck: { status: 'unavailable', checkedAt: null } }))
  const router = createMemoryRouter([
    {
      path: '/',
      loader,
      action,
      shouldRevalidate,
      hydrateFallbackElement: null,
      Component() {
        const { check } = useLoaderData<ReturnType<typeof loader>>()
        return <SlackDeployChannelStatusPanel check={check} allowRefresh />
      },
    },
  ])
  render(<RouterProvider router={router} />)

  const region = await screen.findByRole('status')
  expect(region).toHaveTextContent('NDA er medlem')
  const button = screen.getByRole('button', { name: 'Sjekk kanalen på nytt' })
  button.focus()
  fireEvent.click(button)
  await waitFor(() => expect(region).toHaveTextContent('NDA kunne ikke sjekke Slack-kanalen nå.'))
  expect(screen.getByRole('status')).toBe(region)
  expect(button).toHaveFocus()
  expect(loader).toHaveBeenCalledTimes(1)

  status = 'archived'
  await act(() => router.revalidate())
  await waitFor(() =>
    expect(screen.getByRole('status')).toHaveTextContent('Slack-kanalen for deployvarsler er arkivert.'),
  )
})
