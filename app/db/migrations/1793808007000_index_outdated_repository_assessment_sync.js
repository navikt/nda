const table = 'repository_code_delivery_assessment_sync'
const columns = ['completed_assessment_version', 'next_attempt_at', 'delivery_id']
const index = { name: 'repository_code_delivery_assessment_sync_outdated_idx', concurrently: true }

export async function up(pgm) {
  pgm.noTransaction()
  const [existing] = await pgm.db.select(
    'SELECT indisvalid FROM pg_catalog.pg_index WHERE indexrelid = to_regclass($1)',
    [index.name],
  )
  if (existing?.indisvalid) return

  pgm.sql("SET lock_timeout = '5s'")
  if (existing) {
    pgm.dropIndex(table, columns, index)
  }
  pgm.createIndex(table, columns, { ...index, where: 'completed_at IS NOT NULL AND failed_permanently = false' })
  pgm.sql('RESET lock_timeout')
}

export function down(pgm) {
  pgm.noTransaction()
  pgm.sql("SET lock_timeout = '5s'")
  pgm.dropIndex(table, columns, { ...index, ifExists: true })
  pgm.sql('RESET lock_timeout')
}
