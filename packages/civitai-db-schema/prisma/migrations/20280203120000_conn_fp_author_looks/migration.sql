-- conn_fp: what the data platform's Feature Pages connector may show of a comment's author, their picture
-- and what they wear. Additive: two new views, and one column at the end of "User" (CREATE OR REPLACE VIEW
-- may only append one, and keeps the view's grants).
--
-- Apply as the owner of the site tables. Grants on the two new views are managed by infra, not here: until
-- then the connector cannot read them. Re-runnable.

-- "User"."image" is not here and must never be: nothing records that it was scanned.
CREATE OR REPLACE VIEW conn_fp."User" WITH (security_barrier = true) AS
SELECT u."id", u."username", u."deletedAt", u."bannedAt", u."muted", u."profilePictureId"
FROM public."User" u
WHERE u."id" IN (SELECT c."userId" FROM public."CommentV3" c WHERE c."entityType" = 'featurePage');

-- Only pictures that may be shown to anyone: scanned, PG, not a violation, not blocked, not in review, so a
-- hidden picture stays in the database. Stricter than servableProfilePictureSql, never looser.
-- "needsReview" names why a picture is held, so only "inReview" is readable.
CREATE OR REPLACE VIEW conn_fp."ProfilePicture" WITH (security_barrier = true) AS
SELECT i."id", i."url", i."type", i."ingestion", i."scannedAt", i."nsfwLevel", i."tosViolation",
  i."needsReview" IS NOT NULL AS "inReview"
FROM public."Image" i
WHERE i."type" = 'image' AND i."ingestion" = 'Scanned' AND i."scannedAt" IS NOT NULL AND i."nsfwLevel" = 1
  AND NOT i."tosViolation" AND i."needsReview" IS NULL AND i."blockedFor" IS NULL
  AND EXISTS (SELECT 1 FROM public."User" u JOIN public."CommentV3" c ON c."userId" = u."id"
  WHERE u."profilePictureId" = i."id" AND c."entityType" = 'featurePage');

-- One row per Feature Pages comment author who wears something, as the finished value of the platform's
-- comment@v1 authorCosmetics: no cosmetic owned but not worn, and nothing of a worn one's shop listing.
--   worn       "equippedAt" set and "equippedToId" null; of each type the last one put on
--   withheld   the rule of getWithheldCosmeticIds, but a listing that is not Published and has no recorded
--              verdict ("displayApproved") counts as withheld, where the site also reads its history
--   values     one that does not fit comment@v1's limits is left out: the platform drops a record that does
--              not fit its schema, which would hide the comment itself
CREATE OR REPLACE VIEW conn_fp."AuthorCosmetics" WITH (security_barrier = true) AS
SELECT u."id" AS "userId", w."cosmetics"
FROM public."User" u
CROSS JOIN LATERAL (
  SELECT jsonb_object_agg(v."slot", v."value") AS "cosmetics"
  FROM (
    SELECT DISTINCT ON (c."type") c."type", c."name", c."data" AS d,
      CASE WHEN c."data"->>'url' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/'
        || (c."data"->>'url') || '/width=96,optimized=true/' || (c."data"->>'url') || '.jpeg' END AS url
    FROM public."UserCosmetic" uc
    JOIN public."Cosmetic" c ON c."id" = uc."cosmeticId"
    WHERE uc."userId" = u."id" AND uc."equippedAt" IS NOT NULL AND uc."equippedToId" IS NULL
      AND c."type" IN ('Badge', 'NamePlate', 'ProfileDecoration')
      AND (c."createdById" IS NULL OR CASE
        WHEN EXISTS (SELECT 1 FROM public."CosmeticShopItem" s WHERE s."cosmeticId" = c."id" AND s."addedById" = c."createdById")
        THEN EXISTS (SELECT 1 FROM public."CosmeticShopItem" s WHERE s."cosmeticId" = c."id" AND s."addedById" = c."createdById"
          AND (s."status" = 'Published' OR (coalesce(s."meta"->'takedown', 'null') IN ('null', 'false') AND s."meta"->'displayApproved' = 'true')))
        ELSE c."flags" & 4 = 0 END)
    ORDER BY c."type", uc."equippedAt" DESC, c."id"
  ) x
  CROSS JOIN LATERAL (SELECT
    CASE x."type" WHEN 'Badge' THEN 'badge' WHEN 'NamePlate' THEN 'nameplate' ELSE 'decoration' END AS "slot",
    CASE
      WHEN x."type" = 'Badge' AND x.url IS NOT NULL AND x."name" <> '' THEN
        jsonb_build_object('url', x.url, 'name', left(x."name", 100))
        || CASE WHEN x.d->'animated' = 'true' THEN '{"animated": true}'::jsonb ELSE '{}' END
      WHEN x."type" = 'ProfileDecoration' AND x.url IS NOT NULL THEN
        jsonb_build_object('url', x.url)
        || CASE WHEN x.d->>'offset' ~ '^-?[0-9]{1,2}([.][0-9]{1,3})?(px|%)$' THEN jsonb_build_object('offset', x.d->'offset') ELSE '{}' END
        || CASE WHEN x.d @@ 'strict $.offsets.top >= -50 && $.offsets.top <= 50 && $.offsets.right >= -50 && $.offsets.right <= 50
            && $.offsets.bottom >= -50 && $.offsets.bottom <= 50 && $.offsets.left >= -50 && $.offsets.left <= 50'
          THEN jsonb_build_object('offsets', jsonb_build_object('top', x.d->'offsets'->'top', 'right', x.d->'offsets'->'right',
            'bottom', x.d->'offsets'->'bottom', 'left', x.d->'offsets'->'left')) ELSE '{}' END
      WHEN x."type" = 'NamePlate' AND x.d->>'variant' = 'text' AND x.d->>'color' ~ '^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$' THEN
        jsonb_build_object('variant', 'text', 'color', x.d->'color')
      WHEN x."type" = 'NamePlate' AND x.d->>'variant' = 'gradient'
        AND x.d->'gradient'->>'from' ~ '^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$'
        AND x.d->'gradient'->>'to' ~ '^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$' THEN
        jsonb_build_object('variant', 'gradient', 'gradient', jsonb_build_object('from', x.d->'gradient'->'from', 'to', x.d->'gradient'->'to')
          || CASE WHEN x.d @@ 'strict $.gradient.deg >= 0 && $.gradient.deg <= 360' THEN jsonb_build_object('deg', x.d->'gradient'->'deg') ELSE '{}' END)
        || CASE WHEN x.d->'animated' = 'true' THEN '{"animated": true}'::jsonb ELSE '{}' END
    END AS "value") v
  WHERE v."value" IS NOT NULL
) w
WHERE w."cosmetics" IS NOT NULL
  AND u."id" IN (SELECT c."userId" FROM public."CommentV3" c WHERE c."entityType" = 'featurePage');
