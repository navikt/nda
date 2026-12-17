import { Page, Text, View } from '@react-pdf/renderer'
import {
  MANUAL_DEPLOYMENTS_HEADERS,
  MANUAL_DEPLOYMENTS_NOTICE,
  MANUAL_DEPLOYMENTS_TITLE,
  type ManualReportDeployment,
  manualDeploymentRows,
} from '../audit-report-manual-deployments'
import { styles } from './styles'

export function ManualDeploymentReportNotice() {
  return (
    <View style={styles.noticeBox} wrap={false}>
      <Text style={styles.noticeTitle}>Forbehold: {MANUAL_DEPLOYMENTS_TITLE}</Text>
      <Text style={styles.noticeText}>{MANUAL_DEPLOYMENTS_NOTICE}</Text>
    </View>
  )
}

export function ManualDeploymentReportPage({ deployments }: { deployments: ManualReportDeployment[] }) {
  const pageStyle = process.env.NODE_ENV === 'test' ? { ...styles.page, fontFamily: 'Helvetica' } : styles.page
  const rows = manualDeploymentRows(deployments)
  return (
    <Page size="A4" style={pageStyle}>
      <View fixed>
        <Text style={styles.sectionTitle}>{MANUAL_DEPLOYMENTS_TITLE}</Text>
        <View style={styles.tableHeader}>
          {MANUAL_DEPLOYMENTS_HEADERS.map((header) => (
            <Text key={header} style={[styles.tableHeaderCell, { flex: 1 }]}>
              {header}
            </Text>
          ))}
        </View>
      </View>
      {rows.map(([date, id, event]) => (
        <View key={id} wrap={false} style={{ flexDirection: 'row', padding: 6 }}>
          <Text style={{ flex: 1 }}>{date}</Text>
          <Text style={{ flex: 1 }}>{id}</Text>
          <Text style={{ flex: 1 }}>{event}</Text>
        </View>
      ))}
      <Text
        style={styles.pageNumber}
        fixed
        render={({ pageNumber, totalPages }) => `Side ${pageNumber} av ${totalPages}`}
      />
    </Page>
  )
}
