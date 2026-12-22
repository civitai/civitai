# Entity Metrics

How per-entity counters (tips, followers, reactions, reads, views, downloads, …)
are computed, stored, and read across the site.

## TL;DR

There are **two** metric subsystems running side by side:

| | A. Postgres `*Metric` tables | B. ClickHouse event pipeline |
|---|---|---|
| Storage | One denormalized row per entity | Event log → rolled-up aggregate |
| Kept fresh by | Cron recompute from source (`*.metrics.ts`) | Materialized views, continuously |
| Source of truth | Other Postgres tables (`BuzzTip`, engagement, reactions…) | The events themselves |
| Self-healing? | **Yes** — recomputes from source each run | **Not on its own** — drifts on dropped/duplicate events unless a reconciler corrects it |
| Read via | Prisma (`dbRead.modelMetric…`) | `MetricService` (image feed) |
| Good for | **State** counters with a DB source | **Event** counters with no DB source, + scale |

The coexistence is **partly deliberate and partly a mid-migration artifact**
(see [“Why is the same data in two places?”](#why-is-the-same-data-in-two-places)).

---

## Subsystem A — Postgres `*Metric` cron tables

The original pattern. Each entity has a denormalized metric table
(`ModelMetric`, `ArticleMetric`, `BountyEntryMetric`, `Model3DMetric`,
`ImageMetric`, `ComicProjectMetric`, …) holding pre-computed counters.

```
source-of-truth PG tables                cron (every ~1 min)              read path
─────────────────────────        ─────────────────────────────        ───────────────
BuzzTip ───────────────┐
ComicProjectEngagement ─┼──►  src/server/metrics/<entity>.metrics.ts ──►  "<Entity>Metric"  ──►  Prisma select
reactions, comments… ──┘       (createMetricProcessor.update)              (one row/entity)        in the router
                                          │
                              registered in src/server/jobs/update-metrics.ts
```

- A module is a `createMetricProcessor({ name, update })`
  ([base.metrics.ts](../../src/server/metrics/base.metrics.ts)), wired into the
  `update-metrics` cron via [update-metrics.ts](../../src/server/jobs/update-metrics.ts).
- `update()` recomputes counters from the source-of-truth tables and upserts the
  metric row. Most modules do this **incrementally** (only entities changed
  since `lastUpdate`, found via `getAffected`); small ones (comics) do a **full
  recompute** each pass.
- **Key property: self-healing.** Because every run recomputes from source, a
  bad/missing value is corrected on the next pass. It can only be wrong if the
  cron itself stops running.
- Reads are a single PK lookup of a denormalized row — no aggregation on the hot
  path, and the columns are sortable/filterable (feed “sort by most-tipped”).
- **Merged versions.** Merge Versions deletes the merged-away versions, but their
  ClickHouse history (downloads, generations, earned Buzz, unique generators) stays
  under their deleted ids. `mergeVersions` records each one in `ModelVersionMerge`
  (source → target, chained merges resolved to the final target) and queues the
  model after commit. The model and base-model processors read that table once per
  run (`getMergeLineage`) and fold each target's sources into its ClickHouse queries
  with `transform(modelVersionId, sources, targets, modelVersionId)`, so a unique
  user who used both versions counts once. The download, generation and earned
  tasks recompute a queued model's versions on the next run; earned Buzz otherwise
  runs only on the first run of the day, so off-day it reads queued versions only.

## Subsystem B — ClickHouse event pipeline

The newer pattern (the “v2 + watcher” cutover, ~v5.0.1871). Counters are a
**running sum of delta events**.

```
events                         ClickHouse                                           read path
──────                  ─────────────────────────────────────────────        ────────────────────
Postgres CDC, outbox,   entityMetricEvents_month (written only by the event-engine)
manual_events     ──►        │                       │
(event-engine)               ▼                       ▼
                  entityMetricDailyAgg_today_v2   entityMetricDirty_v3
                  (2-min refresh, today+yesterday)  (enqueued on insert)
                  entityMetricDailyAgg_history_v2      │
                  (sealed daily at 01:00)              ▼
                             └──► entityMetricDailyAgg_v2_prev ──► entityMetricTotal_v3 (additive refresher,
                                  (per-day view)                   every 1m, dirty entities) ──► MetricService
```

Rows the app's tracker writes to the raw `entityMetricEvents` table do **not** reach
`entityMetricEvents_month`: only the event-engine writes it. An app-originated metric has to go
through the event-engine, as compensation and song plays do via `kafka.manual_events`.

- `total = sum(metricValue)` over all events for `(entityType, entityId, metricType)`.
- Read through `MetricService` (images), Redis-cached over ClickHouse.
- feed-go fills the same `metrics:Image:<id>` cache from its own copy of `ENTITY_METRIC_TYPES.Image`
  (`apps/feed-go/internal/hydrate/imagemetrics.go`), and each fill replaces the whole hash, so a
  metric missing there is erased from the cache. A new image metric type goes in both lists
  (`TestImageMetricTypesMatchNode` fails until it does); porting another entity's populate to Go
  needs a copy and a test like these.
- **Key property: NOT self-healing.** Nothing reconciles the running sum against
  a source of truth, so a dropped event under-counts forever. Totals are recomputed from the
  per-day rollups for entities in the dirty queue, which inserts into
  `entityMetricEvents_month` fill (a direct history repair has to enqueue its entities itself).
- Good for **event-only** counters that have no DB ledger (`viewCount`,
  `generationCount`) and for very high read volume (the image feed). (Comic reads
  *used* to live here — see the comics example for why they moved to Postgres.)

### Image `Play` (songs)

A song play is an `entityMetricEvents` row: `entityType: 'Image'`, the song's image id,
`metricType: 'Play'`, value 1. The rule: "Play = 30 s listened or full track if shorter"; the owner's own plays count
too (user decision, 2026-11-13).

The rule follows the streaming industry's standard: Spotify and Apple Music count a play at 30 s
listened, and a replay past 30 s counts again. Two deliberate differences: a song shorter than 30 s
counts when it finishes (those services never count one), and the owner's plays count. A percentage
of the song was considered and rejected: it makes long songs need minutes of listening to count.

- **The server is the only writer.** The client reports a start and a complete
  (`track.songPlayStart`, `track.songPlay`); `src/server/services/song-play.service.ts` decides,
  against its own clock since the start, and emits through `updateEntityMetric`; `track.songPlay`
  answers `counted: true` only when the event was emitted. The shared rule is
  `src/shared/utils/song-play.ts`.
- **The global player reports.** `MusicPlayCounter` feeds the player store's listen progress
  (audio actually played; seeking adds nothing) to `useSongPlayTracker` while a song plays. A song
  shorter than 30 s counts from about a second before its end, since the last `timeupdate` can
  fall short of it, and reports go out in order so a replay's start never overtakes the previous
  playback's complete.
- **Counted only** for a publicly visible audio image, by someone not on
  the metric-excluded list; a start is refused on the same checks. A
  listener is the signed-in user, else the client's network address; an anonymous request whose
  address cannot be established is not counted.
- **De-duplicated before the write**, because this pipeline does not self-heal: one start yields at
  most one play, the same listener's plays of a song are at least the song's length (and at least 30 s) apart, each
  listener is rate-limited, and when Redis is unavailable nothing is counted. A play whose event
  fails to emit is lost, never retried.
- **Reaching the rollups.** The tracker row alone reaches no rollup (see above). Every 5 minutes
  the `sync-song-plays` job (`src/server/jobs/sync-song-plays.ts`) sends a `sync-song-plays` manual
  event; the event-engine handler (`apps/event-engine/src/handlers/manual/sync-song-plays.ts`)
  copies the Play rows `entityMetricEvents_month` does not have yet (logged-out plays, `userId 0`,
  as `-1`) and adds them to the cached `metrics:Image:<id>` hashes, rewrites any sealed day in the last 31 whose total differs from
  `entityMetricDailyAgg_history_v2` (plays that landed after the 01:00 seal), and enqueues those
  songs for a new total. It derives its window from `entityMetricEvents_month`, so a failed or
  missed run is covered by the next one; errors are logged, never redelivered. The
  `disable-app-entity-metrics` flag stops the job as well as the emit.
- **Read** by `MetricService` (`Play` is in `ENTITY_METRIC_TYPES.Image`, `event-engine-common`) for
  the play count on Song Cards and Song Rows (`image.getSongPlays`), and from the day rows of
  `entityMetricDailyAgg_v2_prev` for "Rising this week" on `/music` (plays over today and the 6 days
  before). Not part of `image.getInfinite`'s stats. The populate caches only metrics above zero, so
  a cached hash without a `Play` field reads as 0 plays.
- `Play` is a value of the Postgres enum `EntityMetric_MetricType_Type` because the tracker is typed
  on it. Deploy the regenerated client before applying its migration
  (`20270106120000_entity_metric_play`); no code writes the value to Postgres.

---

## Why is the same data in two places?

Two reasons, and it’s worth separating them:

**1. A legitimate split by counter type.**

- **State counters** — tips, followers, hides, collects. These are *current
  facts* with a clean Postgres source (`BuzzTip`, engagement tables). A
  `SELECT count(…)` is always exact, so subsystem A fits perfectly.
- **Event counters** — views, generations. These are *cumulative over time* with
  **no** Postgres ledger, so only the event stream can reconstruct them →
  subsystem B. (Counter-example: comic reads *looked* like this — the
  `readChapters[]` array was wiped on republish — but we gave them a real ledger
  instead of accepting ClickHouse; see the comics example below. The test isn't
  "is there a DB ledger?" but "is one worth creating?")

**2. A mid-migration artifact (the genuinely wasteful part).**

Image/comic metrics were moved from subsystem A to subsystem B, but
Models/Articles/Bounties were never migrated, and the old `ImageMetric` cron was
left running. So for some entities (notably **Image**), the *same* tip total is
computed **twice** — once into `ImageMetric` (Postgres cron) and once through the
ClickHouse pipeline — and different read paths pick different copies. That
duplication is not by design; it’s an unfinished migration.

> **So: the inefficiency you noticed is real, but localized.** Storing a state
> counter in *both* a self-healing PG table *and* a drift-prone CH pipeline buys
> nothing — it’s the migration that didn’t finish. The non-redundant case is
> event counters, which genuinely only live in ClickHouse.

---

## Who reads what (current state)

| Entity | Tips / followers (state) | Views / reads (event) |
|---|---|---|
| **Model / ModelVersion** | Postgres `*Metric` | — |
| **Article** | Postgres `ArticleMetric` | — |
| **Bounty / BountyEntry** | Postgres `*Metric` | — |
| **Model3D** | Postgres `Model3DMetric` | — |
| **Comic** | Postgres `ComicProjectMetric` | **Postgres** `ComicProjectMetric` (reads via `ComicChapterRead`) |
| **Image** | **ClickHouse** (feed) *and* `ImageMetric` (some paths) | ClickHouse |

Exception: `collectedCount` on Model, Article and Post, and Collection `itemCount`, are counted from
`CollectionItem` in Postgres by the metric jobs (`src/server/metrics/collection-item-counts.ts`), not
summed from ClickHouse. `collectedCount` is distinct collectors, so one account holding an item in
many collections counts once; both count ACCEPTED rows only. The `CollectionItem` CDC events, and a
0 on a status change, only mark which entities to recount. Image's `Collection` is still the
ClickHouse sum. `apps/event-engine/scripts/backfill-collection-item-adder.mjs` gives old bookmark
rows their missing adder and marks every affected entity for a recount.

Image reads tips (`tippedAmount`) from ClickHouse, written by the event-engine from `BuzzTip` and from
the `placement.counted` Outbox rows the paid-placement sweep writes. On images it is display-only: no
sort, ranking, leaderboard or user score reads it. The images search index's tip stat
(`stats.tippedAmountCountAllTime`) is filled from the separate Image `Buzz` metric, not this one.

---

## Drift (why this matters)

Because subsystem B doesn’t reconcile, its counters drift. Measured on comics
(ClickUp 868k4y401):

- Tips: comic 2373 showed **0** vs a true **330** (dropped events).
- Followers: **~92% of comics** showed the wrong count — 125 showed **0
  followers** while having dozens (e.g. comic 424: displayed 1, actual 52).

Subsystem A entities (Models/Articles/Bounties) don’t have this problem — their
cron recomputes from `BuzzTip` every run.

Fixing drift for the entities that *must* stay on ClickHouse (Image family) is
tracked separately: **ClickUp 868k5m8bk** (a reconciliation job that injects a
corrective delta = `truth − current` into the event stream).

---

## Comics — worked example (the current code)

Comics are now **fully Postgres-owned** — every counter is computed into
`ComicProjectMetric` by [comic.metrics.ts](../../src/server/metrics/comic.metrics.ts)
and read via `getComicMetricRows` in
[comics.router.ts](../../src/server/routers/comics.router.ts). **There is no
ClickHouse read path for comics** — `comicMetricsCache` and its populator were
deleted, along with the in-app `entitymetric:*` Redis cache subsystem they were
the last consumer of.

- **State counters** (`tippedCount`, `tippedAmountCount`, `followerCount`,
  `hiddenCount`) recompute from `BuzzTip` + `ComicProjectEngagement`.
- **Read counters** (`readerCount`, `chapterReadCount`) recompute from
  **`ComicChapterRead`** — a per-(user, chapter) table keyed by the *stable*
  `ComicChapter.id`. `readerCount = COUNT(DISTINCT userId)`,
  `chapterReadCount = COUNT(*)`, filtered to `unread = false`.

The cron is **incremental** (`getAffected` over `BuzzTip`,
`ComicProjectEngagement.updatedAt`, and `ComicChapterRead.updatedAt`) and **fully
recomputes** each affected comic from source, so any drift self-corrects on the
comic's next activity. (Correctness across a deploy comes from the migration's
one-time full backfill of every comic — the incremental cron only maintains it.)

This fixed the original tip + follower drift bugs and put comics on the **same
`*Metric` pattern** as Models/Articles/Bounties.

### Why reads moved to Postgres (the interesting part)

Comic reads *looked* like a CH-only event counter, but only because of a storage
defect. They were stored as a position array
(`ComicProjectEngagement.readChapters Int[]`) keyed by chapter **position** — and
`position` is a mutable ordinal (`ComicChapter`'s PK is `(projectId, position)`),
so it shifts on reorder/republish. The code therefore **wiped `readChapters` on
every republish**, Postgres couldn't reconstruct a cumulative count, and the
watcher's ClickHouse total became the de-facto (drifting) source of truth.

The fix wasn't to accept ClickHouse — it was to give reads a **durable Postgres
ledger**. Reads became first-class `ComicChapterRead` rows keyed by the stable
chapter `id`, so they survive reorder/republish and never need wiping (a deleted
chapter's reads drop via FK cascade; reorders/duplicates leave them untouched).
At comic volume (~50K reads/month) a row-per-read table is trivial. So the
"no DB ledger → must use ClickHouse" rule had a third option: **create the
ledger** when the counter is worth owning and the scale is modest.

### Soft-delete for incremental detection

Both removals soft-delete so the incremental cron catches them:
`toggleComicEngagement` sets `type = 'None'` (never a hard delete), and
`markChapterUnread` sets `ComicChapterRead.unread = true`. Each bumps the row's
`updatedAt`, so `getAffected` re-counts the comic and the count goes *down* —
even on a dormant comic. Article/Model still hard-delete engagement (and have no
`updatedAt`), so they hold a stale over-count until the entity next sees
activity. Comics are the reference for "incremental engagement done right";
applying the same recipe (`updatedAt` + soft-delete) to the other `*Engagement`
tables is the general fix.

---

## Where this should go (open question)

**This is not "move everything to Postgres."** Both stores are right for different
jobs; the goal is to remove the *duplication*, not ClickHouse. The end-state is a
**hybrid**, chosen per counter:

- **Event-only counters at large scale** (views, generation — no DB ledger and
  not worth creating one) → **ClickHouse**. The drift here is fixed by
  **reconciliation** (868k5m8bk), not by moving them.
- **Counters that *look* event-only but are worth owning at modest scale**
  (comic reads) → **create a Postgres ledger** (`ComicChapterRead`) and use the
  `*Metric` cron. "No DB source" is often a storage choice, not a law — if the
  volume is modest and the counter matters, give it a source. Self-healing, no
  drift, sortable.
- **State counters at modest scale** with a clean DB source (tips, follows on
  comics/articles/bounties) → **Postgres `*Metric` cron** — simplest and
  self-healing.
- **State counters at large scale** (the Image family) → **genuinely undecided.**
  Continuously-materialized ClickHouse aggregates may scale better than a
  periodic PG cron recompute at hundreds of millions of rows — that's the likely
  reason images moved to CH. But Models run the PG cron at large scale and it
  works fine, so it's not proven. Decide this with the historical context (why
  images were cut over ~v5.0.1871), not by default.

The redundancy to remove is **state counters computed in *both* stores** (e.g.
image tips in `ImageMetric` *and* the CH pipeline). Pick one canonical store per
counter and repoint the readers; don't keep both.

Rule of thumb when adding/reading a counter:

> 1. Has a DB source and the entity is modest-scale? → `*Metric` cron
>    (self-healing, sortable, can't drift).
> 2. *Looks* like a pure event stream, but the counter matters and scale is
>    modest? → **create** a DB ledger (what comics did with `ComicChapterRead`),
>    then → `*Metric` cron. Don't reach for ClickHouse just because no source
>    exists *yet*.
> 3. Genuinely event-only at large scale (raw views), or a huge / read-hot entity?
>    → ClickHouse, but commit to one store and add **reconciliation** so it
>    doesn't drift. Don't read the same counter from both.
