import type { AuditReportAssessmentModel } from './audit-report-model'
import { ndaDeploymentUrl } from './audit-report-texts'

export interface ManualReportDeployment {
  id: number
  date: string
  triggerEvent: string
  githubRunUrl?: string
}

export interface ManualDeploymentAcceptance {
  acceptedBy: string
  acceptedAt: string
  basis: string
}

export interface ManualReportData {
  manualDeployments?: ManualReportDeployment[]
  manualDeploymentAcceptance?: ManualDeploymentAcceptance
}

export const MANUAL_DEPLOYMENTS_TITLE = 'Manuelt triggede leveranser'
export const MANUAL_DEPLOYMENTS_STATUS = 'Med forbehold'
export const MANUAL_DEPLOYMENTS_COUNT_LABEL = 'Manuelt triggede leveranser – ikke vurdert av NDA'
export const MANUAL_DEPLOYMENTS_NOTICE =
  'NDA har registrert disse produksjonssettingene, men kan ikke bekrefte hva som faktisk ble satt i produksjon. Leveransene regnes ikke som godkjent av NDA. Hva som ble satt i produksjon, hvordan leveransene ble kontrollert og godkjent, og eventuelle bevis må dokumenteres utenfor NDA-rapporten.'
export const MANUAL_DEPLOYMENTS_CONFIRMATION =
  'Jeg godtar at rapporten merkes «Med forbehold» fordi NDA ikke har verifisert eller godkjent de manuelt triggede leveransene i listen.'
export const MANUAL_DEPLOYMENTS_CONFIRMATION_ERROR = 'Bekreft at du aksepterer forbeholdet før du genererer rapporten.'
export const MANUAL_DEPLOYMENTS_BASIS_ERROR =
  'Grunnlaget for de manuelt triggede leveransene har endret seg. Kontroller grunnlaget og bekreft på nytt.'
const MANUAL_DEPLOYMENTS_HEADERS = [
  'Tidspunkt (norsk tid)',
  'Deployment-ID i NDA',
  'Registrert GitHub-hendelse',
  'GitHub Actions',
]

const manualDeploymentDate = new Intl.DateTimeFormat('nb-NO', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'Europe/Oslo',
})

export function manualDeploymentRows(deployments: ManualReportDeployment[]): string[][] {
  return deployments.map(({ id, date, triggerEvent }) => [
    manualDeploymentDate.format(new Date(date)),
    String(id),
    triggerEvent,
  ])
}

export function buildManualDeploymentTable(
  deployments: ManualReportDeployment[],
  { teamSlug, environmentName, appName }: { teamSlug: string; environmentName: string; appName: string },
  model: AuditReportAssessmentModel = 'application',
) {
  const rows = manualDeploymentRows(deployments)
  const cellLinks: Record<number, Record<number, string>> = {}
  for (const [index, { id, githubRunUrl }] of deployments.entries()) {
    const ndaUrl = ndaDeploymentUrl(teamSlug, environmentName, appName, id)
    cellLinks[index] = { 1: model === 'repository' ? `${ndaUrl}?view=repository` : ndaUrl }
    if (githubRunUrl) cellLinks[index][3] = githubRunUrl
    rows[index].push(githubRunUrl ? 'Åpne kjøringen' : '')
  }
  return { title: MANUAL_DEPLOYMENTS_TITLE, headers: MANUAL_DEPLOYMENTS_HEADERS, rows, cellLinks }
}
