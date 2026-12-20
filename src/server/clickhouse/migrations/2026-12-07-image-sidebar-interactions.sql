-- Image detail sidebar interactions — ClickHouse DDL.
--
-- 🔴 MANUAL. Apply this by hand BEFORE the release that writes it deploys. We do not auto-run DDL.
-- Rows are inserted app-side (Tracker.imageSidebarInteractions, one direct insert per
-- /api/track/batch request), not through the tracker service, so no tracker restart is needed.
-- While the table is missing, each insert fails and is logged to Axiom as "Failed to track" (with
-- `async_insert` some may fail without reaching the log); the page is never affected.
--
-- One row per interaction with a card of the image detail sidebar (docs/image-sidebar-events-plan.md).
-- `userId` comes from the session (0 = signed out); there is no IP or user agent.
-- `card` and `action` are the app's allowlists (IMAGE_SIDEBAR_CARDS / IMAGE_SIDEBAR_ACTIONS in
-- src/server/schema/track.schema.ts). They are strings, not enums, so a new value needs no DDL.
-- `tab` is '' and `targetId` 0 when the interaction has none.
--
-- ORDER BY (card, action, time): the reads are per-card rates over a time window. PARTITION BY month
-- bounds a window scan and lets the TTL drop whole parts. 400 days keeps a year-over-year comparison.

CREATE TABLE IF NOT EXISTS default.imageSidebarInteractions
(
  time DateTime64(3) DEFAULT now64(3),
  userId UInt32,
  imageId UInt32,
  card LowCardinality(String),
  action LowCardinality(String),
  tab LowCardinality(String) DEFAULT '',
  targetId UInt32 DEFAULT 0
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(time)
ORDER BY (card, action, time)
TTL toDateTime(time) + INTERVAL 400 DAY
SETTINGS ttl_only_drop_parts = 1;

-- Verify, BEFORE the deploy:
--
--   EXISTS TABLE default.imageSidebarInteractions;   -- must return 1
--
-- Positive control once the release is live: fold and reopen Generation data on any image, wait a
-- few seconds for the beacon flush, then
--
--   SELECT card, action, count() FROM default.imageSidebarInteractions
--   WHERE time > now() - INTERVAL 1 HOUR GROUP BY card, action;
--
-- must show generationData close/open rows. A zero without that interaction proves nothing.
