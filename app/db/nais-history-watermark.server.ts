import { pool } from './connection.server'

export async function getNaisHistoryRoundStart(): Promise<Date> {
  const { rows } = await pool.query<{ started_at: Date }>(
    `SELECT date_trunc('milliseconds', clock_timestamp()) AS started_at`,
  )
  return rows[0].started_at
}

export async function advanceNaisHistoryWatermark(completeBefore: Date): Promise<void> {
  await pool.query(
    `INSERT INTO nais_history_watermark (complete_before) VALUES ($1)
     ON CONFLICT (singleton) DO UPDATE SET complete_before = EXCLUDED.complete_before
     WHERE EXCLUDED.complete_before > nais_history_watermark.complete_before`,
    [completeBefore],
  )
}
