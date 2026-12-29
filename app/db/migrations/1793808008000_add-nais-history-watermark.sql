ALTER TABLE monitored_applications ADD COLUMN nais_history_complete_before TIMESTAMPTZ;

CREATE TABLE nais_history_watermark (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  complete_before TIMESTAMPTZ NOT NULL
);
