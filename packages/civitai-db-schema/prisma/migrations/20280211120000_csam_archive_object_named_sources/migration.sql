-- Where the archive read each item the report names: {"<image id>": "original" | "edge-fallback" | "missing"}.
-- NULL on every existing row and on kinds that record no source; readers treat NULL as unknown.
-- Adding a nullable column rewrites no row and does not fire the table's refuse-change triggers.
SET lock_timeout = '3s';

ALTER TABLE "CsamReportArchiveObject" ADD COLUMN IF NOT EXISTS "namedSources" JSONB;

RESET lock_timeout;
