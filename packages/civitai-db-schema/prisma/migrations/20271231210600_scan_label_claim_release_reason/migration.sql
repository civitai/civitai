-- Why a Scan Labels claim was released: 'skip' or 'media-error' when the moderator skipped the card,
-- 'image-missing' or 'withheld' when the server dropped it from their queue. Lets the metrics page
-- count skips per moderator apart from drops. Claims released before this column stay null.
--
-- Apply BEFORE the code that writes it. Nullable with no default, so the ALTER is a catalog change
-- only and code still running without it keeps working.
ALTER TABLE "ScanLabelClaim" ADD COLUMN IF NOT EXISTS "releaseReason" text;
