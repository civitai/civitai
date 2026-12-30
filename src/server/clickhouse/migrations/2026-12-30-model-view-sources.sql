-- Daily model page views by where the visitor came from — ClickHouse DDL.
--
-- Apply this MANUALLY, and read it back, BEFORE the app code that writes it is deployed. We do not
-- auto-run DDL. Rows sent to a missing table are retried by the tracker beside every other table's
-- and then lost, and it can keep failing for this table until its pods restart.
--
-- Writer: `Tracker.view` (src/server/clickhouse/tracker.ts) and its port in apps/beacon-go, one row per
-- model view with a known source, as `{ modelId, source }`. `day` and `views` come from the defaults
-- here, the way `views.time` does, so a day means the same thing as in `daily_views`.
-- Reader: Creator Studio's model analytics page. It takes the total from `daily_views` and shows the
-- difference as "Not recorded".
--
-- Separate from `views` on purpose: the tracker drops `details` from a `views` row, and a row naming a
-- column that table lacks fails its whole batch.
--
-- No user, IP or referring site is stored. `source` values: MODEL_VIEW_SOURCES in
-- packages/civitai-shared/src/model-view-source.constants.ts.
--
-- Verify, AFTER applying:
--   SHOW CREATE TABLE default.modelViewSources;
-- Positive control, after the app deploy: open a model from the site search box, wait for a flush, then
--   SELECT source, sum(views) FROM default.modelViewSources WHERE day = today() GROUP BY source;
--
-- Always read it with sum(views): merges are lazy, so one key can span several rows.
--
-- Rollback: stop the writer first, then DROP TABLE default.modelViewSources.
CREATE TABLE IF NOT EXISTS default.modelViewSources
(
    `day`     Date DEFAULT today(),
    `modelId` Int32,
    `source`  LowCardinality(String),
    `views`   UInt64 DEFAULT 1
)
ENGINE = SummingMergeTree(views)
ORDER BY (modelId, day, source)
