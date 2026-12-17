export interface ManualReportDeployment {
  id: number
  date: string
  triggerEvent: string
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
  'Jeg aksepterer at rapporten viser de manuelt triggede leveransene uten at NDA har verifisert eller godkjent dem.'
export const MANUAL_DEPLOYMENTS_CONFIRMATION_ERROR = 'Bekreft at du aksepterer forbeholdet før du genererer rapporten.'
export const MANUAL_DEPLOYMENTS_BASIS_ERROR =
  'Grunnlaget for de manuelt triggede leveransene har endret seg. Kontroller grunnlaget og bekreft på nytt.'
export const MANUAL_DEPLOYMENTS_HEADERS = ['Tidspunkt (norsk tid)', 'Deployment-ID i NDA', 'Registrert GitHub-hendelse']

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
