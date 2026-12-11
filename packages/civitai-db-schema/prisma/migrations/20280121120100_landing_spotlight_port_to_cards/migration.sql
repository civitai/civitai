-- Spotlight v2 replaces v1: copies every LandingSpotlight row into a LandingSpotlightCard, keeping
-- its surface, order, title, hook, enabled state and author. Each card goes after any card already
-- on its surface.
--   Models rows: cover kept; the card and a "View model" button link to the model (and its version
--   when the row named one); a "Read the launch" button when the row named an article; a blue
--   "New launch" badge when the row was a launch. v1's "Open in generator" button has no link form,
--   so it is not carried over.
--   Music rows: the song's own cover (Track."coverImageId") becomes the card cover; the card links to
--   the song page.
-- A cover that is not public at PG keeps the card off the hero, as for any card; the moderator
-- editor shows the reason.
--
-- MANUAL APPLY, after 20280121120000_landing_spotlight_card_color. Run it once: a row whose surface,
-- title and link already exist as a card is skipped, so a second run copies nothing new.
INSERT INTO "LandingSpotlightCard"
  ("surface", "position", "title", "hook", "coverImageId", "href", "buttons", "badges", "enabled",
   "createdById", "createdAt", "updatedAt")
SELECT
  s."surface",
  s."position" + COALESCE(
    (SELECT MAX(c."position") + 1 FROM "LandingSpotlightCard" c WHERE c."surface" = s."surface"), 0),
  s."title",
  s."hook",
  CASE WHEN s."surface" = 'Music' THEN t."coverImageId" ELSE s."coverImageId" END,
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
  s."enabled",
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
