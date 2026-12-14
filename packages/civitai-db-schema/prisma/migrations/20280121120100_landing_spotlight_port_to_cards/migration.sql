-- Spotlight v2 replaces v1: copies every LandingSpotlight row into a LandingSpotlightCard, keeping
-- its surface, order, title, hook, author and (see below) enabled state. Each card goes after any card already
-- on its surface.
--   Models rows: cover kept; the card and a "View model" button link to the model (and its version
--   when the row named one); a "Read the launch" button when the row named an article; a blue
--   "New launch" badge when the row was a launch. v1's "Open in generator" button has no link form,
--   so it is not carried over.
--   Music rows: the song's own cover (Track."coverImageId") becomes the card cover; the card links to
--   the song page and names the song, so the hero shows its play button.
-- A cover that is not public at PG keeps the card off the hero, as for any card; the moderator
-- editor shows the reason.
-- A row goes live only if it passes v1's read-time checks now. Models: the model, its version and
-- article published and public, owned by the official account. Music: the song scanned, unrestricted
-- and rated PG, in a published post that is not private, and not listed on a report. v2 cards do not
-- re-check the entity they link to, so an enabled row v1 was holding back (a launch staged before its
-- model went public) ports disabled; a moderator enables it once it is public.
--
-- MANUAL APPLY, after 20280121120050_landing_spotlight_card_song. Run it once: a row whose surface,
-- title and link already exist as a card is skipped, so a second run copies nothing new.
INSERT INTO "LandingSpotlightCard"
  ("surface", "position", "title", "hook", "coverImageId", "songImageId", "href", "buttons", "badges", "enabled",
   "createdById", "createdAt", "updatedAt")
SELECT
  s."surface",
  s."position" + COALESCE(
    (SELECT MAX(c."position") + 1 FROM "LandingSpotlightCard" c WHERE c."surface" = s."surface"), 0),
  s."title",
  s."hook",
  CASE WHEN s."surface" = 'Music' THEN t."coverImageId" ELSE s."coverImageId" END,
  CASE WHEN s."surface" = 'Music' THEN s."entityId" END,
  l.href,
  CASE WHEN s."surface" = 'Models' THEN
    jsonb_build_array(jsonb_build_object('label', 'View model', 'href', l.href))
    || CASE WHEN s."articleId" IS NOT NULL
         THEN jsonb_build_array(jsonb_build_object('label', 'Read the launch',
                                                   'href', '/articles/' || s."articleId"))
         ELSE '[]'::jsonb END
  ELSE '[]'::jsonb END,
  CASE WHEN s."isLaunch"
    THEN jsonb_build_array(jsonb_build_object('label', 'New launch', 'color', 'blue'))
    ELSE '[]'::jsonb END,
  s."enabled" AND CASE WHEN s."surface" = 'Music' THEN EXISTS (
    SELECT 1 FROM "Image" i JOIN "Post" p ON p."id" = i."postId"
    WHERE i."id" = s."entityId" AND i."type" = 'audio' AND i."ingestion" = 'Scanned'
      AND i."blockedFor" IS NULL AND i."needsReview" IS NULL AND NOT i."tosViolation"
      AND NOT i."acceptableMinor" AND NOT i."minor" AND i."nsfwLevel" = 1
      AND p."publishedAt" <= NOW() AND p."availability" <> 'Private'
      AND NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i."id")
  ) ELSE EXISTS (
    SELECT 1 FROM "Model" m
    WHERE m."id" = s."entityId" AND m."status" = 'Published' AND m."deletedAt" IS NULL
      AND m."userId" = 12042163 -- the official account
      AND NOT m."poi" AND NOT m."minor" AND NOT m."tosViolation" AND NOT m."nsfw"
      AND NOT m."unlisted" AND m."availability" <> 'Private'
  ) AND (s."modelVersionId" IS NULL OR EXISTS (
    SELECT 1 FROM "ModelVersion" v
    WHERE v."id" = s."modelVersionId" AND v."status" = 'Published' AND v."availability" <> 'Private'
  )) AND (s."articleId" IS NULL OR EXISTS (
    SELECT 1 FROM "Article" a
    WHERE a."id" = s."articleId" AND a."status" = 'Published' AND a."ingestion" = 'Scanned'
      AND a."nsfwLevel" BETWEEN 1 AND 3 AND NOT a."tosViolation" AND NOT a."unlisted"
      AND a."availability" <> 'Private'
  )) END,
  s."createdById",
  NOW(),
  NOW()
FROM "LandingSpotlight" s
LEFT JOIN "Track" t ON s."surface" = 'Music' AND t."imageId" = s."entityId"
CROSS JOIN LATERAL (
  SELECT CASE WHEN s."surface" = 'Music' THEN '/images/' || s."entityId"
              ELSE '/models/' || s."entityId"
                   || COALESCE('?modelVersionId=' || s."modelVersionId", '') END AS href
) l
WHERE NOT EXISTS (
  SELECT 1 FROM "LandingSpotlightCard" c
  WHERE c."surface" = s."surface" AND c."title" = s."title" AND c."href" = l.href
)
ORDER BY s."surface", s."position", s."id";
