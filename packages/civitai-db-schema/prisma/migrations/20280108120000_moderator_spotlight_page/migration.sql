-- Moderator app: the landing spotlight editor (the Featured hero of /models and /music) at /spotlight.
-- A new page is granted on its own path, so copy the grants of Featured community images
-- (/models/version-showcases); otherwise only moderator:admin can open it.
--
-- HAND-APPLIED. Safe to run BEFORE the moderator release (applyGrants ignores paths not in NAVIGATION).
-- Idempotent (ON CONFLICT DO NOTHING), so re-running never overwrites a grant edited on /admin since.

INSERT INTO "AppPageAccess" ("app", "path", "roles", "updatedById", "updatedAt")
SELECT src."app", '/spotlight', src."roles", src."updatedById", now()
FROM "AppPageAccess" src
WHERE src."app" = 'moderator' AND src."path" = '/models/version-showcases'
ON CONFLICT ("app", "path") DO NOTHING;
