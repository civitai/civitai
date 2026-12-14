-- model_version_public: every model version that civitai lists to a signed-out viewer who is
-- neither the owner nor a moderator, as ("id", "modelId"), on either site face: content level is
-- left to the consumer (below).
--
-- For a read-only consumer (e.g. the models registry origin) that must serve only what the site
-- serves publicly, without restating the rules. A view runs with its OWNER's rights (do not set
-- security_invoker), so such a role needs SELECT on this view only: no column grants on the flag
-- columns below. A new hide flag is a change to this body alone, and every consumer picks it up.
-- Keep it a plain SELECT over JOINs (no DISTINCT, aggregate or window) so the planner inlines it.
--
-- Gates, the site's anonymous arm (paths from the repo root):
-- - model published, not private, not taken down, not POI: getModelsRaw
--   (src/server/services/model.service.ts), modelNotWithheldSql (src/server/utils/model-withheld.ts),
--   OWNER_ONLY_LISTING_AVAILABILITY (src/server/utils/listing-availability.ts), poiModelVisibleSql
--   (src/server/utils/poi-model-visibility.ts).
-- - version published, release time passed (or none recorded), not private: canViewModelVersionStatus
--   (src/server/common/model-version-visibility.ts) and filterViewableModelVersions
--   (src/server/services/model-version-visibility.service.ts), as the model page and the by-id reads
--   apply them.
-- - model not soft-deleted. Redundant with status today (a delete sets status 'Deleted', a publish
--   clears "deletedAt"), kept so a row left half-written stays hidden.
-- Stricter than the site's anonymous listing (some other public surfaces apply these):
-- - not unlisted, not a ToS violation (the listing reads neither), not minor-flagged (the listing
--   hides minor-flagged models only at mature browsing levels); the owner is not deleted or banned
--   (a ban unpublishes the owner's models unless the moderator opts out).
-- A consumer may rely on these: relaxing one widens what every consumer serves.
-- Left to the consumer, because they depend on the viewer's settings: the browsing level
-- ("nsfwLevel", "nsfw", mature-restricted base models), hidden users/models/tags, blocked users.
-- Also left to the consumer: Archived models, which the feed hides unless asked but the model page
-- and the by-id reads list (only their downloads are withheld), so this view keeps them.
-- Not here either: usage gates (paid or early access, usageControl, weights locks), which decide
-- what a viewer may download, not whether the version is listed.
-- Not security_barrier, so the planner can inline it. The cost: a role that reads it can, by
-- default, create a temporary function (TEMP and USAGE on SQL/plpgsql go to PUBLIC) and make the
-- planner call it on rows the joins below later drop, and so learn the version and model ids this
-- view hides (nothing else). A consumer that must not learn even those needs TEMP revoked from
-- it, or security_barrier and a plan re-check.
-- It depends on every column it names: a later migration that drops or retypes one of them must
-- drop or replace this view first (and tell its consumers).
-- model-version-public.pglite.test.ts pins each gate.
CREATE OR REPLACE VIEW public.model_version_public AS
SELECT mv.id, mv."modelId"
FROM "ModelVersion" mv
JOIN "Model" m ON m.id = mv."modelId"
JOIN "User" u ON u.id = m."userId"
WHERE m.status = 'Published'
  AND m."deletedAt" IS NULL
  AND m.availability <> 'Private'
  AND m.mode IS DISTINCT FROM 'TakenDown'
  AND NOT m.poi
  AND NOT m.unlisted
  AND NOT m."tosViolation"
  AND NOT m.minor
  AND mv.status = 'Published'
  AND mv.availability <> 'Private'
  AND (mv."publishedAt" IS NULL OR mv."publishedAt" <= now())
  AND u."deletedAt" IS NULL
  AND u."bannedAt" IS NULL;
