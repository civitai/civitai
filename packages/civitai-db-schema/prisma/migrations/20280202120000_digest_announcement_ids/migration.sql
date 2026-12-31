-- The homepage announcements each user has been sent in the weekly missed-notification digest, so
-- none is sent twice even when a moderator moves its start date.
--
-- NOT AUTO-APPLIED: a human runs this by hand. It can go in before or after the deploy: the digest
-- lists no announcements while the column is missing, and older code never reads it.
--
-- Adding a column with a constant default does not rewrite the table. ROLLBACK: drop the column;
-- announcements still inside their window could then be sent again.

SET lock_timeout = '3s';

ALTER TABLE "UserNotificationDigest"
  ADD COLUMN IF NOT EXISTS "announcementIds" INTEGER[] NOT NULL DEFAULT '{}';
