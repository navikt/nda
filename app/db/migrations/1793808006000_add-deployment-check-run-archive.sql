CREATE TABLE github_deployment_checks_archive (
  id SERIAL PRIMARY KEY,
  github_repo_id BIGINT NOT NULL,
  sha TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  data JSONB NOT NULL
);

ALTER TABLE deployments
  ADD COLUMN checks_archive_due_at TIMESTAMPTZ,
  ADD COLUMN checks_archive_observations SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN checks_archive_snapshot_id INTEGER REFERENCES github_deployment_checks_archive(id);

ALTER TABLE deployments
  ALTER COLUMN checks_archive_due_at SET DEFAULT now();

CREATE INDEX idx_deployments_checks_archive_due
  ON deployments (checks_archive_due_at, id)
  WHERE checks_archive_due_at IS NOT NULL
    AND repository_id IS NOT NULL
    AND commit_sha ~ '^[0-9a-fA-F]{40}$';
