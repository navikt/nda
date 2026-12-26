import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchWithLogging } = vi.hoisted(() => ({ fetchWithLogging: vi.fn<typeof fetch>() }))

vi.mock('~/lib/logger.server', () => ({ fetchWithLogging }))

const config = { slack_deploy_notify_enabled: true, slack_deploy_channel_id: 'G01234567' }

describe('getSlackDeployChannelCheck', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test')
    fetchWithLogging.mockReset()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it.each([
    [{ ok: true, channel: { is_member: true } }, 'member'],
    [{ ok: true, channel: { is_member: false } }, 'not_member'],
    [{ ok: true, channel: {} }, 'membership_unknown'],
    [{ ok: true, channel: { is_archived: true, is_member: true } }, 'archived'],
    [{ ok: false, error: 'channel_not_found' }, 'not_visible'],
    [{ ok: false, error: 'missing_scope' }, 'missing_scope'],
  ])('translates the Slack response %j to %s', async (response, status) => {
    fetchWithLogging.mockResolvedValue(Response.json(response))
    const { getSlackDeployChannelCheck } = await import('../deploy-channel.server')

    expect(await getSlackDeployChannelCheck(config)).toEqual({ status, checkedAt: expect.any(String) })
    expect(fetchWithLogging).toHaveBeenCalledWith(
      'slack',
      new URL('https://slack.com/api/conversations.info?channel=G01234567'),
      expect.objectContaining({ headers: { Authorization: 'Bearer xoxb-test' } }),
    )
  })

  it('does not query Slack for disabled alerts or legacy channel names', async () => {
    const { getSlackDeployChannelCheck } = await import('../deploy-channel.server')
    expect(await getSlackDeployChannelCheck({ ...config, slack_deploy_notify_enabled: false })).toBeNull()
    expect(await getSlackDeployChannelCheck({ ...config, slack_deploy_channel_id: '#deployvarsler' })).toEqual({
      status: 'requires_id',
      checkedAt: null,
    })
    expect(fetchWithLogging).not.toHaveBeenCalled()
  })

  it('shares concurrent and cached lookups, but allows a fresh check after the cooldown', async () => {
    fetchWithLogging
      .mockResolvedValueOnce(Response.json({ ok: true, channel: { is_member: false } }))
      .mockResolvedValueOnce(Response.json({ ok: true, channel: { is_member: true } }))
    const { getSlackDeployChannelCheck } = await import('../deploy-channel.server')

    const first = await Promise.all([getSlackDeployChannelCheck(config), getSlackDeployChannelCheck(config)])
    expect(first.map((check) => check?.status)).toEqual(['not_member', 'not_member'])
    vi.advanceTimersByTime(6000)
    expect((await getSlackDeployChannelCheck(config))?.status).toBe('not_member')
    expect(fetchWithLogging).toHaveBeenCalledTimes(1)
    expect((await getSlackDeployChannelCheck(config, true))?.status).toBe('member')
    expect(fetchWithLogging).toHaveBeenCalledTimes(2)
  })

  it('honors Retry-After for checks of other channels', async () => {
    fetchWithLogging.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '45' } }))
    const { getSlackDeployChannelCheck } = await import('../deploy-channel.server')
    const otherChannel = { ...config, slack_deploy_channel_id: 'C01234567' }

    expect((await getSlackDeployChannelCheck(config))?.status).toBe('unavailable')
    expect(await getSlackDeployChannelCheck(otherChannel)).toEqual({ status: 'unavailable', checkedAt: null })
    expect(fetchWithLogging).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(45_000)
    fetchWithLogging.mockResolvedValueOnce(Response.json({ ok: true, channel: { is_member: true } }))
    expect((await getSlackDeployChannelCheck(otherChannel))?.status).toBe('member')
  })

  it('keeps the later deadline when concurrent checks receive different Retry-After values', async () => {
    fetchWithLogging
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '45' } }))
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        return new Response(null, { status: 429, headers: { 'Retry-After': '5' } })
      })
      .mockResolvedValueOnce(Response.json({ ok: true, channel: { is_member: true } }))
    const { getSlackDeployChannelCheck } = await import('../deploy-channel.server')
    const longer = getSlackDeployChannelCheck(config)
    const shorter = getSlackDeployChannelCheck({ ...config, slack_deploy_channel_id: 'C01234567' })
    await longer
    vi.advanceTimersByTime(1000)
    await shorter

    const nextChannel = { ...config, slack_deploy_channel_id: 'C07654321' }
    vi.advanceTimersByTime(43_999)
    expect(await getSlackDeployChannelCheck(nextChannel)).toEqual({ status: 'unavailable', checkedAt: null })
    expect(fetchWithLogging).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1)
    expect((await getSlackDeployChannelCheck(nextChannel))?.status).toBe('member')
  })
})
