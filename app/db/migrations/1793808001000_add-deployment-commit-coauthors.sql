SET LOCAL lock_timeout = '5s';

ALTER TABLE deployments
  ADD COLUMN commit_coauthor_usernames TEXT[],
  ADD COLUMN commit_coauthors_checked_at TIMESTAMPTZ,
  ADD COLUMN commit_coauthor_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deployments ALTER COLUMN commit_coauthor_usernames SET DEFAULT '{}'::text[];
