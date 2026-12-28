-- app_block_publish_requests.agent_review_override_reason: why a moderator approved a version
-- whose newest agentic review had not completed. Moderator-only; never shown to the developer
-- (approval_notes is).
--
-- Apply MANUALLY, per writable environment, BEFORE the deploy. The approve path refuses an
-- override while the column is absent, so a reason is never dropped, but Prisma creates and
-- updates without a `select` (version submit, git-push) return the whole row, which names every
-- model column, so they fail until it exists.

ALTER TABLE app_block_publish_requests
  ADD COLUMN IF NOT EXISTS agent_review_override_reason text;
