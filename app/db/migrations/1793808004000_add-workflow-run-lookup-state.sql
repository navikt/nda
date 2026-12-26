CREATE TABLE github_workflow_run_access (
  github_repo_id BIGINT NOT NULL,
  installation_id BIGINT NOT NULL,
  run_id BIGINT NOT NULL,
  deployment_created_at TIMESTAMPTZ NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (github_repo_id, installation_id, run_id)
);

CREATE INDEX github_workflow_run_access_recent_idx
  ON github_workflow_run_access (github_repo_id, installation_id, fetched_at DESC);

CREATE TABLE github_workflow_run_unavailable (
  github_repo_id BIGINT NOT NULL,
  installation_id BIGINT NOT NULL,
  run_id BIGINT NOT NULL,
  last_not_found_at TIMESTAMPTZ NOT NULL,
  retry_after TIMESTAMPTZ,
  PRIMARY KEY (github_repo_id, installation_id, run_id)
);
