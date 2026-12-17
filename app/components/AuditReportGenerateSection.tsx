import { CheckmarkCircleIcon, ExclamationmarkTriangleIcon } from '@navikt/aksel-icons'
import {
  Link as AkselLink,
  Alert,
  BodyShort,
  Box,
  Button,
  Checkbox,
  CheckboxGroup,
  DatePicker,
  type DateValidationT,
  Detail,
  Heading,
  HStack,
  Select,
  Textarea,
  useDatepicker,
  VStack,
} from '@navikt/ds-react'
import { useEffect, useState } from 'react'
import { Form, Link } from 'react-router'
import type { AuditReadinessCheck, AuditReportSummary } from '~/db/audit-reports.server'
import {
  MANUAL_DEPLOYMENTS_CONFIRMATION,
  MANUAL_DEPLOYMENTS_NOTICE,
  MANUAL_DEPLOYMENTS_TITLE,
  type ManualReportDeployment,
  manualDeploymentRows,
} from '~/lib/audit-report-manual-deployments'
import {
  AUDIT_REPORT_MODEL_LABELS,
  type AuditReportAssessmentModel,
  isAuditReportAssessmentModel,
} from '~/lib/audit-report-model'
import { toDateString } from '~/lib/date-utils'
import { getFourEyesStatusLabel } from '~/lib/four-eyes-status'
import {
  buildCustomDatePeriod,
  buildCustomPeriod,
  findExistingReportForPeriod,
  getCompletedPeriods,
  getReportCalendarDate,
  REPORT_PERIOD_TYPE_LABELS,
  type ReportPeriod,
} from '~/lib/report-periods'
import { REPOSITORY_AUDIT_BLOCKER_LABELS, type RepositoryAuditReadiness } from '~/lib/repository-audit-report'
import type { UserLookupMap } from '~/lib/user-display'
import { UserName } from './UserName'

interface AuditReportGenerateSectionProps {
  appId: number
  appUrl: string
  auditReports: AuditReportSummary[]
  auditStartYear?: number
  readinessData?: AuditReadinessCheck
  repositoryReadiness?: RepositoryAuditReadiness
  readinessAssessmentModel?: AuditReportAssessmentModel
  initialAssessmentModel?: AuditReportAssessmentModel
  readinessPeriodKey?: string
  manualPreviewBasis?: string
  manualAcceptanceError?: string
  readinessUserMappings: UserLookupMap
  isCheckingReadiness: boolean
  isGeneratingReport: boolean
  pendingJobId: string | null
}

function monthKey(period: ReportPeriod): string {
  return toDateString(period.startDate).slice(0, 7)
}

const PERIOD_OPTIONS = {
  ...REPORT_PERIOD_TYPE_LABELS,
  custom: 'Egendefinert (måneder)',
  'custom-dates': 'Egendefinert (datoer)',
}

function getDatePickerError(validation: DateValidationT): string | undefined {
  if (validation.isBefore) return 'Datoen kan ikke være før revisjonsstartåret.'
  if (validation.isAfter) return 'Siste mulige dato er i går.'
  if (!validation.isEmpty && !validation.isValidDate) return 'Skriv en gyldig dato.'
}

export function AuditReportGenerateSection({
  appId,
  appUrl,
  auditReports,
  auditStartYear,
  readinessData,
  repositoryReadiness,
  readinessAssessmentModel = 'application',
  initialAssessmentModel = 'application',
  readinessPeriodKey,
  manualPreviewBasis,
  manualAcceptanceError,
  readinessUserMappings,
  isCheckingReadiness,
  isGeneratingReport,
  pendingJobId,
}: AuditReportGenerateSectionProps) {
  const [periodType, setPeriodType] = useState<keyof typeof PERIOD_OPTIONS>('yearly')
  const [assessmentModel, setAssessmentModel] = useState(initialAssessmentModel)
  const availablePeriods =
    periodType === 'custom-dates' ? [] : getCompletedPeriods(periodType, new Date(), auditStartYear)
  const [selectedPeriodIndex, setSelectedPeriodIndex] = useState(0)

  const today = getReportCalendarDate()
  const latestDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  const earliestDate = auditStartYear === undefined ? undefined : new Date(auditStartYear, 0, 1)
  const hasCompletedDates = !earliestDate || earliestDate <= latestDate
  const [fromDateError, setFromDateError] = useState<string>()
  const [toDateError, setToDateError] = useState<string>()
  const fromPicker = useDatepicker({
    fromDate: hasCompletedDates ? earliestDate : undefined,
    toDate: latestDate,
    today,
    allowTwoDigitYear: false,
    onValidate: (validation) => setFromDateError(getDatePickerError(validation)),
  })
  const toPicker = useDatepicker({
    fromDate: hasCompletedDates ? earliestDate : undefined,
    toDate: latestDate,
    today,
    allowTwoDigitYear: false,
    onValidate: (validation) => setToDateError(getDatePickerError(validation)),
  })
  const fromDate = fromPicker.selectedDay
  const toDate = toPicker.selectedDay
  const datesOutOfOrder = fromDate && toDate && fromDate > toDate

  const completedMonths = getCompletedPeriods('monthly', today, auditStartYear)
  const latestMonthKey = completedMonths[0] ? monthKey(completedMonths[0]) : ''
  const earliestMonth = completedMonths.at(-1)
  const earliestMonthKey = earliestMonth ? monthKey(earliestMonth) : ''

  const [customFromKey, setCustomFromKey] = useState(earliestMonthKey)
  const [customToKey, setCustomToKey] = useState(latestMonthKey)

  // biome-ignore lint/correctness/useExhaustiveDependencies: completedMonths/keys are derived from auditStartYear
  useEffect(() => {
    if (completedMonths.length === 0) return
    const keys = new Set(completedMonths.map((p) => monthKey(p)))
    if (!keys.has(customFromKey)) setCustomFromKey(earliestMonthKey)
    if (!keys.has(customToKey)) setCustomToKey(latestMonthKey)
  }, [auditStartYear])

  const selectedPeriod: ReportPeriod | undefined = (() => {
    if (periodType === 'custom-dates') {
      if (!fromDate || !toDate || (earliestDate && fromDate < earliestDate)) return undefined
      return buildCustomDatePeriod(fromDate, toDate) ?? undefined
    }
    if (periodType === 'custom') {
      const fromPeriod = completedMonths.find((p) => monthKey(p) === customFromKey)
      const toPeriod = completedMonths.find((p) => monthKey(p) === customToKey)
      if (!fromPeriod || !toPeriod) return undefined
      return (
        buildCustomPeriod(
          fromPeriod.startDate.getFullYear(),
          fromPeriod.startDate.getMonth(),
          toPeriod.startDate.getFullYear(),
          toPeriod.startDate.getMonth(),
        ) ?? undefined
      )
    }
    return availablePeriods[selectedPeriodIndex] || availablePeriods[0]
  })()

  const existingReportForPeriod = selectedPeriod
    ? findExistingReportForPeriod(auditReports, selectedPeriod, assessmentModel)
    : undefined
  const [supersedeReason, setSupersedeReason] = useState('')

  const currentPeriodKey = selectedPeriod
    ? selectedPeriod.type === 'custom'
      ? `${selectedPeriod.type}:${toDateString(selectedPeriod.startDate)}:${toDateString(selectedPeriod.endDate)}`
      : `${selectedPeriod.type}:${toDateString(selectedPeriod.startDate)}`
    : ''
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset side-effect on period change
  useEffect(() => {
    setSupersedeReason('')
  }, [currentPeriodKey, assessmentModel])

  const readinessMatchesPeriod = readinessPeriodKey === currentPeriodKey && readinessAssessmentModel === assessmentModel
  const isReady = assessmentModel === 'repository' ? repositoryReadiness?.isReady : readinessData?.is_ready
  const noDeployments =
    assessmentModel === 'repository' ? repositoryReadiness?.noDeployments : readinessData?.no_deployments
  const manualDeployments =
    (assessmentModel === 'repository' ? repositoryReadiness?.manualDeployments : readinessData?.manualDeployments) ?? []

  return (
    <Form method="post">
      <input type="hidden" name="app_id" value={appId} />
      {selectedPeriod && (
        <>
          <input type="hidden" name="year" value={selectedPeriod.year} />
          <input type="hidden" name="period_type" value={selectedPeriod.type} />
          <input type="hidden" name="period_label" value={selectedPeriod.label} />
          <input type="hidden" name="period_start" value={toDateString(selectedPeriod.startDate)} />
          <input type="hidden" name="period_end" value={toDateString(selectedPeriod.endDate)} />
        </>
      )}
      <VStack gap="space-16">
        {/* Steg 1: Velg periode og kontroller grunnlag */}
        <HStack gap="space-16" align="end" wrap>
          <Select
            label="Vurderingsmodell"
            name="assessment_model"
            value={assessmentModel}
            size="small"
            onChange={(event) => {
              if (isAuditReportAssessmentModel(event.target.value)) setAssessmentModel(event.target.value)
            }}
          >
            {Object.entries(AUDIT_REPORT_MODEL_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
          <Select
            label="Rapporttype"
            value={periodType}
            onChange={(e) => {
              setPeriodType(e.target.value as keyof typeof PERIOD_OPTIONS)
              setSelectedPeriodIndex(0)
            }}
            size="small"
            style={{ minWidth: '140px' }}
          >
            {Object.entries(PERIOD_OPTIONS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>

          {periodType === 'custom-dates' ? (
            hasCompletedDates ? (
              <>
                <DatePicker {...fromPicker.datepickerProps}>
                  <DatePicker.Input {...fromPicker.inputProps} label="Fra og med" size="small" error={fromDateError} />
                </DatePicker>
                <DatePicker {...toPicker.datepickerProps}>
                  <DatePicker.Input
                    {...toPicker.inputProps}
                    label="Til og med"
                    size="small"
                    error={toDateError ?? (datesOutOfOrder ? 'Til-dato kan ikke være før fra-dato.' : undefined)}
                  />
                </DatePicker>
              </>
            ) : (
              <BodyShort size="small">Ingen avsluttede dager fra revisjonsstartåret.</BodyShort>
            )
          ) : periodType === 'custom' ? (
            <>
              <Select
                label="Fra og med"
                value={customFromKey}
                onChange={(e) => {
                  const newFrom = e.target.value
                  setCustomFromKey(newFrom)
                  if (customToKey < newFrom) setCustomToKey(newFrom)
                }}
                size="small"
                style={{ minWidth: '180px' }}
                disabled={completedMonths.length === 0}
              >
                {completedMonths.length === 0 ? (
                  <option value="">Ingen fullførte måneder</option>
                ) : (
                  [...completedMonths].reverse().map((period) => {
                    const key = monthKey(period)
                    return (
                      <option key={key} value={key}>
                        {period.label}
                      </option>
                    )
                  })
                )}
              </Select>
              <Select
                label="Til og med"
                value={customToKey}
                onChange={(e) => {
                  const newTo = e.target.value
                  setCustomToKey(newTo)
                  if (customFromKey > newTo) setCustomFromKey(newTo)
                }}
                size="small"
                style={{ minWidth: '180px' }}
                disabled={completedMonths.length === 0}
              >
                {completedMonths.length === 0 ? (
                  <option value="">Ingen fullførte måneder</option>
                ) : (
                  [...completedMonths].reverse().map((period) => {
                    const key = monthKey(period)
                    return (
                      <option key={key} value={key}>
                        {period.label}
                      </option>
                    )
                  })
                )}
              </Select>
            </>
          ) : availablePeriods.length > 0 ? (
            <Select
              label="Periode"
              value={String(selectedPeriodIndex)}
              onChange={(e) => setSelectedPeriodIndex(Number(e.target.value))}
              size="small"
              style={{ minWidth: '180px' }}
            >
              {availablePeriods.map((period, index) => (
                <option key={period.label} value={index}>
                  {period.label}
                </option>
              ))}
            </Select>
          ) : (
            <Select label="Periode" value="" size="small" style={{ minWidth: '180px' }} disabled>
              <option value="">Ingen fullførte perioder</option>
            </Select>
          )}

          <Button
            type="submit"
            name="action"
            value="check_readiness"
            variant="secondary"
            size="small"
            loading={isCheckingReadiness}
            disabled={!selectedPeriod || !!pendingJobId}
          >
            Kontroller grunnlag
          </Button>
        </HStack>

        {/* Steg 2: Readiness-resultat */}
        {assessmentModel === 'repository' && (
          <BodyShort size="small">
            Rapporten gjelder denne applikasjonen og perioden. Kodedekningen vurderes på repositorynivå med lagret
            evidens ved generering, inkludert etterkontroll.
          </BodyShort>
        )}
        {assessmentModel === 'repository' && repositoryReadiness && readinessMatchesPeriod && (
          <RepositoryReadinessResult readiness={repositoryReadiness} appUrl={appUrl} />
        )}
        {assessmentModel === 'application' && readinessData && readinessMatchesPeriod && (
          <ReadinessResult readinessData={readinessData} appUrl={appUrl} userMappings={readinessUserMappings} />
        )}

        {/* Steg 3: Generer/Erstatt rapport (bare når klar) */}
        {isReady && readinessMatchesPeriod && (
          <GenerateAction
            key={manualPreviewBasis}
            manualDeployments={manualDeployments}
            manualPreviewBasis={manualPreviewBasis}
            manualAcceptanceError={manualAcceptanceError}
            selectedPeriod={selectedPeriod}
            existingReportForPeriod={existingReportForPeriod}
            supersedeReason={supersedeReason}
            onSupersedeReasonChange={setSupersedeReason}
            isGeneratingReport={isGeneratingReport}
            pendingJobId={pendingJobId}
            noDeployments={noDeployments ?? false}
          />
        )}
      </VStack>
    </Form>
  )
}

function RepositoryReadinessResult({ readiness, appUrl }: { readiness: RepositoryAuditReadiness; appUrl: string }) {
  return (
    <Box padding="space-16" borderRadius="4" background={readiness.isReady ? 'success-soft' : 'warning-soft'}>
      <VStack gap="space-8">
        <Heading size="xsmall" level="3">
          {readiness.isReady
            ? readiness.noDeployments
              ? 'Klar for nullrapport'
              : readiness.manualDeployments?.length
                ? 'Klar for leveranserapport med forbehold'
                : 'Klar for leveranserapport'
            : 'Ikke klar'}
        </Heading>
        <BodyShort size="small">{readiness.totalDeployments} deployments i perioden.</BodyShort>
        <ManualDeploymentList deployments={readiness.manualDeployments ?? []} />
        {readiness.deployments
          .filter((deployment) => deployment.blockers.length > 0)
          .map((deployment) => (
            <div key={deployment.deploymentId}>
              <AkselLink as={Link} to={`${appUrl}/deployments/${deployment.deploymentId}?view=repository`}>
                Deployment {deployment.deploymentId}
              </AkselLink>
              <BodyShort size="small">
                {deployment.blockers.map((blocker) => REPOSITORY_AUDIT_BLOCKER_LABELS[blocker]).join(' · ')}
              </BodyShort>
            </div>
          ))}
      </VStack>
    </Box>
  )
}

function ReadinessResult({
  readinessData,
  appUrl,
  userMappings,
}: {
  readinessData: AuditReadinessCheck
  appUrl: string
  userMappings: UserLookupMap
}) {
  return (
    <Box padding="space-16" borderRadius="4" background={readinessData.is_ready ? 'success-soft' : 'warning-soft'}>
      <VStack gap="space-8">
        <HStack gap="space-8" align="center">
          {readinessData.is_ready ? (
            <>
              <CheckmarkCircleIcon aria-hidden fontSize="1.5rem" />
              <Heading size="xsmall" level="3">
                {readinessData.no_deployments
                  ? 'Klar for nullrapport'
                  : readinessData.manual_trigger_count
                    ? 'Klar for leveranserapport med forbehold'
                    : 'Klar for leveranserapport'}
              </Heading>
            </>
          ) : (
            <>
              <ExclamationmarkTriangleIcon aria-hidden fontSize="1.5rem" />
              <Heading size="xsmall" level="3">
                Ikke klar
              </Heading>
            </>
          )}
        </HStack>

        {readinessData.is_ready && readinessData.no_deployments && (
          <BodyShort size="small">
            Ingen deployments ble registrert i perioden. Du kan likevel generere en rapport som bekrefter dette, til
            bruk som dokumentasjon.
          </BodyShort>
        )}

        <HStack gap="space-24" wrap>
          <div>
            <Detail>Totalt deployments</Detail>
            <BodyShort weight="semibold">{readinessData.total_deployments}</BodyShort>
          </div>
          <div>
            <Detail>Godkjent</Detail>
            <BodyShort weight="semibold">{readinessData.approved_count}</BodyShort>
          </div>
          {readinessData.legacy_count > 0 && (
            <div>
              <Detail>Legacy</Detail>
              <BodyShort weight="semibold">{readinessData.legacy_count}</BodyShort>
            </div>
          )}
          <div>
            <Detail>Venter godkjenning</Detail>
            <BodyShort weight="semibold">{readinessData.pending_count}</BodyShort>
          </div>
          {readinessData.unverifiable_count > 0 && (
            <div>
              <Detail>Ikke sporbar</Detail>
              <BodyShort weight="semibold">{readinessData.unverifiable_count}</BodyShort>
            </div>
          )}
          {readinessData.missing_approver_count > 0 && (
            <div>
              <Detail>Mangler godkjenner</Detail>
              <BodyShort weight="semibold">{readinessData.missing_approver_count}</BodyShort>
            </div>
          )}
          {readinessData.manual_trigger_count > 0 && (
            <div>
              <Detail>Manuelt trigget</Detail>
              <BodyShort weight="semibold">{readinessData.manual_trigger_count}</BodyShort>
            </div>
          )}
        </HStack>

        {readinessData.pending_count > 0 && (
          <DeploymentList
            label="Deployments som mangler godkjenning:"
            deployments={readinessData.pending_deployments}
            appUrl={appUrl}
            userMappings={userMappings}
          />
        )}

        {readinessData.unverifiable_count > 0 && (
          <DeploymentList
            label="Deployments som mangler repository-info (kan ikke verifiseres):"
            deployments={readinessData.unverifiable_deployments}
            appUrl={appUrl}
            userMappings={userMappings}
          />
        )}

        {readinessData.missing_approver_count > 0 && (
          <DeploymentList
            label="Godkjente deployments som mangler godkjenner-data:"
            deployments={readinessData.missing_approver_deployments}
            appUrl={appUrl}
            userMappings={userMappings}
          />
        )}

        <ManualDeploymentList deployments={readinessData.manualDeployments ?? []} />
      </VStack>
    </Box>
  )
}

function DeploymentList({
  label,
  deployments,
  appUrl,
  userMappings,
}: {
  label: string
  deployments: AuditReadinessCheck['pending_deployments']
  appUrl: string
  userMappings: UserLookupMap
}) {
  return (
    <div>
      <Detail>{label}</Detail>
      <VStack gap="space-4">
        {deployments.map((d) => (
          <HStack key={d.id} gap="space-8" align="center">
            <AkselLink as={Link} to={`${appUrl}/deployments/${d.id}`}>
              {d.commit_sha?.substring(0, 7) || 'N/A'}
            </AkselLink>
            <BodyShort size="small">
              {new Date(d.created_at).toLocaleDateString('no-NO')} •{' '}
              <UserName username={d.deployer_username} userMappings={userMappings} link={false} /> •{' '}
              {getFourEyesStatusLabel(d.four_eyes_status)}
            </BodyShort>
          </HStack>
        ))}
      </VStack>
    </div>
  )
}

function ManualDeploymentList({ deployments }: { deployments: ManualReportDeployment[] }) {
  if (!deployments.length) return null
  return (
    <div>
      <Detail>{MANUAL_DEPLOYMENTS_TITLE}:</Detail>
      <VStack gap="space-4">
        {manualDeploymentRows(deployments).map(([date, id, event]) => (
          <BodyShort size="small" key={id}>
            Deployment {id} · {date} · {event}
          </BodyShort>
        ))}
      </VStack>
    </div>
  )
}

function GenerateAction({
  manualDeployments,
  manualPreviewBasis,
  manualAcceptanceError,
  selectedPeriod,
  existingReportForPeriod,
  supersedeReason,
  onSupersedeReasonChange,
  isGeneratingReport,
  pendingJobId,
  noDeployments,
}: {
  manualDeployments: ManualReportDeployment[]
  manualPreviewBasis?: string
  manualAcceptanceError?: string
  selectedPeriod: ReportPeriod | undefined
  existingReportForPeriod: AuditReportSummary | undefined
  supersedeReason: string
  onSupersedeReasonChange: (reason: string) => void
  isGeneratingReport: boolean
  pendingJobId: string | null
  noDeployments: boolean
}) {
  const [hasAcceptedManualDeployments, setHasAcceptedManualDeployments] = useState(false)
  const requiresManualAcceptance = manualDeployments.length > 0
  const isMissingRequiredInput =
    (!!existingReportForPeriod && !supersedeReason.trim()) ||
    (requiresManualAcceptance && (!manualPreviewBasis || !hasAcceptedManualDeployments))

  return (
    <VStack gap="space-12">
      {existingReportForPeriod && (
        <Alert variant="warning" size="small">
          <VStack gap="space-8">
            <BodyShort size="small" weight="semibold">
              Det finnes allerede en rapport for {selectedPeriod?.label}
            </BodyShort>
            <BodyShort size="small">
              Eksisterende rapport ({existingReportForPeriod.report_id}) vil bli markert som erstattet. Du må oppgi en
              begrunnelse for hvorfor rapporten genereres på nytt.
            </BodyShort>
            <Textarea
              label="Begrunnelse for ny rapport"
              name="supersede_reason"
              value={supersedeReason}
              onChange={(e) => onSupersedeReasonChange(e.target.value)}
              description="Forklar hvorfor rapporten må genereres på nytt"
              size="small"
              minRows={2}
            />
          </VStack>
        </Alert>
      )}
      {requiresManualAcceptance && (
        <Alert variant="warning" size="small">
          <VStack gap="space-8">
            <Heading level="4" size="xsmall">
              Rapporten vil inneholde {manualDeployments.length}{' '}
              {manualDeployments.length === 1 ? 'manuelt trigget leveranse' : 'manuelt triggede leveranser'}
            </Heading>
            <BodyShort size="small">{MANUAL_DEPLOYMENTS_NOTICE}</BodyShort>
            {manualPreviewBasis ? (
              <>
                <input type="hidden" name="manual_preview_basis" value={manualPreviewBasis} />
                <CheckboxGroup
                  legend="Bekreft forbeholdet"
                  error={manualAcceptanceError}
                  size="small"
                  value={hasAcceptedManualDeployments ? ['yes'] : []}
                  onChange={(values) => setHasAcceptedManualDeployments(values.includes('yes'))}
                >
                  <Checkbox name="accept_manual_deployments" value="yes">
                    {MANUAL_DEPLOYMENTS_CONFIRMATION}
                  </Checkbox>
                </CheckboxGroup>
              </>
            ) : (
              <BodyShort size="small">Kontroller grunnlaget på nytt for å kunne bekrefte forbeholdet.</BodyShort>
            )}
          </VStack>
        </Alert>
      )}

      <div>
        <Button
          type="submit"
          name="action"
          value="generate_report"
          variant={isMissingRequiredInput ? 'secondary' : 'primary'}
          data-color={isMissingRequiredInput ? 'neutral' : undefined}
          size="small"
          loading={(isGeneratingReport && !pendingJobId) || !!pendingJobId}
          disabled={!!pendingJobId || isMissingRequiredInput}
        >
          {pendingJobId
            ? 'Genererer...'
            : existingReportForPeriod
              ? 'Erstatt rapport'
              : noDeployments
                ? 'Generer nullrapport'
                : 'Generer rapport'}
        </Button>
      </div>
    </VStack>
  )
}
