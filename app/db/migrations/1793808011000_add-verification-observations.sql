SET LOCAL lock_timeout = '5s';

ALTER TABLE deployments
  ADD COLUMN automatic_branch_observation jsonb,
  ADD COLUMN automatic_verification_predecessor_id integer,
  ADD COLUMN automatic_checks_basis text,
  ADD COLUMN automatic_checks_outcome text,
  ADD COLUMN automatic_checks_retry_count integer NOT NULL DEFAULT 0,
  ADD COLUMN automatic_checks_next_attempt_at timestamptz;

CREATE TABLE verification_missing_commits (
  github_repo_id bigint NOT NULL,
  head_sha text NOT NULL,
  commit_sha text NOT NULL,
  PRIMARY KEY (github_repo_id, head_sha, commit_sha)
);

CREATE TABLE verification_pr_lookups (
  github_repo_id bigint NOT NULL,
  commit_sha text NOT NULL,
  base_branch text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (github_repo_id, commit_sha, base_branch)
);
