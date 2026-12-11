-- `treeFarmAutoHangEvents` — ClickHouse DDL. MANUAL, before the job's run flag goes on.
--
-- One row per Civchan hang, per refused hang (with its code), and per switch a player flips
-- (kind 'toggle', code 'on' | 'off', cosmeticId 0 for the master switch). Ids only, no text.
-- Written by tree-farm/auto-hang.service.ts through Tracker.treeFarmAutoHang. Sorted by user first so
-- the personal-data export (CH_TABLES) reads one player's rows without a scan.
--
-- POST-APPLY: restart civitai-clickhouse-tracker (see ./README.md), then confirm with a toggle:
--
--   SELECT kind, code, count() FROM default.treeFarmAutoHangEvents
--   WHERE ts > now() - INTERVAL 1 HOUR GROUP BY kind, code;
--
-- No trailing semicolon: ClickHouse rejects the file as a multi-statement query otherwise.
--
CREATE TABLE IF NOT EXISTS default.treeFarmAutoHangEvents
(
  ts DateTime64(3, 'UTC'),
  tick String,
  userId Int64,
  cosmeticId Int64,
  kind LowCardinality(String),
  code LowCardinality(String),
  treeId Int64,
  placementId Int64
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (userId, ts)
