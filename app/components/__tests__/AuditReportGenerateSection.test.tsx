// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render as renderInDom, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ErstattRapport,
  KlarMedForbehold,
  RepositoryBlocked,
  RepositoryReady,
} from '~/routes/__stories__/AuditReportGenerateSection.stories'
import { AuditReportGenerateSection } from '../AuditReportGenerateSection'

function reportSection(extra: Partial<Parameters<typeof AuditReportGenerateSection>[0]> = {}) {
  const router = createMemoryRouter([
    {
      path: '*',
      element: (
        <AuditReportGenerateSection
          appId={1}
          appUrl="/team/team-fjord/env/prod-gcp/app/test"
          auditReports={[]}
          readinessUserMappings={{}}
          isCheckingReadiness={false}
          isGeneratingReport={false}
          pendingJobId={null}
          {...RepositoryReady.args}
          {...extra}
        />
      ),
    },
  ])
  return <RouterProvider router={router} />
}

function render(extra?: Parameters<typeof reportSection>[0]) {
  return renderToStaticMarkup(reportSection(extra))
}

describe('report model selection', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-21T12:00:00Z'))
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('offers calendar months and exact dates as separate custom choices', () => {
    const markup = render()
    expect(markup).toContain('Egendefinert (måneder)')
    expect(markup).toContain('Egendefinert (datoer)')
  })

  it('offers repository generation only for readiness from the same model and period', () => {
    expect(render()).toContain('value="generate_report"')
    expect(render({ readinessAssessmentModel: 'application' })).not.toContain('value="generate_report"')
    expect(render({ readinessPeriodKey: 'yearly:2024-01-01' })).not.toContain('value="generate_report"')
  })

  it('explains repository blockers without application-status labels', () => {
    const markup = render(RepositoryBlocked.args)
    expect(markup).toContain('Repository er ikke tillatt for applikasjonen')
    expect(markup).toContain('Ukjent workflow-trigger')
    expect(markup).toContain('view=repository')
    expect(markup).not.toContain('value="generate_report"')
    expect(markup).not.toContain('Legacy')
  })

  it('requires a replacement reason only for an active report of the selected model', () => {
    const applicationReports = ErstattRapport.args?.auditReports ?? []
    expect(render({ auditReports: applicationReports })).not.toContain('Begrunnelse for ny rapport')
    expect(
      render({
        auditReports: applicationReports.map((report) => ({ ...report, assessment_model: 'repository' })),
      }),
    ).toContain('Begrunnelse for ny rapport')
  })

  it('shows an unchecked acceptance and drops it when the preview does not match the selected period', () => {
    const args = {
      ...KlarMedForbehold.args,
      initialAssessmentModel: 'application' as const,
      readinessAssessmentModel: 'application' as const,
    }
    const markup = render(args)
    expect(markup).toContain('Rapporten vil inneholde 1 manuelt trigget leveranse')
    expect(markup).toContain(
      'Jeg godtar at rapporten merkes «Med forbehold» fordi NDA ikke har verifisert eller godkjent de manuelt triggede leveransene i listen.',
    )
    const checkbox = markup.match(/<input[^>]*name="accept_manual_deployments"[^>]*>/)?.[0]
    expect(checkbox).toBeDefined()
    expect(checkbox).not.toContain('checked')
    expect(render({ ...args, readinessPeriodKey: 'yearly:2024-01-01' })).not.toContain('accept_manual_deployments')
  })

  it.each(['Generer rapport', 'Erstatt rapport'])('requires manual acceptance for %s', (label) => {
    const isReplacement = label === 'Erstatt rapport'
    renderInDom(
      reportSection({
        ...KlarMedForbehold.args,
        initialAssessmentModel: 'application',
        readinessAssessmentModel: 'application',
        auditReports: isReplacement ? ErstattRapport.args?.auditReports : [],
      }),
    )
    const button = screen.getByRole('button', { name: label })
    const checkbox = screen.getByRole('checkbox', { name: /Jeg godtar/ })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('data-variant', 'secondary')
    expect(button).toHaveAttribute('data-color', 'neutral')

    if (isReplacement) {
      fireEvent.click(checkbox)
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('data-variant', 'secondary')
      fireEvent.click(checkbox)
      fireEvent.change(screen.getByRole('textbox', { name: 'Begrunnelse for ny rapport' }), {
        target: { value: 'Oppdaterer rapporten' },
      })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('data-variant', 'secondary')
    }

    fireEvent.click(checkbox)
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute('data-variant', 'primary')
    expect(button).not.toHaveAttribute('data-color', 'neutral')
    fireEvent.click(checkbox)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('data-variant', 'secondary')
  })

  it('shows every manual deployment before asking for acceptance', () => {
    const readiness = KlarMedForbehold.args?.readinessData
    if (!readiness) throw new Error('Missing readiness fixture')
    const manualDeployments = Array.from({ length: 12 }, (_, index) => ({
      id: 1001 + index,
      date: '2025-09-05T00:00:00.000Z',
      triggerEvent: 'workflow_dispatch',
    }))
    const markup = render({
      ...KlarMedForbehold.args,
      initialAssessmentModel: 'application',
      readinessAssessmentModel: 'application',
      readinessData: { ...readiness, manual_trigger_count: manualDeployments.length, manualDeployments },
    })
    const confirmationIndex = markup.indexOf('name="accept_manual_deployments"')
    expect(confirmationIndex).toBeGreaterThan(0)
    const preview = markup.slice(0, confirmationIndex)
    for (const { id } of manualDeployments) expect(preview).toContain(`Deployment ${id} ·`)
  })
})
