ALTER TABLE github_checks_raw_snapshots
  ADD COLUMN deployment_archive BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX idx_checks_raw_snapshots_deployment_archive
  ON github_checks_raw_snapshots (github_repo_id, sha, fetched_at DESC, id DESC)
  WHERE deployment_archive;

ALTER TABLE deployments
  ADD COLUMN checks_archive_due_at TIMESTAMPTZ,
  ADD COLUMN checks_archive_observations SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN checks_archive_snapshot_id INTEGER REFERENCES github_checks_raw_snapshots(id);

ALTER TABLE deployments
  ALTER COLUMN checks_archive_due_at SET DEFAULT now();

CREATE INDEX idx_deployments_checks_archive_snapshot_id
  ON deployments (checks_archive_snapshot_id)
  WHERE checks_archive_snapshot_id IS NOT NULL;

CREATE INDEX idx_deployments_checks_archive_due
  ON deployments (checks_archive_due_at, id)
  WHERE checks_archive_due_at IS NOT NULL
    AND repository_id IS NOT NULL
    AND commit_sha ~ '^[0-9a-fA-F]{40}$';
