CREATE TABLE github_workflow_run_lookup_state (
  github_repo_id BIGINT NOT NULL,
  installation_id BIGINT NOT NULL,
  run_id BIGINT NOT NULL,
  deployment_created_at TIMESTAMPTZ,
  fetched_at TIMESTAMPTZ,
  last_not_found_at TIMESTAMPTZ,
  retry_after TIMESTAMPTZ,
  PRIMARY KEY (github_repo_id, installation_id, run_id)
);

CREATE INDEX github_workflow_run_access_recent_idx
  ON github_workflow_run_lookup_state (github_repo_id, installation_id, fetched_at DESC)
  WHERE fetched_at IS NOT NULL;
