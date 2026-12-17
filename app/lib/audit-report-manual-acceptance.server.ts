import { createHash } from 'node:crypto'
import type { ManualReportDeployment } from './audit-report-manual-deployments'
import type { AuditReportAssessmentModel } from './audit-report-model'

export function manualDeploymentBasis(
  appId: number,
  model: AuditReportAssessmentModel,
  start: Date,
  end: Date,
  deployments: ManualReportDeployment[],
): string {
  const rows = [...deployments]
    .sort((a, b) => a.id - b.id)
    .map(({ id, date, triggerEvent }) => [id, date, triggerEvent])
  return createHash('sha256')
    .update(JSON.stringify([appId, model, start.toISOString(), end.toISOString(), rows]))
    .digest('hex')
}
