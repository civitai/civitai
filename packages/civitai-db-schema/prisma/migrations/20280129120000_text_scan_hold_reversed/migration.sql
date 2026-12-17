-- Apply by hand AFTER the client carrying this value has deployed. Until then the reversal route
-- refuses (it checks pg_enum first), and every reader names only the older values in SQL, so an old
-- pod never decodes it.
ALTER TYPE "TextScanHoldStatus" ADD VALUE IF NOT EXISTS 'Reversed';
