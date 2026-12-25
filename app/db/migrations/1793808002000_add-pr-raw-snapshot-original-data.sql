SET LOCAL lock_timeout = '5s';

ALTER TABLE github_pr_raw_snapshots ADD COLUMN data_original TEXT;

COMMENT ON COLUMN github_pr_raw_snapshots.data_original IS
  'Original serialized snapshot before normalization; NULL when data is unchanged';
