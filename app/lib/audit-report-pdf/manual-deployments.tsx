import { Link, Page, Text, View } from '@react-pdf/renderer'
import {
  type buildManualDeploymentTable,
  MANUAL_DEPLOYMENTS_NOTICE,
  MANUAL_DEPLOYMENTS_TITLE,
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

export function ManualDeploymentReportPage({ table }: { table: ReturnType<typeof buildManualDeploymentTable> }) {
  const pageStyle = process.env.NODE_ENV === 'test' ? { ...styles.page, fontFamily: 'Helvetica' } : styles.page
  return (
    <Page size="A4" style={pageStyle}>
      <View fixed>
        <Text style={styles.sectionTitle}>{MANUAL_DEPLOYMENTS_TITLE}</Text>
        <View style={styles.tableHeader}>
          {table.headers.map((header) => (
            <Text key={header} style={[styles.tableHeaderCell, { flex: 1 }]}>
              {header}
            </Text>
          ))}
        </View>
      </View>
      {table.rows.map((row, rowIndex) => (
        <View key={row[1]} wrap={false} style={{ flexDirection: 'row', padding: 6 }}>
          {table.headers.map((header, columnIndex) => {
            const url = table.cellLinks[rowIndex][columnIndex]
            return (
              <View key={header} style={{ flex: 1 }}>
                {url ? (
                  <Link src={url} style={styles.link}>
                    {row[columnIndex]}
                  </Link>
                ) : (
                  <Text>{row[columnIndex]}</Text>
                )}
              </View>
            )
          })}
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
