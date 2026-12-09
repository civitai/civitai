# feed-go — design

A Go service that answers one tRPC procedure, `image.getImagesAsPostsInfinite` (the model / Model3D
gallery feed), for the request shapes it has ported, and hands every other request back to the Node
app. It exists to **measure** one question before anything bigger is decided:

> Does moving a hot read path off Next.js / Node / Prisma cut the CPU spent per request enough to
> justify re-platforming more of them?

Measured in production, this procedure is the heaviest single tRPC procedure by CPU, and its cost is
diffuse — garbage collection, serialization, the Redis cache layer, the Prisma engine, framework
overhead — so no single Node-side fix removes it. A faithful port of one procedure, compared on the
same traffic, answers the question with a number instead of an argument.

This document covers what the service does, what it reuses, how it identifies the viewer, how traffic
reaches it, how parity is proven before it serves anyone, and how the CPU comparison is made. The
last sections list what is **not** at parity and what a deployment needs.

Five more ports run in **shadow only** (nothing routes public traffic to them): the public REST
endpoint `GET /api/v1/images` (§13), the tRPC procedures `image.getInfinite`, the flat image feed
(§14), and `model.getAll`, the model browse feed (§15), and the REST model endpoints
`GET /api/v1/models` and `GET /api/v1/models/[id]` (§16). (`image.getInfinite`, `model.getAll` and the
two REST model endpoints each also have a public route that computes nothing unless its own serve
switch is on, default off: §14.8, §15.8, §16.8.) `POST /api/search/[...path]`, the site search, is
shadowed the same way, with a public route behind its own default-off switch (§18).
`homeBlock.getHomeBlock`, one home-page block, has a public route behind its own default-off switch and
no shadow: it answers only the shared cache entry's hit, which needs no build (§21). They share the hydration readers, the caches
(and the images ports the feed-service client), the shadow queue and the metric families, told
apart by a `feed_endpoint` label (not `endpoint`: that is a reserved scrape target label, which would
overwrite ours).

---

## 1. What the Node procedure does

> **Deleted** (§20.1): the Node implementation described here is gone; the procedure forwards to this
> service. This section is the record of what was ported; the code is at
> `git show 6914abeda8:src/server/controllers/image.controller.ts` (`getImagesAsPostsInfiniteHandler`).

Router `src/server/routers/image.router.ts` (`heavyProcedure`, input `getInfiniteImagesSchema`) →
handler `getImagesAsPostsInfiniteHandler` (`src/server/controllers/image.controller.ts`) → read path
`getAllImages` / `getAllImagesIndex` (`src/server/services/image.service.ts`), picked by the
`image-index-feed` flag (`fetchFn`). **That flag is on in production**, so production pages come from
`getAllImagesIndex`: the image feed service (`FEED_SERVICE_URL`, `serveImagesFromFeedService` →
`serveFromFeed`) picks and orders a page of image ids for a query built by
`mapSearchInputToFeedQuery`, and the Postgres query of step 3 below, run with `ids` and without the
model scope, paging or period (`feedHydrateQuery`), supplies the rows. Its cursor is the feed's own
keyset, sent to clients as `feed:<a>:<b>`, or `feed:hot:<a>:<b>` under the Hot sort (a cursor read under a sort
other than the one that issued it restarts at the first page). With the flag off, every page is the Postgres path:

1. **Middleware** clamps the input's browsing level to the domain cap before the schema default
   applies (`applyDomainFeature`): signed out → PG; signed in where NSFW is not viewable (SFW host,
   restricted region) → PG|PG-13; otherwise uncapped.
2. **Model-gallery gates.** The model's gallery settings (Redis, JSON); the held level of a minor or
   SFW-only model (`getHeldGalleryLevel`, intersected into the level); a taken-down model's gallery is
   its owner's only (`isGalleryWithheldFrom`); pinned posts and a sponsored post on the first page.
3. **Page loop.** `getAllImages` with `limit × 2` overscan, images merged by `postId`, until `limit`
   posts or the end. Each `getAllImages` call:
   - applies the browsing-settings addons (POI / minor / tag exclusions, from system Redis or the
     defaults) and the hide-challenges tag;
   - runs one SQL query (`ImageResourceNew` → `Image` → `Post` for a model gallery), keyset-paged on
     the image id, with the viewer's own carve-outs (`OR p."userId" = <viewer>` on availability,
     `blockedFor`, POI, minor, excluded tags), cached in Redis for 10 minutes for model galleries;
   - hydrates in parallel from per-id Redis caches (msgpack): creator basic data, creator cosmetics,
     profile pictures, image frame cosmetics, event decorations, video thumbnails, tag ids, metric
     counts (watcher-fed Redis hashes in front of ClickHouse), and the viewer's own reactions
     (Postgres); Model3D link visibility. The cache reads go out in one Redis pipeline per
     dependency stage (`hydrate.Sources.Page`): every per-id key and metric hash at once, then the
     cosmetic records both cosmetic joins need; the Postgres miss reads run after it, in parallel
     (and, for the caches Node fills on read, the miss computations of §3.1);
   - drops, for anyone but a moderator, images of unpublished / scheduled posts that are not the
     viewer's own.
4. **Posts.** With `gallery-lazy-post-images` on (production), each post the page holds fewer images
   of than its row count (`getPostImageCounts`) is fetched again whole, by `postIds` in the requested
   sort, in batches of at most 25 posts / 200 rows (`packPostCompletions`), and the missing images are
   appended. Then: creators' reviews of the model, per-post fields, a per-sort ordering, wire trims;
   with lazy post images on, each post carries its first 6 images (after the Newest index sort) and
   `imageCount`, the whole post's count (`buildPostImagesWire`).
5. **Encoding.** superjson (devalue only for web bundles on pools that opt in, never for a cacheable
   response). Signed-out responses carry `public, max-age=60, s-maxage=60, stale-while-revalidate=30`.

## 2. What this service does

The same steps, in Go, for a **supported subset** of inputs — and nothing else.

**The rule:** answer only what can be answered exactly as Node would; otherwise **fall back**. A
fallback is not an error. Serving, the request is reverse-proxied to the Node app unchanged (same
path, same `Host`, same cookies). Shadowing, it is counted as `unsupported` with a reason label. The
per-reason fallback rate *is* the measured list of what is left to port, ordered by traffic.

Supported today:

| Area | Supported | Falls back |
|---|---|---|
| Input | model / version / Model3D / global feed; sorts Most Reactions, Most Comments, Most Collected, Newest, Oldest; period filters; `types`, `generation`, `withMeta`, `fromPlatform`, `disablePoi`, `disableMinor`, `hideChallenges`, `excludedTagIds`, `excludedUserIds`, `tools` (images holding every listed tool: the `ImageTool` clause on every Postgres read, the positive ids as the feed query's `tools`), the filter store's `followed` (cache policy only: the handler sends `followed: false` to every fetch), `notPublished` (coerced; drafts only, `p."publishedAt" IS NULL`, where getAllImages honours it: a moderator or the viewer's own creator scope; the feed page `flag:unpublished:no-user` without a creator, else `visibility=unpublished`), `pending` (z.boolean; the pending view on every getAllImages call, the feed page `flag:pending`) and `poiOnly` / `minorOnly` (a moderator's filter on every getAllImages call; the feed mapper ignores them) `baseModels` (as sent: the resource base-model clause on every getAllImages call, the non-empty names on the feed query) and `newCreators` (z.boolean: the request's "new & upcoming" board on every getAllImages call and the feed query, the addons resolved under the `newCreators` scope, an empty board an empty feed page) behind `FEED_GO_GALLERY_SERVE_FILTER_KEYS` (default off; any truthy one never edge-cached); the creator scope (`userId`, or a `username` resolved on the replica) behind `FEED_GO_GALLERY_SERVE_INPUT_USER` (default off): every getAllImages call keeps that creator's images (`i."userId" = <creator>`; the viewer's own page never cached), the feed query sent `userIds`; `hidden: true` behind `FEED_GO_GALLERY_SERVE_INPUT_HIDDEN` (default off; z.boolean): beside a `modelId` the owner's hidden view, checked first (a moderator, or the model's `userId` equal to the session user, else an empty gallery), its page and completions given the version's `hiddenImages` as `ids` (an empty list is no filter, as in Node; on the feed path the positive ids, the first 200, sent after `techniques`, only impossible ones `ids:none`, an empty page), the pinned and sponsored posts fetched without them; any `hidden: true` never edge-cached (`isViewerScopedImageFeed`); `postId` behind `FEED_GO_GALLERY_SERVE_INPUT_POST_ID` (default off): every getAllImages call keeps that post's images (`i."postId" = <postId>`), the pinned and sponsored posts (and a page without a model scope) ordered by `i."index", i."id"` (`postId && !modelId`: the handler clears `modelId` on those fetches), the feed-service page refused to the site caller (`input:postId`, Node's empty page, no feed call); the keys zod strips (`view`, `section`, `query`, `similarTo`, `search`, `useIndex`, `includeMeta`) read as absent behind `FEED_GO_GALLERY_SERVE_STRIPPED_KEYS` (default off; image.getInfinite's §5.1 exception); `scheduled` behind `FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED` (default off; z.coerce.boolean, JS truthiness): every getAllImages call (the pinned and sponsored posts, the Postgres page and its completions) keeps the signed-in viewer's own posts scheduled for later (`p."publishedAt" < now() OR (p."userId" = <viewer> AND p."publishedAt" > now())`, signed out no change), the feed-service page is refused without a creator scope (`flag:scheduled:no-user`: Node's empty page, no feed call), and the answer is never edge-cached (`isViewerScopedImageFeed`), `techniques` (images with an `ImageTechnique` row for any listed id, likewise; the positive ids as the feed query's `techniques`, none sent when none is positive), `tags` (the blocked browsing tags stripped first, `blocked-tags-*` when that list cannot be read, only blocked ones an empty gallery; then images carrying any of the rest on every Postgres read, never cached, the positive ids as the feed query's `tags`); cursors: on the feed-service path `feed:<a>:<b>`, `offset\|entry`, a number (an offset there); on the Postgres path a positive integer | `hidden` with `FEED_GO_GALLERY_SERVE_INPUT_HIDDEN` off (`input-hidden`) and on, a non-boolean (`input-invalid`), `userId` / `username` with `FEED_GO_GALLERY_SERVE_INPUT_USER` off (`input-<key>`) and on, a `userId` of 0 (`gallery-user-zero`), one not a positive int4 or a username outside usernameSchema (`input-invalid`), a username the replica does not hold (`username-miss`), collection / reactions / followed / baseModels / pending / jumpTo / hub inputs, `scheduled` with `FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED` off (`input-scheduled`), `postId` with `FEED_GO_GALLERY_SERVE_INPUT_POST_ID` off (`input-postId`) and on, a negative, fraction or non-int4 one (`input-invalid`) or, on the Postgres path, one without a model scope (`gallery-post-index-order`: paged on the nullable index, not ported), a key zod strips with `FEED_GO_GALLERY_SERVE_STRIPPED_KEYS` off (`input-unknown-key`), `include` beyond the default, Random / Recently Added sorts with `FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS` off (`input-sort`) and on, the Postgres path (`gallery-sort-query`: getAllImages) and a Random version first page whose getAllImages call answers before its refusal (a username scope, a level of unselectable bits only; also `gallery-sort-query`), otherwise answered with the app's 400: on a version's first page with pinned posts or a sponsored post to fetch, getAllImages' `<sort> sort requires a collectionId` (Recently Added ahead of its blocked-tag check, Random past it, so Random with every tag blocked is the empty page), else `Sort "<sort>" is not supported` where the feed mapper reaches the sort (an earlier mapper refusal stays its empty page); a `tools` or `techniques` entry that is not an int4 (`input-tools`, `input-techniques`: Node binds it against an integer type, and that cast is not reproduced); cursors Node answers with a 400 (`feed-cursor:unparsed`, `feed-offset>20000`, `input-cursor` on the Postgres path) |
| Viewer | signed out; `civ-token` cookie sessions, either slot or both (read in the main app's order, §4); a full-scope personal API key the app's principal cache holds (`FEED_GO_BEARER_AUTH`, §4.2) | every other API key and OAuth bearer token (§4.2), a session user not in the shared cache, verified crawlers |
| Gallery gates | settings from cache, held level, taken-down models; a settings key absent from the cache rebuilt as Node rebuilds it behind `FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS` (default off; with `gallery-settings` written back the whole entry, then read; without the write-back only the hold would be known, which cannot name a version's pinned posts, skipped on every page, nor its hidden images, so the miss stays `gallery-settings-miss`); page-1 pinned posts (narrowed to the version, pinned-first ordering); the page-1 sponsored post (see below) | a settings key Node would rebuild; a sponsored post for a viewer whose `creator-promotions` value is unknown here (`sponsored-post`); two or more live runs on one version (`sponsored-rotation`, Node picks one at random); a failed promotion lookup (`sponsored-lookup`); a payload or gallery level this service does not read as Node does (`sponsored-data`) |
| Pages | the feed-service path (flag on) and the Postgres path (flag off); the lazy post completion on both | a failed or non-200 feed call (`feed-unavailable`, `feed-status`); a hydrate that filters out every id (`feed-hydrate-empty`) |
| Hydration | every cache hit; Postgres miss paths for basic user data, cosmetics, profile pictures, thumbnails; computed misses (§3.1) on user cosmetics, image frames, tag ids and event decorations, and with a ClickHouse reader on metric hashes | misses on metric hashes without a ClickHouse reader (`metrics-miss`); a failed miss computation (`<reason>-failed`) |
| Flags | see §8 | the index path without `FEED_SERVICE_URL` (`index-feed-unconfigured`) |

**First page of a version gallery** (`internal/feed/firstpage.go`, `promotion.go`), in the handler's
order and always on the Postgres path whatever `image-index-feed` says:

- *Pinned posts:* the version's `pinnedPosts` are fetched whole (no model scope, no cursor, the
  request's own sort, period, level and filters, 20 × 20 rows), narrowed to media the version made or
  that has no resource rows (`filterPinnedImagesToVersion`), and kept off every page by the page loop.
  They are merged with the page by ascending post id, marked `pinned`, not completed (fetched whole
  already), and sorted first under every ported sort.
- *Sponsored post* (`getSponsoredGalleryPost`): approved `galleryPromotion` placements on the model
  resolved within the last 7 days, parsed as `parseGalleryPromotionData` does, live by
  `isPromotionLive`, made for this version; served at the accept-frozen level held to the model's
  platform lock today (else the host's gallery level); fetched at `(preCap ?? level) & serving`
  (20 rows) unless it is a pinned post, with the browsing-settings addons resolved at that level
  (getAllImages resolves them per call, so they can differ from the page's), and only the
  host-approved images kept. It goes after the
  pinned posts, or second (`sponsoredSlotIndex`), with no review and no per-post index sort, and its
  post is kept off the page.

Layout:

```
cmd/feed-go          wiring, listeners, fallback proxy
internal/trpc        tRPC v11 query/response envelopes
internal/superjson   the superjson writer the client decodes
internal/auth        session JWS verification, revocation registry, cached session user
internal/browsing    level flags, domain cap, browsing-settings addons, host color, region rules
internal/feed        input parsing, the SQL, page sources, page loop, post completion, grouping and
                     ordering, gallery gates; the REST /api/v1/images port (v1query.go, v1images.go);
                     the image.getInfinite port (infinite.go)
internal/modelfeed   the model.getAll port: input, the getModelsRaw SQL, the page loop and the wire
internal/feedsvc     the image feed service: query mapper, cursor codec, HTTP client
internal/hydrate     read-only cache readers (msgpack) and miss paths; the page-cache enumeration
                     and the presence check of the Go-first probe (presence.go)
internal/shadow      the comparators (superjson envelope; plain JSON for REST) and classifiers (by
                     post id; by item id for a flat page and REST)
internal/server      HTTP handlers (the Go-first probe: probe.go), metrics
internal/fallback    the fallback error and its reasons
```

## 3. What it reuses

- **Postgres:** the same read replica the Node path reads this procedure from
  (`DATAPACKET_DATABASE_RO_URL`, falling back to `DATABASE_REPLICA_URL`). Read-only. The pool is
  bounded explicitly (`internal/dbpool`): at most `FEED_GO_DB_MAX_CONNS` connections (default 8,
  sized for the shadow workers and their hydration fan-out; see the package comment), none kept open
  when idle, a 30-minute connection lifetime and a 5-minute idle timeout. A `pool_max_conns`,
  `pool_min_conns`, `pool_max_conn_lifetime` or `pool_max_conn_idle_time` in the database URL wins.
  The pool's acquire and connection stats are exported at scrape time as `feed_go_db_pool_*{pool="replica"}`
  (and `{pool="primary"}` when the primary pool is open; `internal/dbpool/stats.go`).

  *Worst-case fan-out, as of 2026-11-14:* shadow concurrency is `FEED_GO_SHADOW_WORKERS` (4 in the
  deployment) comparisons; each runs its page queries one at a time, each followed by a parallel
  hydration of nine lookups of which at most eight can reach Postgres at once (basic users, cosmetics,
  profile pictures, user cosmetics, frames and event decorations on a cache miss — the last three
  each one lookup query, then at most two sequential withheld-cosmetic queries; video thumbnails; a
  signed-in viewer's reactions), then a
  3D-model read when the page has any. With lazy post images on, a comparison then runs one post-count
  query and up to `FEED_GO_COMPLETION_CONCURRENCY` (default 4, `feed.DefaultCompletionConcurrency`)
  completion fetches at once,
  each a page query plus its hydration. So the worst case is ~4 × 4 × 8 = 128 concurrent reads, and the
  common case is far fewer (page queries plus the reads that always go to Postgres). 8 covers the
  common case with headroom and makes a burst wait instead of opening 80 pooler connections per pod.
  Page 1 of a gallery with pinned posts or a sponsored post adds one sequential fetch (plus its
  hydration) for each before the page loop, which does not raise that worst case.
- **Redis (cache cluster):** the same per-id caches, read-compatibly: plain msgpack maps
  (msgpackr's module-level `pack`, `useRecords: false`), Dates as the timestamp extension, `undefined`
  as fixext type 0, `notFound` / `debounce` markers honoured, stale entries served. **By default this
  service never writes those keys** — a Go encoding bug cannot poison a cache the Node app reads.
  The cost: a miss Go computes (§3.1) stays a miss for the next reader until Node fills it.
  `FEED_GO_CACHE_WRITEBACK=<cache>,…` writes what Node writes instead, for the caches it lists (§3.1). The shadow does **not**
  measure how often misses happen: a sample reaches this service after Node has answered the same
  request, so Node has just filled every key it read and the shadow almost never sees a miss.
  Serving reads first, before Node, so it needs a Go-first measurement of the miss rate (the cache
  reads alone, on requests Node has not answered) and Go-side miss filling for every cache it reads
  — §3.1 covers the image path's per-entity caches; a miss on any other (model.getAll's, §15) is
  still a fallback to Node.
- **Redis (system):** the session revocation registry and the browsing-settings addons. Reached the
  way the Node app reaches it (`packages/civitai-redis`, `getBaseClient('system')`), from the same
  env vars, so one deployment config feeds both (`internal/sysredis`):
  - `REDIS_SYS_SENTINELS` non-empty → **Sentinel mode** (go-redis `NewFailoverClient`, the library's
    Sentinel client). The comma-separated `host[:port]` list (port defaults to 26379) is asked for
    the master of group `REDIS_SYS_SENTINEL_NAME`, and the client follows that master across a
    failover. The group name is required (startup fails without it, as Node's env schema does). The
    master password comes from `REDIS_SYS_URL`, whose host is not used; `REDIS_SYS_SENTINEL_PASSWORD`,
    when set, authenticates to the Sentinels. As on Node's Sentinel branch: no TLS, no username,
    database 0. A set-but-blank or malformed list fails startup rather than falling back.
  - otherwise → one connection to `REDIS_SYS_URL` (a `rediss://` URL enables TLS; the path is ignored
    and database 0 is used, as Node connects to `protocol//host` only).
  - Known difference: Node passes the URL password as `new URL()` returns it (still
    percent-encoded); Go decodes it. Identical for passwords with no reserved characters.
- **The page query cache** is the one place keys cannot be shared: Node keys on a hash of Prisma's SQL
  fragments, which different SQL text never reproduces. Go keeps its own key space
  (`feed-go:getAllImages:v1:<sha256>`), but adds its keys to the **same** `tag:images-model…` sets,
  so the existing invalidation on image upload / update clears both services' entries at once.
- **The image feed service** (`FEED_SERVICE_URL`, the same variable and value the Node pools carry):
  `GET <base>/v1/feed?<query>` with a 5s timeout. The request-source headers follow the mode: a
  shadow compute sends `x-request-source: shadow` and `x-replay-id: feed-go-shadow` (the feed service
  labels its metrics by the replay id, so shadow load stays out of its live series); a served request
  is the site's own traffic and sends what Node's served reads send, `x-request-source: primary` and
  no replay id (`feedsvc.WithShadow` marks the shadow context). At most
  `FEED_GO_COMPLETION_CONCURRENCY` (default 4) completion fetches run at once per request: Node runs
  them all at once, and 4 is sized for shadow load; a serving deployment may want a higher value,
  since the completions sit on the request's critical path under the request budget (§6.1). The query built
  exactly as `mapSearchInputToFeedQuery(input, 'primary', 'website')` builds it (`internal/feedsvc`,
  tests pin the literal query strings). A mapper refusal Node answers with an empty page is answered
  with an empty page here too; one Node answers with a 400 falls back. The feed's ids are hydrated
  with this service's own SQL (`ids` filter, no model join, `AllTime`, statement timeout as an error)
  and put back in the feed's order. Not ported: `hydrateWithReadRescue` (an empty hydrate
  is retried on another replica this service does not reach — it falls back instead), and the
  `feed-service-degrade` breaker and last-good page (every failed call falls back).
- **ClickHouse:** read only for a missing metric hash, and only when a reader is configured from
  feed-go's own variables (`FEED_GO_CLICKHOUSE_HOST` + `FEED_GO_CLICKHOUSE_USERNAME`, §3.1; the app's
  `CLICKHOUSE_*` are never read). Metric counts come from the watcher-fed Redis
  hashes; a missing hash is computed with Node's own populate query, or without a reader falls back
  (`metrics-miss`, counted in `feed_go_fallback_total` like every reason).

### 3.1 Cache misses this service computes

The per-entity caches below are filled on read by their `createCachedObject` lookup. In serving mode Go
runs before Node, so these misses are Go's to answer (in shadow mode Node has just filled them).
`internal/hydrate/misses.go` runs the Node lookup's own query, once per page and cache for every
missed id, and builds the entry exactly as the Node lookup builds it; the entry is then packed with
msgpackr's encoding (`internal/jspack`, whose goldens msgpackr wrote) and read back through the same
decoder as a cache hit, so a computed miss hydrates exactly as the hit Node's write would later
produce. `FEED_GO_COMPUTE_MISSES=false` restores the fallbacks.

| Reason it replaces | Cache (key) | Node source | Query here |
|---|---|---|---|
| `user-cosmetics-miss` | `userCosmeticCache` (`packed:caches:user-cosmetics:<userId>`) | `src/server/redis/caches.ts` lookupFn (dbRead), `getWithheldCosmeticIds` (`src/server/services/creator-shop-withheld.ts`, `isListingDisplayable` in `packages/civitai-shared/src/knights-shop.ts`) | the equipped, unplaced `UserCosmetic` rows on the replica; the withheld check's two queries (creator shop listings, then the `Withheld` flag of unlisted creator cosmetics) |
| `image-frame-miss` | `cosmeticEntityCaches.Image` (`packed:caches:cosmetics2:Image:<imageId>`) | the same file's lookupFn (dbWrite) and appendFn | `UserCosmetic` placed on the image, non-event cosmetic, and the withheld check over creator cosmetics: on the replica with write-back off, on the primary with it on; the appendFn join is the existing cosmetic join |
| `event-decoration-miss` | `eventDecorationEntityCaches.Image` (`packed:caches:cosmetics2:event:v2:Image:<imageId>`) | the same file's lookupFn (dbWrite) over `cosmeticCache.fetch` (dbRead) | `UserCosmetic` placed on the image, event cosmetic: replica or primary as for frames; the cosmetic records from `cosmetics2` (replica on a miss) |
| `tag-ids-miss` | `tagIdsForImagesCache` (`packed:caches:tag-ids-for-images:<imageId>`): image.getImagesAsPostsInfinite, image.getInfinite, and model.getAll's version showcases | the same file's lookupFn (the fetch's dbRead): `getImageTagRows` (`src/server/redis/image-tag-rows.ts`), `tagCache.fetch`, `getImageTagGateIds` (`src/server/redis/image-tag-gate-ids.ts`) | the enabled `TagsOnImageDetails` rows on the replica (with write-back on too: Node's fill reads `dbRead`); the tag records from `basic-tags` (the replica's `Tag` on a miss); a Rekognition label on a WD14-tagged image kept only if Moderation, nameless, a style/subject tag (`src/libs/tags.ts`) or a tag a browsing rule can hide by — the blocked browsing tags plus every addon's `excludedTagIds` (`feed.ImageTagGate`), read only when such a row exists |
| `model-frame-miss` | `cosmeticEntityCaches.Model` (`packed:caches:cosmetics2:Model:<modelId>`): model.getAll | the Image cache's lookupFn over `'Model'` | as `image-frame-miss`, `equippedToType = 'Model'`; the same `frame-cache-negative` rule (one flag for every entity) |
| `model-images-miss` | `imagesForModelVersionsCache` (`packed:caches:images-for-model-version-2:<versionId>`): model.getAll's version showcases | `src/server/services/image.service.ts` lookupFn: `getImagesForModelVersion({modelVersionIds, imagesPerVersion: 20, db})` over `getDbWithoutLagBatch('modelVersion', ids)` (`src/server/db/db-lag-helpers.ts`) | the showcase query as that call builds it (no user, no level, no include): the owner's (or the `-1` system user's) published posts on the version, images rated, reviewed (`imageReviewedSql`), not blocked, not a ToS violation, not awaiting review or `acceptableMinor`, and no R+ image on a `modelRestricted` model; 20 per version in (post, index, id) order, the computed `hasMeta`, `hasPositivePrompt`, `onSite` and `remixOfId` columns. With write-back on it reads the primary when any version carries the lag flag a recent write set (`lag-helper:modelVersion:<id>`, as Node's batch check; a failed flag read counts as unflagged, as Node's guard fails open), else the replica; with it off the replica. The appendFn's image tags are applied on read, as for a hit |
| `model-decoration-miss` | `eventDecorationEntityCaches.Model` (`packed:caches:cosmetics2:event:v2:Model:<modelId>`): model.getAll | the Image cache's lookupFn over `'Model'` | as `event-decoration-miss`, `equippedToType = 'Model'` (and the entry's `equippedToType: 'Model'`); read only while an event is visible, as Node's `decorationsForEvents` returns before its fetch otherwise |
| `model-data-miss` | `dataForModelsCache` (`packed:caches:data-for-model-2:<modelId>`): model.getAll | `src/server/redis/caches.ts` lookupFn: a plain fetch's miss reads `getDbWithoutLagBatch('model', ids)` (`fromWrite`, the primary, is `refresh()` only) | the lookupFn's two statements on the database that decides: the versions (`ModelVersion` with the linked-VAE `RecommendedResource` subquery and `GenerationCoverage`, ordered by model and `index`) and the SHA256 model hashes (`ModelHash`); per model with a version `{modelId, hashes, tags: [], versions}`, a model with none left out and nothing written for it (`cacheNotFound: false`). With write-back on it reads the primary when any model carries the lag flag a recent write set (`lag-helper:model:<id>`, as Node's batch check; a failed flag read counts as unflagged), else the replica; with it off the replica. The appendFn's tags (below) are applied on read, as for a hit |
| `model-tags-miss` | `modelTagCache` (`packed:caches:model-tags:<modelId>`): model.getAll, asked for the models the data cache answered (the data cache's appendFn) | the same file's lookupFn (a plain fetch's `dbRead`) | `TagsOnModels` of the models on the replica (with write-back on too), `{modelId, tagIds}` in row order, a `notFound` marker for a model with none (whose data entry then keeps its own `tags`); the tag records from `basic-tags` as for a hit |
| `image-tags-miss` | `imageTagsCache` (`packed:caches:image-tags:<imageId>`): image.getInfinite with `include: ['tags']` | `src/server/redis/caches.ts` lookupFn: `readImageTagsForImages` → `listImageTagsForImages` (`packages/civitai-db-queries/src/hot-reads.db.ts`, the fetch's `kyselyRead`) | the `ImageTag` view's `imageTagCompositeSelect` columns on the replica, `score DESC, tagId ASC`, the numeric `score` and bigint vote counts read as numbers (as `@civitai/db/kysely` parses them), `lastUpvote` a Date; `{imageId, tags}` per image with a row, a `notFound` marker otherwise. ttl an hour, `staleWhileRevalidate` off (an entry is never stale). Not in `FEED_GO_CACHE_WRITEBACK`'s names: computed entries are never written (only kept in process for `recentTTL`) |
| `v1-models-showcase-miss`, `prioritized-showcase-miss` | `getVersionShowcaseCache` (`packed:caches:version-showcase:<versionId>`): the curated-showcase guard of the model routes and image.getInfinite's carousel (§16.9) | `src/server/services/version-showcase.service.ts` lookupFn (`getDbWithoutLagBatch('modelVersion', ids)`), as `curatedSiteFor` reads it for `withCuratedShowcases` and `getCarouselShowcaseIds` | only the decision: whether any of the missed versions has a `ModelVersionShowcaseItem` row that is not removed, one `LIMIT 1` query on the replica (never the primary), and none while any missed version carries its `lag-helper:modelVersion:<id>` flag (it falls back as a miss) or the flag read fails (it falls back as `<reason>-failed`; §16.9). No entry is built, written or kept in process; a row or a failed read (`<reason>-failed`) falls back. Counted as `version-showcase` in `feed_go_cache_miss_total` |
| `image-resources-miss` | `imageResourcesCache` (`packed:caches:image-resources:<imageId>`): `GET /api/v1/images`, image.getInfinite with `includeBaseModel` (§14.2.7), and image.getImagesAsPostsInfinite on a version's gallery (its post cards' resource icons; no switch of its own, so a miss not computed here falls a version gallery back, which since its Node implementation is deleted (§20.1) is the hand-back-off 503: with the compute switch off every cold version gallery is a 503, and a computed miss still falls back while `image-resource-use-write` is not known off, during a bust's debounce window, or under a lag flag) | `src/server/redis/caches.ts` lookupFn: on a plain fetch's miss `getDbWithoutLagBatch('imageResource', ids)` (the replica unless an id carries its lag flag), or the primary for every miss while the Flipt flag `image-resource-use-write` is on | the lookupFn's own query (`imageResourcesQuery`, `src/server/redis/image-resources.sql.ts`: `ImageResourceNew` joined to `ModelVersion` and `Model`, `ORDER BY ir."imageId", ir."modelVersionId"` on both sides, since the row order is the cached order) on the replica, ONLY with its own switch `FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS` on (default OFF: a kill for this one computation, apart from `FEED_GO_COMPUTE_MISSES`) and while `image-resource-use-write` is known off (`hydrate.ImageResourceUseWriteFlag`, read from Flipt in the background every 5 s; unread, a last good read older than 1 minute, a flag Flipt does not know (a 404, read as on here), or on, the miss falls back as before); none while any missed image carries `lag-helper:imageResource:<id>` or that read fails (nothing in the Node app sets that flag today), nor for a miss Node would not write back (a bust's debounce marker, a failed cache read). An image with no row is absent, as its `notFound` marker is. Nothing is written back or kept in process (the entry stays a miss until Node fills it); a failed query is `image-resources-miss-failed`. Counted as `image-resources` in `feed_go_cache_miss_total` |
| `user-follows-miss` | `userFollowsCache` (`packed:caches:user-follows:<userId>`): image.getInfinite with `followed: true`, signed in | `src/server/redis/caches.ts` lookupFn (a plain fetch's `dbRead`) | `UserEngagement` rows of type `Follow` on the replica, no `ORDER BY` (Prisma sends none), `{userId, follows}` with the target ids in row order, a `notFound` marker (no follows) for a user with none. ttl a day, `staleWhileRevalidate` off. Not in `FEED_GO_CACHE_WRITEBACK`'s names: computed entries are never written, and not kept in process either (the viewer's own follow set, read back after they change it) |

The tag-ids values are `{imageId, tags}` with the tag ids in row order (Node's lookup has no `ORDER
BY` either; both read the same rows), `tags: []` for an image whose every tag was dropped, and the
`{imageId, notFound: true}` marker for an image with no enabled row. Where Node's gate read fails it
keeps every Rekognition label (`getImageTagGateIds` answers null); where this service cannot read the
gate (its blocked-tag list is absent or one Node would rebuild from the database) a row that needs it
fails the computation (`tag-ids-miss-failed`) instead of guessing.

**Stale tag ids.** `tagIdsForImagesCache` is stale-while-revalidate: an entry whose `cachedAt` is
older than its 8 h ttl is stale, and a bust (`bust`, which on an SWR cache is `invalidate`: the tag
edits in `src/server/services/tagsOnImageNew.service.ts` call it) backdates `cachedAt` so the entry is
stale within seconds. Node's next fetch takes the revalidation lock (`cache-lock:<key>:<id>`, `SET NX`, 10 s),
looks the id up again and writes the new value over the stale one; a fetch that finds the lock held
serves the stale entry. This service reads tag ids with the same ttl and does the same: with
write-back on it takes the same lock, recomputes an id whose lock it took and writes the value with a
plain `SET` (the stale entry is replaced, where every other write here is `SET NX`; a notFound marker
keeps `NX`, as Node's does, so it never replaces the stale value), and serves the stale entry of an
id whose lock is held; with write-back off it recomputes every stale id (nothing is written, so
there is no write to guard). Without the computation a stale entry is served, as before. The version
showcases are stale-while-revalidate too (a day's ttl, EX two days, markers a minute: `CacheTTL.xs`)
and are revalidated the same way, under the same lock key scheme.

**Metric hashes** (`metrics-miss`, `metrics:Image:<id>`, read by `getImageMetricsObject` on every
image endpoint). Node's `MetricService.fetch` (`event-engine-common/services/metrics.ts`, the pinned
submodule) fills a missing hash from ClickHouse; `internal/hydrate/imagemetrics.go` ports its miss
half. Only with a ClickHouse reader (`internal/chread`: the HTTP interface, stdlib only, every query a
GET so ClickHouse runs it read-only), configured from feed-go's OWN variables only:
`FEED_GO_CLICKHOUSE_HOST`, `FEED_GO_CLICKHOUSE_USERNAME`, `FEED_GO_CLICKHOUSE_PASSWORD`, for a dedicated
SELECT-only login. The app's `CLICKHOUSE_HOST` / `CLICKHOUSE_USERNAME` / `CLICKHOUSE_PASSWORD` are
deliberately ignored: the shared app config carries them (the app's read-write login) into feed-go's
environment, and they must never switch the reader on. Without a reader the miss falls back
(`metrics-miss`) as before.

- The query is Node's, byte for byte (`fetchFromClickhouse` over `buildPerDaySource`: `sum(total)` of
  `entityMetricDailyAgg_v2` per image and metric type, `HAVING value > 0`), in batches of 1000, as
  JSONEachRow with `output_format_json_quote_64bit_integers=0`, plus this client's own
  `cancel_http_readonly_queries_on_client_close=1` (a read the request gave up on is cancelled on
  the server instead of running on; Node never gives this read up early, its late answer fills the
  cache), with Node's per-query settings: the
  point-lookup ones (`max_threads=1`, `max_execution_time=6`, `timeout_overflow_mode=throw`) for at
  most 100 ids none of which is marked `metrics:timeout:Image:<id>`, `max_threads=1` alone when one
  is, none past 100.
- Every requested image is answered, as fetch's zero fill answers it: its summed counts, every other
  count 0, `statsUnknown: false`. A count this service cannot hold exactly (fractional, past 2^53)
  fails the lookup instead.
- The populate lock `metrics:lock:Image:<id>`: an id another process is populating is waited on,
  never queried again, for at most `FEED_GO_METRICS_LOCK_WAIT_MS` (default 500; unset, zero, negative
  or junk is the default), the hash re-read every 100 ms with the last read at the bound. One that has
  not landed by then falls back (`metrics-miss-failed`; the `metrics lock wait` span's outcome
  `exhausted`). Node's fetch waits longer (every 200 ms, up to 15 times) and answers it zeros only
  after 15 × 200 ms of sleeps, all of its caller's 3 s budget, so the caller always times out first
  and Node answers it `statsUnknown`: feed-go gives up sooner rather than hold the page for up to its
  whole lookup bound on another process's populate. **Full wait (`FEED_GO_AS_POSTS_METRICS_FULL_WAIT`,
  default off; `image.getImagesAsPostsInfinite`'s public route only, never the shadow or the probe).**
  With it on, an exhausted wait is not handed back: the pending ids are re-read every 100 ms on to
  Node's own budget, `CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS` (3000, `src/env/server-schema.ts`),
  measured from the start of this page's lookup, each delay cut to the time left to it on the clock
  (so the reads' own latency never pushes the last read past it), with the last read at it (a budget
  already spent gets one read at once). An id this lookup queried itself and got no rows for is known
  (zero counts), as on a completed lookup and as Node's populate marks it `notFound`. At its budget Node's `getImageMetricsObjectDirect` ends the read
  (`withTimeoutFallback`) and answers `getCachedImageMetricsObject(ids)`
  (`src/server/services/image.service.ts`): an id whose hash exists is known, one with none is absent,
  which `toImageV2Stats` renders `statsUnknown: true`. So the page answers the ids this lookup
  computed or found landed with their counts, and an id still absent at the budget with no entry
  (`statsUnknown: true`, every count 0); a hash that lands earlier ends the wait with its counts, as
  Node's fetch resolves then. A failed re-read or the request ending first still falls back
  (`metrics-miss-failed`). Cost: such a wait holds its request's bulkhead slot (`FEED_GO_MAX_IN_FLIGHT`)
  for up to 3 s of the request budget (`FEED_GO_REQUEST_BUDGET_MS`, default 6000; past it the request
  falls back `deadline`, as before), and no database or ClickHouse slot: it only re-reads Redis. A pod
  holds at most `FEED_GO_METRICS_FULL_WAIT_MAX` of them at once (default 4; unset, zero, negative or
  junk is the default); one past it falls back `metrics-full-wait-busy`. The browser's tRPC fetch sets
  no timeout of its own (`src/utils/trpc.ts`), so the 3 s fits; the shadow-compare candidate leg aborts
  at 10 s (`SHADOW_CANDIDATE_TIMEOUT_MS`, `src/utils/faro/shadowCompare.ts`). Counted by
  `feed_go_metrics_full_wait_total{feed_endpoint, outcome}`: `filled`, `unknown`, `busy`, `failed`
  (seeded on `as-posts`, the only route that runs it); the
  miss counter counts an id answered with counts `computed` and one answered `statsUnknown` `error`.
  The 100 ms cadence (half Node's) puts five reads
  inside the default bound where 200 ms would put two, and one wait still reads fewer times than
  Node's 15. The bound covers only that wait, which starts after this lookup's own populate of the
  ids it was free to query; that read keeps the lookup bound below. With write-back on the lock is taken (`SET NX`, 10 s), re-armed every
  5 s while the populate runs and released after (left to expire after a server timeout, whose
  capped lookup also marks its ids `metrics:timeout`, 12 h); with it off it is only read (`EXISTS`).
- Write-back on: each hash is written with `hReplaceStampedEx`, the Lua script Node evaluates (same
  text): the hash replaced whole, `_populatedAt` now (or aged to refresh soon when the event engine
  marked a recent event), 12 h, or `{notFound: '1'}` for 5 min. That populate runs detached from the
  request, as Node's un-aborted read: when the request's bound ends first the request falls back and
  the populate still fills the cache.
- Bounds: one page's lookup is bounded by `FEED_GO_CLICKHOUSE_TIMEOUT_MS` (default 2000, at most half
  the request budget, and never more than 2500 whatever either is set to); inside it, the wait on
  another process's populate lock by `FEED_GO_METRICS_LOCK_WAIT_MS` (above), and the lookup bound
  still ends that wait first when it is shorter. Node's whole read is
  bounded by `CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS` (3000) and answers `statsUnknown` past it; this
  lookup starts after feed-go's own cache read, so 2500 leaves room for what Node's budget spends
  before its populate, and a lookup Node would not have finished is never answered here. A pod sends at most
  `FEED_GO_CLICKHOUSE_MAX_IN_FLIGHT` reads at once (default 4); a read past it is refused at once.
  A failed, refused or late read falls back `metrics-miss-failed` (Node then answers those images
  from the cache, i.e. `statsUnknown: true`; Go leaves that answer to Node).
- A dedicated ClickHouse for entity metrics (the Node twin: `getImageMetricService` in
  `src/server/services/image.service.ts`). Configured from the Node app's own variables, so one secret
  feeds both runtimes: `CLICKHOUSE_METRICS_HOST` (full URL, protocol and port included),
  `CLICKHOUSE_METRICS_USERNAME`, `CLICKHOUSE_METRICS_PASSWORD` (never filled from another login), and
  only alongside the reader above (it never turns the computation on). Each request to it is bounded
  by `CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS` (default 10000); it shares the read cap's value but has
  its own slots. A populate reads it instead of the reader above only while the Flipt flag
  `image-metrics-dedicated-clickhouse` is on: the Node app's key, so one switch moves both runtimes.
  Besides the per-viewer `personal-hot-lead` read on model.getAll (§15.2.3),
  feed-go evaluates no other Flipt flag (§8): this one is read by `internal/flipt` (stdlib, the
  server's `POST /evaluate/v1/boolean` with `FLIPT_URL`, `FLIPT_FETCHER_SECRET`, `FLIPT_ENVIRONMENT`,
  entity `global`, no context: the arguments Node's global gate passes; the flag's plain on/off only, the server's evaluator is not the engine Node runs) every 5 s in the background, so a
  flip takes effect within 5 s with no restart and no request waits on Flipt. Never read yet, an
  unknown key (404) or no `FLIPT_URL` read off; any other failed read keeps the last good value (as
  Node's client keeps its last snapshot) until no read has succeeded for 10 minutes, then reads off
  (logged once per outage). The choice is made once per populate (all its
  batches go to one server). The query text and settings are unchanged, and inside the dedicated
  user's constraints (`max_threads` 1, `max_execution_time` 6, nothing else capped). A failed read
  there falls back `metrics-miss-failed` exactly as above and is never retried on the shared reader:
  a retry would put the load back on the shared server exactly when the dedicated one is down; the
  kill switch is the flag.
- The kept answer (`lookupShared`, write-back off) holds a computed count for 10 s; a reaction in that
  window is not in it (Node's own hash takes the watcher's increments; a §9 divergence).
- Not ported (cache HITS, unchanged here): the TTL slide on 10% of hits and the background refresh
  of a hash older than an hour.

`testdata/golden/metrics/populate.json` records what the real `MetricService.fetch` did on each miss
case (`gen-metrics.mjs` runs it through tsx over recording fakes: the SQL, settings, answer, and the
cache before and after); `TestMetricsMissGolden` holds Go to it with write-back on and off. Its
`locked-never-filled` case records fetch's zeros, which Node's caller never sees (its 3 s budget
ends first): Go is held to the fallback there.

On the REST images endpoint `image-resources-miss` is computed only while the Node lookup reads the
replica too (the table above); otherwise it falls back. On
model.getAll the user-cosmetics and creator-membership misses still fall back, and the
official-models entry is read and refilled as §15.2.2 describes.

**Write-back** (`FEED_GO_CACHE_WRITEBACK`, default none). A per-cache allowlist: a comma-separated
list of the caches to write back, each named by its `cache` label of `feed_go_cache_miss_total`:

| Name | Cache (Node) | Lookup reads |
|---|---|---|
| `user-cosmetics` | `userCosmeticCache` | replica |
| `image-frames` | `cosmeticEntityCaches.Image` | primary |
| `event-decorations` | `eventDecorationEntityCaches.Image` | primary |
| `tag-ids` | `tagIdsForImagesCache` (incl. its stale revalidation and locks) | replica |
| `model-frames` | `cosmeticEntityCaches.Model` | primary |
| `model-decorations` | `eventDecorationEntityCaches.Model` | primary |
| `version-images` | `imagesForModelVersionsCache` (incl. its stale revalidation and locks) | primary for a lag-flagged id |
| `model-data` | `dataForModelsCache` | primary for a lag-flagged id |
| `model-tags` | `modelTagCache` | replica |
| `official-models` | getOfficialModelIds' entry (and its lock) | replica |
| `metrics` | the image metric hashes (MetricService's populate: locks, hashes) | ClickHouse |

e.g. `FEED_GO_CACHE_WRITEBACK=metrics,tag-ids`. Empty (the default) writes nothing. Throughout this
document "write-back on" (or "off") for a cache means that cache is (or is not) listed. A name not in
the table fails startup (a typo never silently leaves a cache unwritten); `image-meta` is computed but
never written, so it is not a name. The old bool form (`true`, `false`, `1`, `0`, …) is not
accepted: it fails startup like any unknown name. A cache not listed is never
written (no entry, lock or hash; the tests assert the cache is untouched), and a lagging replica read
affects only the one answer it feeds. For a listed cache, each computed entry is written where and as
Node's fetch writes it: the same key
(`CACHE_KEY_NAMESPACE`-prefixed outside production), msgpackr's bytes of `{...result, cachedAt}` or of
the `{[idKey]: id, notFound: true, cachedAt}` marker, the same expiry (user cosmetics a day, markers a
day; model data a day, no marker; model tags and their markers a day; frames and event decorations,
image and model, a day, markers an hour, frame markers only with
`frame-cache-negative` on; tag ids and their markers 9 h, the 8 h ttl plus its 1 h stale tail), and
only for a miss Node writes (no key or an undecodable value; never
inside a bust's debounce window or after a failed read). Listing a cache whose lookup reads the
primary (`image-frames`, `event-decorations`, `model-frames`, `model-decorations`, `version-images`,
`model-data`) needs `DATABASE_URL` (the primary, Node's `dbWrite`; startup fails without it, and the
primary pool, 4 connections, is opened only then): a listed frame or event-decoration lookup (image
and model), and the frames' withheld check, then reads the primary, as Node's do (`src/server/redis/caches.ts`, the
two `dbWrite.$queryRaw` lookups). That primary read is the guard against re-caching stale state: read
from a lagging replica, a frame just unequipped or withheld would be written back and served for a
day. With the primary read, a fill races an equip or unequip exactly as Node's own fill does.

`SET NX` (where Node's write is a plain `SET`; the one plain `SET` here is a revalidated stale
tag-ids value, above) is a second, narrower guard: it never overwrites a key
that holds a value or a bust's debounce marker at write time. It does not stop a value read before a
change from landing after the change's debounce marker expired; only the primary read bounds that, to
the same window Node has. The user-cosmetics, tag-ids and model-tags lookups read the replica, as
Node's do; the version-showcase and model-data lookups read the primary only for an id a recent
write flagged, as Node's lag-aware reads do. The
shared caches Go already filled from the replica before this change (basic users, `cosmetics2`,
`basic-tags`, profile pictures, thumbnails) are still never written.

**Write outcomes.** Every write of a listed cache is counted per key in
`feed_go_cache_writes_total{cache,result}`: `written` (the key holds the value now), `nx_lost` (a
`SET NX` found the key filled by another writer since the read; nothing written) or `error` (the
command failed; for the metric hashes it also fails the populate, as Node's does). The series exist,
at 0, for each listed cache and result from startup, and only for those. With
`FEED_GO_CACHE_WRITE_LOG_PER_MIN` (default 0: none) each write also logs a `cache write` line (`cache`,
`key`, `id` when the key has one, `result`; never the value), at most that many per (cache, result)
per minute (a token bucket like §10.3's; a line carries `suppressed`), so the keys a bad write filled
can be found and purged.

**Repeated misses** (`lookupShared`). Concurrent requests that miss the same ids of one cache share
one lookup (singleflight per cache and id set). For a cache not written back, each lookup's answer (a record,
or "no row") is also kept in process for 10 s (at most 50 000 ids; expired ones are swept at most
once a second, and while it is full of live ones a new id is not kept), so the same miss within seconds
sends no query: without a write, Node's next fill is the only thing that would otherwise end the
repeats. For a written-back cache nothing is kept (the written entry answers repeats). Every computed cache
is kept but the image meta (§13), the user follows (§14.2: the viewer's own follow set, read back
after they change it) and the creator memberships (§15.2.6: Node keeps no per-pod copy): the tag ids, model frames, model decorations, model data, model
tags and the official models too, as none depends on the viewer
and Node already serves tag ids from a per-process copy for longer than 10 s. The kept answer is a
§9 divergence.

**Rollout order** (operator decision, 2026-11-15): `FEED_GO_COMPUTE_MISSES` on first, then
`FEED_GO_CACHE_WRITEBACK` (with `DATABASE_URL` once a primary-reading cache is listed) **before any
serving ramp past 10%**, one cache at a time, each read against its `feed_go_cache_writes_total`. Below that,
Node still serves most requests and refills these caches; past it a Go-served request's misses recur
on every Go-served request for those ids (the reason §7.1's probe miss rate understates the steady
state with write-back off). Read the ramp decision against §7.1's go/no-go queries.

The golden fixtures `as-posts/cold-*` (`testdata/golden/`) carry, per reason, Node's answer and Node's
writes for a cold key, and every served fixture is run with write-back off (nothing written) and on
(exactly Node's writes). Their Node side is a hand transcription of the lookups (`gen.mjs`; only the
encoding is msgpackr itself), so they show feed-go agrees with that transcription. They do not prove
agreement with the running Node app: the shadow diffs in production are what prove parity.

## 4. Viewer identity — never another user's private data

The procedure is public, but its answer depends on the viewer: their own scheduled / blocked / POI /
minor images, private-post images, their reactions. The invariant is that a response is computed for
the authenticated viewer or for nobody.

- The session token is read from the session cookies in the order the main app reads them
  (`readSessionToken` in `packages/civitai-auth/src/cookies.ts`, called by `getHubSession`). A
  request may carry two slots, the shared `__Secure-civ-token` and the host-only `__Host-civ-token`
  (http dev has only the bare `civ-token`). The mode for the request's `Host` is its site's
  `AUTH_SESSION_COOKIE_MODE_BY_SITE` entry (`<registrable domain>:host|shared`), else
  `AUTH_SESSION_COOKIE_MODE` (only the exact value `host` is host mode; anything else is shared). The
  order is the mode's own slot, then the other one; the shared slot is skipped altogether when the
  legacy read is off, which is a site listed `host`, or, for an unlisted site, `AUTH_LEGACY_READ` set
  to `false`, `0`, `off` or `no` (any case). A site listed `shared` always reads it.

  | Mode | Legacy read | Order read |
  |---|---|---|
  | shared | on (default) | `__Secure-civ-token`, `__Host-civ-token` |
  | host | on (default) | `__Host-civ-token`, `__Secure-civ-token` |
  | host or shared | off | `__Host-civ-token` |

  The first slot in that order the request carries with a non-empty value is the token, whatever it
  holds: presence alone decides, validity is never consulted. When that token does not verify, is
  revoked or is the moderation account, the request is **signed out**; the other slot is not tried,
  because `getHubSession` does not try it. Two valid cookies for different users therefore resolve
  to the user in the first slot read, as in Node. The `Cookie` header is read as Next's `req.cookies`
  (the `cookie` package's `parse()`) reads it: several header lines are joined with `; `, the first
  occurrence of a name wins even when its value is empty (so an empty first copy leaves that slot
  absent), a value starting with `"` loses its first and last character, and a value that does not
  URL-decode is kept raw. Each resolved session's slot is counted
  (`feed_go_session_cookie_slot_total{slot}`).
- Each public tRPC request is also counted on arrival by how it entered and whether it names a session
  cookie (`feed_go_trpc_entry_total{feed_endpoint,entry,session}`): `entry` is `trpc-go` when the
  request was rewritten from `/api/trpc-go/<procedure>` (the router's path rewrite sets
  `X-Replaced-Path`) and `node-path` when it came on `/api/trpc/<procedure>` itself; `session` is
  `cookie` for any session cookie name (the REST routes' list), else `none`. This separates the
  signed-out and signed-in Node-path routes' traffic from the transport routes'. It counts only what a
  weighted route sends here (its feed-go share), never the share that goes to the Node app. Metric only: a client
  that sends `X-Replaced-Path` itself moves a count, nothing else.
- The viewer id comes **only** from the `sub` of a session token whose ES256 signature verifies
  against the auth hub's JWKS, with the same checks as `packages/civitai-auth/src/verify.ts`:
  algorithm pinned (never taken from the token), issuer, expiry, no `aud`, not a `swap` token,
  impersonation end time, the 90-day lineage limit. Any failure is **signed out**, never an error
  and never a guess. No header or body field can name a user.
- Revocation is the same registry read as the main app (`session:token-state`, `session:family-state`,
  `session:all`, `session:user-cut:*`), one pipelined round trip bounded by `REDIS_SYS_READ_TIMEOUT_MS`
  (default 1000 ms). When that read fails (an error or the deadline) the verdict is the app's
  `createRevocationCheck` one (`packages/civitai-auth/src/revocation-check.ts`): it comes from a
  per-process record of the revocation markers this service has already read
  (`internal/auth/markers.go`, a port of `revocation-marker-cache.ts`). A marker seen here still denies
  (`deny_cached`, signed out); a session with no known marker is allowed (`allow_unknown`), because the
  record is not a replica and signing everyone out during a store outage is not the policy. The record
  keeps a token/family state only when it is `invalid` and a cut-off whenever it has a value, deletes an
  entry when a later read finds it gone, records nothing from a failed command (but does record the
  commands that answered in a round trip where another failed), and is bounded at 20 000 entries, least
  recently used evicted first, with no time-based expiry (`REVOCATION_MARKER_CACHE_MAX_ENTRIES`; a held
  marker only revokes tokens signed before it, so keeping it longer cannot deny a session the store would
  allow). `SESSION_REVOCATION_CACHE=off|0|false` turns the record off (plain fail-open), as in the app.
  Each failed read is counted by verdict (`feed_go_revocation_degraded_total{verdict}`, the app's
  `session_revocation_degraded_total`); the warning is logged at most once per 10 s, with the number
  suppressed since the previous line.
  *How this differs from Node:* the app can also put the read behind its own read breaker
  (`REDIS_SYS_READ_BREAKER_ENABLED`, default off), which refuses the read without waiting once tripped.
  That is not ported: an open breaker gives the same verdict as a failed read (from the record), so it
  changes how long a failed read takes, not what it answers. Each process holds its own record, here as in
  the app, so feed-go and a Node pod can differ on a revocation only one of them has read.
- The JWKS is refetched every `FEED_GO_JWKS_REFRESH_MS` (default 10 min, ±10% jitter), as well as on
  an unknown `kid`, so a signing key the hub removed stops verifying without a restart. A failed
  refresh — an error status, an undecodable body, or a set with no usable ES256 key — keeps the last
  good set and retries with backoff (5 s doubling, up to the interval);
  `feed_go_jwks_refresh_total{result}` counts both outcomes. Keep-last-good is bounded: once no fetch
  has returned a usable set for `FEED_GO_JWKS_MAX_STALENESS_MS` (default 3 × the interval, 30 min),
  the set is dropped and every session verifies as **signed out** (fail closed) until a fetch
  succeeds; `feed_go_jwks_stale_total` counts each drop and one error line is logged.
  *How this differs from Node:* jose's remote JWKS reloads once its cache is 10 min old and fails
  closed as soon as that reload fails, and it accepts an empty set (then rejects every token). This
  service instead keeps the last good set, an empty answer included, for up to the staleness bound.
  The reason is blast radius: a brief hub outage or a bad deploy that publishes an empty set would
  sign out every viewer here for its whole length, while the window is short enough that a key the
  hub really retired stops verifying within ~30 min. An empty set never extends the window.
- The rich session user (moderator flag, ban) is read from the shared session cache; the cached entry
  must carry the same id as the token, or the request falls back. A cleared entry falls back. A cache
  miss falls back (Node would fetch the user from the auth hub), unless `FEED_GO_SESSION_HUB_FETCH` is
  on (default off): then a session cookie's miss is fetched from the hub as `fetchIdentity` does
  (`packages/civitai-auth/src/session-client.ts:356-369`: `GET <base>/api/auth/identity`, the session
  token as a Bearer, 1500 ms, base `AUTH_HUB_INTERNAL_URL` else the token's issuer once its origin
  matches `AUTH_JWT_ISSUER` / `AUTH_JWKS_URI`; concurrent misses for one user share one fetch), and the
  answer is read as a cached entry (same id check). A failed fetch still falls back:
  `session-hub-invalid` where Node resolves the session as invalid (a 401 or 404, a `null` body, an
  untrusted issuer; Node signs the request out), `session-hub-unavailable` where it is unavailable (a
  timeout, a transport error, another non-2xx status, a body that is not a JSON object). Nothing is
  written back: the hub fills the cache itself. The code is `internal/authhub`, kept byte-identical
  with beacon-go's copy (its `parity_test.go`). An API key's miss is not fetched with this call
  (Node's by-id read with the service secret is a different one): see §4.2 row 14.
- The shared moderation account (`CIVITAI_MODERATION_USER_ID`, or the reserved username in any casing)
  is never a session, as in `refuseModerationAccountSession`: refused by the token's `sub` before any
  lookup, and again by the resolved user's id or username. Signed out.
- A banned user is served as signed out, but the response stays private (not edge-cacheable), as in
  `createContext`. Feature flags are the exception: Node evaluates them with the banned session's
  user, so the `creator-promotions` mirror treats that session as its own case (§8).
- Only a response computed with **no** session user gets the public cache headers. Every per-viewer
  clause binds the verified id; signed out binds `NULL`, which makes each carve-out false.
- API keys are resolved as the app resolves them when `FEED_GO_BEARER_AUTH` is on (default off), and
  only where the app's answer is decided by data this service reads at the same freshness: §4.2.
  Everything else, OAuth tokens included, falls back. Off, every API credential falls back
  (`bearer-token`).
- On the public route, a request whose `Origin` (else `Referer`) host is not on the app's allow-list
  (`SERVER_DOMAIN_*` hosts and aliases, `TRPC_ORIGINS`, `NEXTAUTH_URL`; `isAcceptableOrigin`) is handed
  to the Node app before anything is computed, so it answers as it does today (401 in production for a
  cookie caller). The exception is the app's own: a request whose API key resolves to a session is
  accepted from any origin (`isBearerAuth`, `src/server/createContext.ts:45-46`). Such a request is
  resolved first, inside the serve slot, and computed only when the key resolved to a viewer (§4.2);
  a key that resolves to no session is held to the origin like a cookie caller (`origin`). The
  shadow endpoint does not apply it: Node only samples requests it already accepted.
- The shadow endpoint receives the original `Cookie` header and verifies it the same way — it never
  trusts an identity asserted by the caller.

### 4.1 The minor content visibility rule

The Node image reads apply one rule (`minorMatureImageVisibleSql` and `isMinorMatureImage` in
`src/server/common/image-visibility.ts`, the rating test `minorContentRestrictedSql` /
`isMinorContentRestricted`): an image whose `minor` flag is set (`COALESCE(minor, false)`) and whose
`nsfwLevel` is NULL, 0 or at least R is shown only to its owner (`i."userId"` = the viewer) and to
moderators, whatever the viewer's browsing settings (`disableMinor` is a separate, older clause and
does not replace it). With no viewer it is shown to nobody. This service applies it on every read that
serves a Node read applying it, through one set of helpers in `internal/hydrate/minormature.go`:

| Go read | Node read | How |
|---|---|---|
| `feed.ImagesQuery.Build`: every image page of the gallery, `image.getInfinite` and `GET /api/v1/images` (Postgres pages, post completions, pinned and sponsored posts, the hydrate of the feed service's ids, the legacy `ids` batch) | `getAllImagesUncaptured` (`minorMatureImageVisibleSql({ userId: ownerId, isModerator })`) | `MinorMatureImageVisibleSQL` in the WHERE clause, after the `disableMinor` clause as in Node: the viewer's own images exempt, signed out exempting no one, `TRUE` for a moderator |
| the showcase cache's miss lookup (`sqlVersionImages`) | `imagesForModelVersionsCache`'s lookupFn (`getImagesForModelVersion` with no user) | `MinorMatureImageHiddenSQL`: the rule with no viewer |
| `hydrate.Sources.VersionImages` (`model.getAll`'s showcase images and covers) and `GET /api/v1/models`' showcase read | `imagesForModelVersionsCache`'s appendFn (`!isMinorMatureImage(i)`), on every read | `WithoutMinorMatureImages`, before the image tags are read and before any hold or per-viewer filter: for every viewer, owners and moderators included, since the cache is shared between viewers (an entry cached before the lookup left an image out still holds it) |

The feed service's index is not what applies it: Node's query mapper sends the feed only
`excludeMinor` (for `disableMinor`), so the feed can name such an image, and Node drops it in the
hydrate, which reads through `getAllImagesUncaptured`. The hydrate here is `Build` with the feed's ids,
so it drops it the same way. `model.getAll`'s cover is picked from the filtered showcase images, and a
cover located on another version is read from the same filtered cache, so a restricted cover is no
cover. Node keeps the `minor` member on these wires (it removes it only on article, bounty and webhook
payloads, which this service does not serve), and so does this service.

Reads that do not apply it, each for its own reason: the post image count (`getPostImageCounts`, an
upper bound before any visibility filter), the cover locate step (it reads a cover's post and version,
not the image), the image meta and video thumbnail lookups (of images a filtered read already chose)
and profile pictures (Node's profile-picture reads do not apply it). `TestMinorMatureCallSites`
(`internal/hydrate`) holds the ledger of every source file that reads Image rows or the showcase cache
or calls the rule, so a new read fails it until it applies the rule or says why it need not. On these
paths a signed-out viewer is already held to PG (the tRPC domain cap) or has every minor image removed
(`GET /api/v1/images` always sets `disableMinor`), so signed out the rule changes no answer today; it is
applied all the same.


### 4.2 API keys (`Authorization`), `FEED_GO_BEARER_AUTH`

On the three tRPC procedures (`image.getImagesAsPostsInfinite`, `image.getInfinite`, `model.getAll`)
an API key is resolved as `resolveSession` (`src/server/auth/get-server-auth-session.ts`) resolves it,
in this order (`internal/auth/bearer.go`). "Signed out" is the app's null session: served as for an
anonymous visitor (public cache headers, the origin check applies). "Fallback" is the request handed to
the Node app unchanged, with the reason on `feed_go_fallback_total`.

| # | The app's rule (file:line) | Here |
|---|---|---|
| 1 | The token is `authorization.split(' ')[1]`, whatever the scheme; a header with no second part (or an empty one) gives no token and the `?token=` key is then not read (`request-bearer-token.ts:9`) | the same split; no token → the cookies are read as §4 |
| 2 | Without the header, the first `?token=` value is the token unless it is the webhook token (`request-bearer-token.ts:10-14`) | fallback `bearer-query-token` (the webhook token is not known here) |
| 3 | A token, valid or not, decides the session: the cookies are never read (`get-server-auth-session.ts:67-85`) | the same: a key that signs out, or falls back, never yields to a cookie |
| 4 | A key containing `:` (a provider download token) is no session, without a lookup (`bearer-token.ts:77`) | signed out |
| 5 | The orchestrator service token is no session, without a lookup (`bearer-token.ts:80`, `orchestrator-service-token.ts:13-18`) | signed out, compared as digests against `ORCHESTRATOR_SERVICE_TOKEN` |
| 6 | The row is found by `generateSecretHash(key.trim())`, SHA-512 hex of key + `NEXTAUTH_SECRET` (`bearer-token.ts:81`, `packages/civitai-auth/src/secret-hash.ts:24`) | the same hash (`NEXTAUTH_SECRET`; unset → `bearer-unconfigured`); a key with a byte outside printable ASCII → `bearer-malformed` (Node reads the header as latin-1 and trims Unicode space) |
| 7 | The row comes from the principal cache when it holds a live entry, else from the PRIMARY database (`bearer-token.ts:88-117`; `api-key-principal-cache.ts:115-137`) | the cache; absent, a read error or an undecodable value → `bearer-key-cache-miss`. With `FEED_GO_BEARER_KEY_MISS_FILL` an ABSENT entry is read from the primary with the app's own `findFirst` (`internal/auth/bearer.go` `sqlAPIKeyByHash`), cached as `cacheApiKey` caches it (SET NX, PXAT lookup start + 30 s or the key's `expiresAt` if sooner, the same msgpack bytes), and decided as a hit; no row → `bearer-key-unknown` (the app answers no session; handed back, nothing cached), an uncacheable row → `bearer-key-uncacheable`, a failed read → `bearer-key-miss-failed`. A read error is not filled (the app's `fill: false`), nor is a shadow or probe sample's key hash |
| 8 | A revocation tombstone `{revoked: true}` reads the primary (`api-key-principal-cache.ts:129`) | `bearer-key-revoked` |
| 9 | Only a key with `clientId === null` and type `User` or `System` is served from the cache; anything else (OAuth `Access` tokens, `Refresh`, a missing `clientId`) reads the primary (`api-key-principal-cache.ts:87-92,133`; allow-list `bearer-token.ts:96`) | `bearer-key-uncacheable` |
| 10 | An entry is live while `expiresAt` is null or not before now; else the primary, which also refuses an expired key (`api-key-principal-cache.ts:94-95,133`; `bearer-token.ts:97`) | live only with at least 5 s to spare (`BearerClockMargin`: the app's pod reads its own clock); else `bearer-key-expiry` |
| 11 | The scope is `BigInt(tokenScopeWide ?? tokenScope)` (`packages/civitai-auth/src/token-scope.ts:184`) | the same; a value `BigInt` would not read as an integer → `bearer-key-cache-shape` |
| 12 | A key holding a client-credentials-only bit (`AppStoreCatalogWrite`, `DownloadLink`) is no session on these routes (`bearer-token.ts:120`) | signed out |
| 13 | `lastUsedAt` is written (fire-and-forget) when the cached value is null or more than an hour old (`bearer-token.ts:125-130`, `api-key-principal-cache.ts:200-216`) | `bearer-last-used`: this service writes no row. Within the hour (minus the 5 s margin) the app writes nothing either. With `FEED_GO_BEARER_LAST_USED_WRITE` the write is made here as the app makes it (the claim `caches:api-key-last-used:<id>` SET NX EX 3600, a Redis error counting as claimed; then `UPDATE "ApiKey" SET "lastUsedAt" = now WHERE "id" = id` in the background; a failed update, or none matched, releases the claim) and the request is answered, as the app answers whether or not the write lands. The app's rule applies as written (no margin): on either side of the hour the answer is the same, and the shared claim keeps one write per key per hour. Still `bearer-last-used` on a shadow or probe sample and for a `lastUsedAt` that is neither a Date nor null; `bearer-last-used-busy` with `auth.MaxLastUsedInFlight` writes already running (nothing claimed) |
| 14 | The user is the shared session cache entry `session:data2:<userId>`, else the auth hub (`bearer-token.ts:40`, `packages/civitai-auth/src/session-client.ts:192-196`) | the §4 session read: a miss `session-cache-miss`, a cleared entry `session-cache-cleared`, another id `session-id-mismatch`. With `FEED_GO_APIKEY_SESSION_HUB_FETCH` (default off) a miss or a cleared entry is read from the hub as `getSessionUserById` reads it (`session-client.ts:217-253`: `GET <AUTH_HUB_INTERNAL_URL, else AUTH_JWT_ISSUER>/api/auth/identity?userId=<id>`, `AUTH_INTERNAL_TOKEN` as the Bearer, 1500 ms, concurrent reads of one id share one fetch; `authhub.ByID`) and read as a cached entry (same id check, then rows 15-17). The hub's "no such user" (a 404, a `null` body) is Node's null: signed out. Any other failed fetch (a 401, another non-2xx status, a timeout, a transport error, a body that is not a JSON object), where Node also signs the request out, hands back `session-hub-by-id-unavailable`: the session may be fine. Never fetched on a shadow or probe sample, in eval mode, or without the secret (`session-cache-miss`). Each read is counted in `feed_go_apikey_session_hub_total{result}` (`user`, `no_user`, `unavailable`): a `no_user` rise with `user` flat is a hub answering 404 for users who exist |
| 15 | A banned user (`bannedAt` truthy) is no session (`bearer-token.ts:47`) | signed out (so, unlike a banned cookie session, the response is public, as the app's `cacheable` is) |
| 16 | The moderation account, by id or username, is no session (`bearer-token.ts:48`) | signed out |
| 17 | A system account (`meta.systemAccount` truthy) with any scope bit outside `ReadOnly` reads its moderator access from the primary (`bearer-token.ts:52-66`) | `bearer-system-account` |
| 18 | The app does not check `deletedAt`: a deleted user is one the hub does not know (rule 14) | the same: a cached entry is served |
| 19 | Only a full-scope (`tokenScope === Full`) personal `User` key with no OAuth client gives a cookie session's views: moderator rights (`withModeratorRightsFor`), the owner and moderator feed views (`credentialViews`, `moderatorView`, `galleryOwnerId`) and the per-procedure scope pass (`enforceTokenScope`) (`full-user-credential.ts:18-24,39-46,63-71`; `enforce-token-scope.ts:130`; `createContext.ts:94`) | served as that user, moderator flag kept; any other key (a `System` key, a scoped key, Full plus an opt-in bit) → `bearer-scoped-key`, because the ported feeds do not model a viewer without the owner view, except `image.getInfinite` with `FEED_GO_INFINITE_SERVE_CREDENTIAL` (§14, the Viewer row) |
| 20 | A key that resolved to a session is accepted from any origin (`createContext.ts:45-46`) and is not edge-cacheable (`createContext.ts:60`) | the same (§4, origin) |

Signed-in answers carry no public cache headers, as for a cookie session. Nothing is written but the
principal-cache fill of a miss with `FEED_GO_BEARER_KEY_MISS_FILL` (rule 7; off, the app fills it on
its next read) and the hourly `lastUsedAt` claim and write with `FEED_GO_BEARER_LAST_USED_WRITE`
(rule 13; off, the request falls back). With both on, a key filled from the primary is decided as a
hit, so its due `lastUsedAt` write is made too, as the app makes it after `cacheApiKey`.

**`FEED_GO_BEARER_KEY_MISS_FILL`** (default off). Needs `FEED_GO_BEARER_AUTH` and the primary open
(`FEED_GO_COMPUTE_MISSES` and a primary-reading `FEED_GO_CACHE_WRITEBACK` cache); Load refuses it
otherwise. The read is on the primary, never the replica: the app reads `dbWrite`, and its revocation
argument (a tombstone outlasts every refill that read the old row, because that read began before the
revoke committed) holds only for a read that sees every committed revoke; a lagging replica could
also miss a key created moments ago. Concurrent misses of one key share one read and one write
(singleflight), bounded together by 1 s; a request joining a read that began before a revoke
committed can get the old row (bounded by the revoke's commit-to-tombstone time and that 1 s). At
most `FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY` (default 2) fills run at once per process, since they
share the primary pool with the write-back caches' miss reads: a miss past it reads nothing and
falls back (`bearer-key-cache-miss`). Eval mode and a frozen clock never wire the fill. Counted as `feed_go_cache_miss_total{cache="api-key-principal"}`
(`computed`, `error`) and `feed_go_cache_writes_total{cache="api-key-principal"}` (`written`, `nx_lost`,
`error`), seeded only with the switch on. Neither the key nor its hash is logged.

**What still falls back, and why.**
- A key the principal cache does not hold, with `FEED_GO_BEARER_KEY_MISS_FILL` off: the app reads the
  primary database. The cache keeps a key for 30 s after the app last read it, so a key in steady use
  is mostly held; a cold one is not. With the switch on, only a key the primary does not know
  (`bearer-key-unknown`) or a failed read (`bearer-key-miss-failed`) still falls back here.
- The hourly `lastUsedAt` write (unless `FEED_GO_BEARER_LAST_USED_WRITE`, rule 13), a system account's
  write key, OAuth tokens (never cached), and every scoped key (rule 19).
- `?token=` (the webhook token), several `Authorization` header lines (Node keeps the first, a proxy in
  between may not), and a key with a byte outside printable ASCII.
- `/api/v1/images` and `/api/v1/models` keep every API credential a `bearer-token` fallback
  (`REST_SCOPE_ENFORCE` and the signed-in list are not ported). `/api/v1/models/[id]` does too unless
  `FEED_GO_V1_BEARER_AUTH` is on (default off): then it decides a credential as its Node wrappers do
  (§16.10), with this resolver's principal-cache read.
- Shadow and probe samples: the sampler forwards `authorization: present`, never the key, so a sample's
  API credential stays `bearer-token` (`auth.WithRedactedCredentials`).

**`FEED_GO_BEARER_LAST_USED_WRITE`** (default off; rule 13). Writes through its own pool
(`FEED_GO_API_KEY_WRITE_DATABASE_URL`, 2 connections): the primary login `DATABASE_URL` names is
read-only, so the write needs a login allowed exactly `UPDATE ("lastUsedAt")` and `SELECT ("id")` on
`"ApiKey"`. Load refuses the switch without `FEED_GO_BEARER_AUTH` or that URL; eval mode never wires
it. Each write is bounded by 3 s and detached from the request; a draining shutdown waits for the
writes in flight before closing the pool. Counted on `feed_go_bearer_last_used_total{result}` (written,
failed, nx_lost, busy), seeded only with the switch on.

**Residual, stated.** `ORCHESTRATOR_SERVICE_TOKEN` must be the app's value: unset here while set in the
app, that token would be looked up as an ordinary key (rule 5). It is not an issued API key, so the
principal cache holds no entry under its hash and the lookup falls back; the residual is only a service
token equal to a user's API key. The clock margin (rules 10, 13) narrows, but by its nature cannot
remove, a decision the app's pod makes a few seconds differently.

## 5. Wire format

The client decodes with a format-sniffing union (`src/shared/utils/trpc-union-transformer.ts`): an
object payload goes to `superjson.deserialize`, a string one to `devalue.parse`. This service writes
superjson unless `TRPC_WRITE_DEVALUE` is on (§5.2):

```
{"result":{"data":{"json":{…},"meta":{"values":{"items.0.createdAt":["Date"],…},"v":1}}}}
```

- Dates are ISO strings annotated `["Date"]`; an `undefined` (object member, array element or the
  root) is written as `null` and annotated `["undefined"]`, byte for byte as Node writes it:
  superjson's walker maps undefined to null (its `undefined` transformation) before `JSON.stringify`
  runs, so a member is `"nextCursor":null` plus `"nextCursor":["undefined"]`, never an omitted key.
  Until feed-go 0.0.51 this writer omitted the member (and wrote a root undefined with no `json`);
  that decoded to the same value but failed every byte compare (a last page was exactly the 18
  bytes of `"nextCursor":null,` short). Only the superjson envelope changed: the plain-JSON REST
  bodies (`superjson.Plain`, `JSON.stringify`'s rules, §13) still omit an undefined member, as Node's
  `res.json` does, so their bytes and ETags are unchanged; the devalue writer has its own encoding
  of undefined (§5.2) and is untouched.
- The annotation ORDER follows this writer's traversal. Node's can differ in one case: at a level
  whose child is itself annotated under an integer-like key (an undefined or Date array element, a
  numeric object key), the JS object holding that level's annotations enumerates the integer key
  first. The decoded value is the same; a byte compare of `meta.values` sees the reorder.
- `meta.referentialEqualities` is **not** written. Node emits it when one object instance appears at
  several paths (a creator's `cosmetics` array on each of their images, the post `user` that is also
  `images[0].user`). It restores object identity after decode, never a value; nothing in the client
  compares these objects by identity.
- Object key order is reproduced: the response's own objects are built in Node's order, and a cached
  record the answer carries (a profile picture and its `metadata`, a cosmetic's `data`, an event
  decoration, a model's shown version and its showcase images) is read with the key order its msgpack
  bytes hold (`hydrate.Entry.Ordered`, JS own-key order: array-index keys first), which is the order
  of the Node object that wrote it. The client reads values, not order; the order is what makes the
  devalue bytes equal Node's. A record built from a replica row on a miss that is not computed into
  the cache (`profilePicturesFrom` / `cosmeticsFrom`'s replica read) still decodes its json columns into
  Go maps, so their nested keys are sorted.
- One Node quirk is ported deliberately: a post's `createdAt` is
  `images.map((i) => new Date(i.sortAt)).sort()[0]`, and `Array#sort` without a comparator orders
  Dates by their **string** form (`"Fri Mar 01 2024 …"`), so it is the alphabetically first weekday,
  not the earliest instant. The value is on the wire and drives the Newest / Oldest post order, so
  parity requires it. (Fixing it is a separate, Node-side decision.)

### 5.1 Input keys

zod strips an input key its schema does not have, so for Node an unknown key is absent. Here a key
outside the schema **falls back** (`input-unknown-key`) instead. A key the app later adds to a schema
is one it reads, and a Go build that does not know the key must not answer as though it were absent.
That holds even when the app's deploy runs ahead of this service's.

- **The allow-list is generated.** `scripts/feed-go-input-schemas.ts` projects the schemas the routes
  parse with `z.toJSONSchema` (`io: 'input'`) into `internal/inputschema/schemas.json`: each schema's
  top-level keys, and the defaults the projection carries. The schemas are
  `getInfiniteImagesSchema` (both image procedures), `getAllModelsSchema` with the router's `page`
  (`model.getAll`), and `imagesEndpointSchema` (`/api/v1/images`, moved to
  `src/server/schema/images-endpoint.schema.ts` so it can be loaded without the route).
  `scripts/__tests__/feed-go-input-schemas.schema-drift.test.ts` fails when the file is stale.
- **Every schema key is classified.** Each parser lists the keys it reads, the ones it falls back on
  (`input-<key>`), and the ones it knowingly ignores. `TestInputKeyLedger` (in `feed` and `modelfeed`)
  fails when that union differs from the schema's keys in either direction, so regenerating after a
  schema change forces the new key to be ported, made a fallback, or ignored on purpose.
- **Defaults** are read from the file: limit, sort, period and periodMode for the image procedures,
  sort, period and periodMode for `model.getAll` (its limit, 100, is the handler's), and period and
  sort for `/api/v1/images`. Its limit is not in the projection (`numericString`'s preprocess hides it)
  and is the same `galleryFilterDefaults.limit` as the image schema's. Tests pin each default as a
  literal, so a changed default is reviewed, not silently adopted. Each parser decodes them once,
  at package init, so a file without one fails at startup, never on a request.
- **The unknown-key check runs after the known fallbacks.** A request carrying an unported key
  (`input-<key>`, or on `/api/v1/images` the `v1-image-id` / `v1-tags` / `v1-base-models` shapes) and an
  unknown key too falls back under the unported key's reason, so the reason counts keep naming the
  parity gap.
- **Allowed without being schema keys:** for tRPC, `authed` (added by `authedCacheBypassLink` to every
  object input when signed in) and `direction` (added by an infinite query). The site client sends
  both and zod strips both. For `image.getInfinite` only, also `view`, `section`, `query` and
  `similarTo` (`strippedURLKeys`): the keys of `imagesQueryParamSchema`, the images feeds' URL query,
  that `getInfiniteImagesSchema` lacks. The site merges that query into the filter-store input, so
  they arrive and zod strips them (the exception below). Also for `image.getInfinite` only, `useIndex`
  and `search` (`strippedLegacyKeys`): sent by clients the site no longer ships, keys the fallback log
  names under `input-unknown-key`; zod strips both and nothing else in the procedure's chain reads
  them, so they are ignored under the same exception. For REST, `token` (the API key, which then
  falls back as `bearer-token`). Every other input key the web client sends is a schema key. Every
  query key seen on `/api/v1/images` is a schema key except a small tail of hand-written requests,
  which now fall back. Before this, `/api/v1/images` kept an unknown key in `nextPage` and answered;
  `nextPageURL` still does so for every key of the query.
- **`/api/v1/images` behind `FEED_GO_V1_IMAGES_IGNORE_UNKNOWN_KEYS` (default off).** On, a query key
  outside `imagesEndpointSchema` is ignored, as zod strips it (`z.object`, no `.strict()`), and stays in
  `nextPage` where `req.query` had it (`getNextPage` spreads `req.query`): `/api/v1/models`' policy
  (§16.2), for the same reason (hand-written REST requests carry tracking and stray keys). The unported
  shapes still win, and a key the app adds to the schema still needs the projection regenerated, which
  `TestInputKeyLedger` forces; the deploy-gap risk above is the one `/api/v1/models` already accepts.
  A key named after an `Object.prototype` member (`__proto__`, `constructor`, `toString`, …) still
  falls back: Next builds `req.query` on a plain object, so the others become own properties
  holding `[function, value]` that `getNextPage` spreads, and `__proto__` replaces its prototype (a
  later `sort` then reads an array: the app's 400; req.query's later copies drop the key itself, so
  `nextPage` differs). `/api/v1/models` falls back the same way behind
  `FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK` (§16).
  Off, it is the `input-unknown-key` fallback.
- **Exception: the stripped URL keys.** `view`, `section`, `query` and `similarTo` are
  `imagesQueryParamSchema` URL keys that `getInfiniteImagesSchema` lacks, so zod strips them, and
  `image.getInfinite` here ignores them as Node does rather than falling back. This deliberately
  departs from the rule above that an unknown key falls back even when the app's deploy runs ahead
  of this service's. The risk is the deploy gap: if one of the four becomes a
  `getInfiniteImagesSchema` key and the web app deploys before feed-go, the running feed-go still
  ignores it and answers as though it were absent. That is acceptable while `image.getInfinite` is
  shadow-only, and must be re-checked before `image.getInfinite` serves. The guard is one-directional:
  `TestStrippedURLKeysAreStrippedByZod` pins the list as literals and fails when
  `getInfiniteImagesSchema` gains any of the four, which happens on the web PR that adds the key
  (it regenerates `schemas.json`); the feed-go change that reads the key must ship first. A key
  added to `imagesQueryParamSchema` alone is not detected and falls back as `input-unknown-key`.
  `TestStrippedLegacyKeysAreStrippedByZod` is the same guard for `useIndex` and `search`. Any other
  key outside the schema still falls back: which keys arrive is read from the fallback log's safe
  detail (the first unknown key in sorted order), so a key that only ever travels beside one of these
  shows up once they are ignored.

### 5.2 devalue (`TRPC_WRITE_DEVALUE`, default off)

The Node pools write devalue where `TRPC_WRITE_DEVALUE=true`; this service reads the same variable, the
same way (exactly `true`), and writes devalue in exactly the cases the app does
(`src/server/trpc/response-write-format.ts`): a request from the web bundle (`x-client: web`) at a
version of at least `5.0.2080` (`canDecodeDevalueResponse`, node-semver's strict parse), for an
answer that is not edge-cacheable (a signed-out answer is cached by URL and served to any client, so
it stays superjson). Every other answer, every proxied one and every shadow or probe computation is
superjson, as before. There is no response header naming the format: the client tells them apart by
the type of `result.data` (a string is devalue). The devalue answer carries the private
`Cache-Control`, as the app's does.

The body is tRPC's envelope around `devalue.stringify(value)` as a JSON string:
`{"result":{"data":"[{\"items\":1,…},…]"}}`. `internal/devalue` writes it byte for byte as devalue
5.9 does: one entry per distinct value in first-reached order, equal primitives written once, the same
object, array or Date (the same Go reference: one `superjson.Object` / `[]any` backing array, one
`*time.Time`) written once and referenced after, `undefined` / `NaN` / `±Infinity` / `-0` as their
fixed negative indexes, devalue's string escapes (`<` as `\u003C`, U+2028 / U+2029), JS key order
(array-index keys first). The builders put one reference where the Node code puts one instance: an
image's `sortAt` Date is its `publishedAt` and its post's `sortAt` / `publishedAt`, the post `user` is
its first image's, a creator's `cosmetics` and `profilePicture` and their `deletedAt` Date are shared
by all their images. That is what makes the bodies smaller than superjson's (shared objects written
once) and lets a client compare Go's and Node's bytes.

The goldens hold Node's own devalue body for every served fixture (`testdata/golden/devalue/`, written
by the generators from the same value as the superjson envelope); the harness requires feed-go's bytes
to equal them, every byte, the cached records' key order included (§5).


## 6. How traffic reaches it

**Batching is not in the way.** This procedure is already in `NEVER_BATCH_PROCEDURES`
(`src/utils/trpc.ts`): the web client always sends it alone, as
`GET /api/trpc/image.getImagesAsPostsInfinite?input=…`. (Large inputs switch to POST via
`methodOverride`; this service falls those back.) So an exact-path route can send this procedure, and
only this procedure, to the service. Two ways, not exclusive:

1. **Ingress exact-path route** (later, in the infrastructure repo), weighted. Simple, but cohorts are
   per request, not per user.
2. **A flag-gated client transport** (companion PR): when a Flipt flag is on for the user, the client
   sends this one procedure to a separate path (e.g. `/api/trpc-go/image.getImagesAsPostsInfinite`)
   instead of `/api/trpc/…`. Default OFF. The Next app rewrites that path back to `/api/trpc/…`, so with
   no ingress route the request still reaches Node — the flag can never strand a request. With the
   route in place, the flag picks per-user cohorts and is an instant kill switch.

Either way the service proxies anything it does not answer to the Node app, so routing a request to
it is never less correct than not routing it — only its share of fallbacks changes.

### 6.1 Limits on the serving path

- **Request budget.** Each computation — a served request, and a shadow sample's compute — runs under
  `FEED_GO_REQUEST_BUDGET_MS` (default 6 s), covering every Postgres, Redis and feed-service read it
  makes. An answer is all or nothing: a computation still running at the budget, or one that finished
  after it (a read that failed open on the expired context would otherwise leave a partial page), is
  the `deadline` fallback — proxied when serving, compare result `deadline` in shadow (its own result,
  so the share the budget excludes from the match rate stays visible). A client that leaves
  mid-compute is the `canceled` fallback, not a deadline, and is not proxied (nobody would read it).
- **Concurrency cap (bulkhead).** At most `FEED_GO_MAX_IN_FLIGHT` public requests compute at once
  per pod. It mirrors the Node app's `heavy-image` bulkhead (`acquireBulkheadSlot`,
  `src/server/utils/request-bulkhead.ts`): one per-pod counter shared by `image.getInfinite` and
  `image.getImagesAsPostsInfinite` (`heavyProcedure`), `GET /api/v1/images`, `/api/v1/blocks/images`
  and `/api/v1/posts/[id]`, capped at `HEAVY_REQUEST_CONCURRENCY` (default 20); a non-blocking
  acquire, no queue, the excess fast-failed (429 on tRPC, 503 with `Retry-After: 2` on REST) and
  counted. The acquire here is the same: non-blocking, no queue. Two things differ:
  - **The default.** Node's 20 is sized for one JS thread, where in-flight requests interleave on a
    single core; that does not carry over to Go. What bounds a Go compute is the replica pool, so
    unset (or zero, negative, junk) the cap is the pool's connection ceiling (`FEED_GO_DB_MAX_CONNS`,
    a `pool_max_conns` in the URL, or `dbpool.DefaultMaxConns` = 8; `server.ResolveMaxInFlight`).
    Every admitted compute can then hold a connection, so a full pod sheds at once rather than
    admitting computes that wait in the pool until the budget makes them `deadline` fallbacks. The
    pool is shared with shadow samples and probes, so under shadow load the cap is an upper bound,
    not a guarantee of a free connection. An explicit value wins; one above the ceiling is logged as
    a warning at startup (not refused). The startup log carries both values. There is no unlimited
    setting.
  - **The answer past it.** Rather than refuse, this service does not compute and proxies the request
    to the Node app — fallback reason `bulkhead` in `feed_go_fallback_total` — so routing to Go is
    never worse than not routing (the Node pod then applies its own bulkhead).

  The slot covers the computation only, not a fallback proxied after it, and is released by a defer
  when the computation returns, however it ends (answer, fallback, error, panic). A deadline or a
  client leaving releases it only as soon as the computation honours its context: one stuck in a call
  that ignores the context keeps its slot until it returns, visible as `feed_go_serve_in_flight`
  staying high. `feed_go_serve_in_flight` is the slots held now. Only the public route takes a slot;
  the origin hand-off computes nothing and takes none, and shadow samples and probes keep their own
  bounds (`FEED_GO_SHADOW_WORKERS`, the probe queue). **Any endpoint served here in future must take
  its slot from this same counter**, as Node's routes share one key, so a pod's cap covers all of
  them together.
- **Panics.** A panic in a computation, its errgroup workers included (`internal/safe`), is the
  `panic` fallback and `feed_go_panics_total{where="serve"}`; one anywhere in a shadow sample
  (compute or compare) is `feed_go_panics_total{where="shadow"}`, logged with its stack, and the
  sample's queue slot is released. Neither ends the process.
- **Listeners** (`server.PublicHTTPServer` / `InternalHTTPServer`): 5 s to read the headers, 64 KiB of
  headers (Node accepts 16 KiB), 120 s idle keep-alive. Public: 10 s to read the request (a GET),
  and the request budget plus 60 s to write the response, room for the Node app's answer to a
  fallback, relayed on the same connection. Internal: 60 s to read (a shadow sample is up to 32 MiB),
  30 s to write; pprof captures extend their own deadline (§10.2).
- **Fallback proxy transport** (`cmd/feed-go/proxy.go`): its own transport, idle connections kept
  3 s, below the Node app's keep-alive, whatever its server sets (Node's 5 s default unless
  configured longer), and 32 idle per host. DefaultTransport's 90 s would reuse connections Node has
  closed: Go replays a GET on a new one, a POST becomes a 502. The browser client never POSTs to this
  procedure, so the main gains are the larger idle pool and the error counter. A failure before the
  Node app's response starts is a 502 and `feed_go_fallback_proxy_errors_total{reason="upstream"}`
  (logged), or `reason="canceled"`; one mid-body aborts the response and is not counted.
- **Shutdown.** On SIGTERM, `/readyz` answers 503 at once while both listeners keep serving, for
  `FEED_GO_SHUTDOWN_DELAY_MS` (default 10 s; 0 = no wait), so the router stops sending new requests
  before the listener closes instead of having them refused. `/healthz` (liveness) stays 200
  throughout. Then, within one 15 s grace period: new shadow samples are dropped, the running ones are
  cancelled and waited for, then both listeners drain their in-flight requests, and only then are the
  replica pool and both Redis clients closed. The 503 only takes the pod out of rotation early if the
  readiness probe reads `/readyz` and its period × failure threshold fits inside the delay; with a
  slower probe (or one still on `/healthz`) the readiness flip does nothing before the listeners
  close, and the delay alone is the fix: the pod keeps answering for that long after SIGTERM. The
  termination grace counts from the start of any pre-stop hook, so set it above the pre-stop hook's
  duration + the delay + 15 s + a margin.

### 6.2 The API request policy

The tRPC route runs `applyApiRequestPolicy` (`src/server/middleware/api-request-policy.ts`) before
anything else: a 451 for a blocked region, the default response headers, and the verified-crawler
request header. The public route applies it as follows, before the origin check (as on the app):

- **Region block.** A request from a region on `REGION_BLOCK_CONFIG` gets the app's 451. With
  `FEED_GO_ANSWER_REGION_BLOCKED` off (the default) it falls back as `region-blocked` and the app answers
  it; on, this service writes it (`writeRegionBlocked`, every public route) and counts it as request
  outcome `region_blocked`, neither `served` nor a fallback. The region is `getRegion`'s: `cf-ipcountry`, with
  `cf-region-code` appended for the US (`US:CA`), and `x-isuk` `true`/`1` read as GB. A rule applies from
  the end of its date, UTC. The list is the variable when it is set, else the app's
  `DEFAULT_REGION_BLOCK_CONFIG`, which `internal/apipolicy/apipolicy.json` carries. That file is
  generated by `scripts/feed-go-api-policy.ts` and pinned by `scripts/__tests__/feed-go-api-policy.schema-drift.test.ts`,
  so the list is never copied by hand. The 451 written here is the app's own: its status,
  `Content-Type` and body are `API_REGION_BLOCK`, generated into the same file (`regionBlockResponse`),
  and its other header is next.config.mjs's `X-Frame-Options: DENY` (`configheaders.json`), which the
  router sets before any route; nothing else (no `Cache-Control`, `Vary`, CORS header or cookie: the
  app answers before it sets any), plus `X-Feed-Go-Served: go`. On tRPC the 451 is HTTP-level, not a
  tRPC error envelope, a batch included. `testdata/golden/region-blocked/responses.json` holds the
  app's answer on each public route, captured from the real routes by
  `src/server/__tests__/feed-go-region-blocked-451.test.ts`; `internal/server/region_blocked_test.go`
  asserts this service's answer equals it. A route whose own switch is off still hands everything back
  (its `*-off` fallback comes first).
- **Verified crawler.** `verifyBot` grants the header only when the user agent matches a crawler
  pattern and the IP is in that crawler's published ranges. A request whose user agent matches one of
  the patterns (generated into the same file) falls back as `crawler-user-agent`, because only the app
  holds the ranges and the header changes the answer. One that matches none can never be verified, so a
  header it carries is one the app would strip: `image.getInfinite` reads it as absent (§14.2), the
  other procedures still fall back (`verified-bot`).
- **Verified crawler on `GET /api/v1/images` (`FEED_GO_V1_IMAGES_SERVE_CRAWLERS`, default off).** On,
  the public images route decides the header with the same decision as the tRPC feeds below
  (`resolveVerifiedBotHeader`: an `/api/v1` path is bot-aware too), region block first, instead of the
  `crawler-user-agent` hand-back; `crawler-unreadable` still falls back. The only thing the header
  changes on this route is PublicEndpoint's `requestVerifiedCrawler(req) !== null` arm: the private
  Cache-Control (the handler and runImageSearch read no crawler); the compute already takes it
  (`v1models.HeaderInput.VerifiedCrawler`, compared in the shadow). Port `crawlers` of
  `feed_go_v1_images_input_port_total` (a crawler user agent's decision: answered, or handed back).
- **Verified crawler on the tRPC feeds (`FEED_GO_SERVE_CRAWLERS`, default off).** On, the three tRPC
  feed routes decide the header themselves, as `resolveVerifiedBotHeader`
  (`src/server/middleware/api-request-policy.ts`) decides it on a tRPC path, which is always
  bot-aware: `verifyBot` (`src/server/utils/bot-detection/verify-bot.ts`) over the user agent and
  `getClientIp`'s address (`cf-connecting-ip` when sent at all, else the first `x-forwarded-for`
  entry), the first crawler whose pattern matches deciding, its published ranges
  (`googlebot-ips.json` + `google-special-ips.json`, `bingbot-ips.json`) generated into the same file
  (`verifiedBots`) in `verifyBot`'s order. The address parser is the app's, ported: Number's `""` as
  0 and leading zeros included. A request the app's parser might read more leniently than this one
  (a sign, a space, a hex prefix in an address part; a non-ASCII user agent, which JavaScript's
  case-insensitive patterns fold differently from RE2's) falls back as `crawler-unreadable`. The
  production app's decision is followed: `BOT_TEST_IPS` and the 127.0.0.1 default are off there. The
  file also holds `verifiedBotCases`, requests and the crawler the app's own
  `resolveVerifiedBotHeader` named for each when the file was generated; `apipolicy.TestVerifiedBotCases`
  holds the Go decision to every one, so a change to the app's decision (another header it requires,
  new ranges) fails the drift test until the file is regenerated, then this test until it is ported.
  A verified crawler is then computed as the app computes it on all three procedures
  (`requestDomainBrowsingLevelCap`, `src/server/utils/browsing-level.ts:139`: signed in for the cap
  where NSFW is viewable, signed out elsewhere; never a viewer; `createContext`,
  `src/server/createContext.ts:60`: never edge-cached, so the private Cache-Control), a header sent
  with any other request is ignored as the app strips it, and `image.getImagesAsPostsInfinite` and
  `model.getAll` compute a Node sample carrying the app's header (off: `verified-bot`), so the shadow
  compares crawler answers before and while they are served. `model.getAll`'s `edgeCacheIt` zeroes
  a crawler's TTL on the copy `skipEdgeCache` hands it, which no response reads
  (`src/server/routers/model.router.ts:232`). The REST routes keep `crawler-user-agent`.
- **Default response headers.** Every answer written here carries its Cache-Control: the app's
  `PRIVATE_CACHE_CONTROL` (from the same file) unless the answer is edge-cacheable (signed out, §4, and
  for `image.getInfinite` an input that is not viewer-scoped).
  `X-Handled-By` (the Node pod name) is not set. It does not affect caching and names a Node pod.

### 6.3 Fixed answers (each behind its own switch, default off)

Some requests are answered by the app with a response the request alone decides. Handing one back
costs the app a whole request to write a few constant bytes, so each of these can be written here
instead, behind its own switch (`internal/server/fixed_answer.go`). The fallback carries the answer
(`internal/nodeanswer`) without changing its reason, so with a switch off the request is handed back
exactly as before, and the shadow counts it as it always did. An answer written here is request
outcome `fixed_answer` (serve mode, every public route but site search; the span names the kind and
the reason it stood in for), neither `served` nor a fallback. Each answer is the route's status,
headers and body bytes, read from the Node source:

| Switch | Route | Answer |
|---|---|---|
| `FEED_GO_V1_MODELS_ANSWER_METHOD` | `/api/v1/models` | MixedAuthEndpoint (`['GET']`): OPTIONS is `addCorsHeaders`' preflight, 200 with no body, `Access-Control-Max-Age: 7200` and no ETag; any other method but GET is the wrapper's 405 `{"error":"Method not allowed"}`. Both come before the wrapper's Cache-Control write, so they carry the API policy's default (`PRIVATE_CACHE_CONTROL`); neither reads a credential, whose form only picks the Vary. |
| `FEED_GO_V1_MODELS_ID_SERVE_METHODS` | `/api/v1/models/{id}` | PublicEndpoint has no method gate: HEAD, and a POST with no body, run the handler as a GET does, so both are computed as a GET (net/http writes no body for HEAD). OPTIONS with neither an Origin (an allowed origin's preflight is withBlockScope's 204, decided from the database) nor an Authorization (a block token the middleware verifies first) is the preflight. |
| `FEED_GO_V1_MODELS_ID_SERVE_BEARER_SPACE` | `/api/v1/models/{id}` | withBlockScope trims a bearer and hands it to getSessionFromBearerToken, which hashes it and looks it up: one holding a space or tab inside it (`Bearer Bearer <key>`, a pasted phrase) matches no ApiKey row (no issued key or token holds whitespace), so there is no session and nothing is written, and PublicEndpoint answers as for any caller. Read on here as any bearer (auth.DetailOptions.InnerSpace): its hash is looked up, so with `FEED_GO_BEARER_KEY_MISS_FILL` and `FEED_GO_V1_ANSWER_UNKNOWN_KEY` it is the unknown key answered signed out (`feed_go_v1_unknown_key_total`), instead of `bearer-malformed`. A byte outside printable ASCII (JS trims some, so it may name a real key) is still `bearer-malformed`. Read with `FEED_GO_V1_BEARER_AUTH` only. |
| `FEED_GO_V1_IMAGES_SERVE_METHODS` | `/api/v1/images` | The same, with every OPTIONS the preflight (no block-scope middleware). |
| `FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY` | `/api/v1/models` | The handler's first check, before the schema: a signed-out caller naming `favorites` or `hidden` gets 401 `{"error":"Unauthorized"}` with the wrapper's headers. |
| `FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT` | `/api/v1/models` | The paging guard's 429 `{"error":"You've requested too many pages, please use cursors instead"}`, after the schema accepted the query and after the handler set its `private, no-store` for a truthy `nsfw`. |
| `FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT` | `/api/v1/images` | The same 429, before the handler's own Cache-Control, so with the wrapper's. |
| `FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED` | `/api/v1/images` | The 400 for a query the feed mapper refuses (`feed-refused`): a `feed:` cursor is `{"message":"This cursor cannot be continued with these filters"}` whatever the reason; otherwise answerWithoutFeed's text for `sort:` (`Sort "<sort>" is not supported`), the offset bound and an unreadable cursor. handleEndpointError writes a 4xx message as `{"message":…}` under noStore's `no-store, max-age=0`. |
| `FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY`, `_ANSWER_INPUT_BOOL`, `_ANSWER_SORT`, `_ANSWER_BASE_MODELS` | `/api/v1/images` | The schema's 400 (`{"error":{"name":"ZodError","message":…}}`, the handler's first write, so with the wrapper's headers) for one kind of issue each: a repeated key the schema reads as a scalar (`v1-input-duplicate`), a booleanString or `nsfw` it rejects (`v1-input-bool`), a sort outside ImageSort (`v1-sort`), a `baseModels` part or element that is no base model name (`v1-base-models`, one issue per part at its index). The issues are the schema's own objects, projected into `inputschema/schemas.json` (`imagesEndpointIssues`, kept current by the schema-drift test), none naming the value it received; they are listed in the schema's key order and pretty-printed as zod's message is. Answered only when every other key of the query reads cleanly (so the issue list is zod's) and each kind present has its switch on; otherwise the first issue's fallback, as before. Pinned against the app's schema over Next's req.query in `testdata/golden/v1-images-input/schema.json` (`gen-v1-images-input.mjs`). |
| `FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER`, `_ANSWER_INPUT_USERNAME`, `_ANSWER_INPUT_PERIOD`, `_ANSWER_INPUT_TYPE`, `_ANSWER_INPUT_IDS`, `_ANSWER_TAGS` | `/api/v1/images` | The same schema 400 for more kinds, each issue the schema's own object projected into `imagesEndpointIssues` (`nan`, `range`, `element`, `tooMany`, and `invalid.username`): a number key `Number()` reads as NaN (numericString's custom issue `'<value>' cannot be converted to a number`, the value as sent, JSON-escaped, printable ASCII only; `browsingLevel`'s z.coerce `invalid_type`), a plain integer below or above `limit`'s 0-200 or `browsingLevel`'s 0-2147483647 (`v1-input-number`); a username outside `^[A-Za-z0-9_]*$` (`v1-input-username`); a period or type outside its enum (`v1-input-period`, `v1-input-type`); an `ids` part that is NaN or an integer below 1, at its index, or more than 100 parts (zod then reports the array's one `too_big` and no element's: measured) (`v1-input-ids`); a `tags` part that is NaN, at its index (`v1-tags`; needs `FEED_GO_V1_IMAGES_SERVE_TAGS`). `jsNumber` is `Number()`'s reading for ASCII: NaN unless a StringNumericLiteral; a value it reads that is no plain integer of at most 15 digits (a fraction, an exponent, Infinity, hex, a non-ASCII byte) is not decided here, so the query is handed back under its usual reason (unless `_ANSWER_INPUT_FRACTION` / `_ANSWER_INPUT_SPELLING`, the next row, decide it). A value the schema takes that this service does not serve (`page=+5`, `tags=0`, `ids=+5`) adds no issue to a 400 the query's other keys earn, and alone is handed back under a narrower reason (`v1-input-number-other`, `v1-tags-other`, `v1-input-ids-other`). Bodies pinned literally against the app's own stack (zod 4.6.7). Counted by `feed_go_v1_images_input_port_total{port,outcome}` (answered here, or handed back under the port's reason with its switch on). |
| `FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION`, `_ANSWER_INPUT_SPELLING` (each needs `_ANSWER_INPUT_NUMBER` or `_ANSWER_INPUT_IDS`, and widens only the keys of the one that is on) | `/api/v1/images` | The number and ids answers above for the spellings `jsNumber` leaves undecided, read by `readJSNumber` as `Number()` reads them (ASCII trim; Go's `ParseFloat` rounds a decimal to the nearest double as `Number()` does; past float64 is ±Infinity, below the least denormal ±0): `_INPUT_FRACTION` a decimal with a `.` and no exponent (`1.5`, `.5`, `5.`, `-0.0`), `_INPUT_SPELLING` `Infinity` with an optional sign, an exponent (`1e2`, `1E2`, `.5e1`, `1.e2`) and an unsigned 0x / 0o / 0b literal up to 2^53-1. The schema's reading (measured on the app's own stack, zod 4.6.7): ±Infinity is z.number()'s `invalid_type` naming `Infinity` / `-Infinity` and nothing else, for every number key and an `ids` part (projected as `infinite.<key>.infinity` / `.negInfinity`, `element.ids.infinity` / `.negInfinity`); a non-integer `browsingLevel` is its `.int()` issue alone, whatever its sign or size (`fraction.browsingLevel`), an `ids` part's `ids.int` alone; otherwise the number is checked as a plain integer is (`limit` 0-200 has no `.int()`, so `limit=200.5` is `too_big` and `limit=2.5` is taken; an `ids` part at or below 0, -0 included, is `ids.min`). An integer past 2^53-1 on `browsingLevel` or an `ids` part is `.int()`'s safe-integer issue beside the range's: not modelled, handed back. A value the schema takes (`page=1.5`, `limit=2.5`, `page=1e2`, `ids=1.0`) adds no issue and alone is handed back `v1-input-fraction-other` / `v1-input-spelling-other`. Still handed back: `tags` (its own switch is not widened), a non-ASCII byte (Unicode white space and digits), a digit run past 15 digits, and the existing `userId` / `imageId` zero checks, which hand back a query whose `userId` or `imageId` carries an issue (unless `_ANSWER_INPUT_ROUTING`, the next row). Ports `input-fraction`, `input-spelling`. |
| `FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING` | `/api/v1/images` | The schema 400s above for a query that also takes one of this service's routing checks: a `userId` or `imageId` reading as 0 (`v1-user-zero`, `v1-image-id`; a NaN value reads as 0 here, so `imageId=<not a number>` was handed back `v1-input-number` though its issue is answered), a `modelId` without a version (`v1-model-only`) and a true `withTags` (`v1-with-tags`), each with its port off. The handler runs `imagesEndpointSchema.safeParse` first and returns the 400 before `runImageSearch` routes, so none of these decides a query with an issue: with the switch on a routing check is recorded and the parse reads every later key, and the query carries the 400 when every issue is answered (each with its own switch, as above), counted on the `input-routing` port beside the issues' ports. A query with no issue is handed back under the routing check's reason, ahead of a value the schema takes that is not served (`-other`), as before; so is one whose only issues have their switch off. A query that records an answered issue after the routing check and then stops at a later key (an issue whose switch is off, a value not served) is handed back under that answered issue's reason, as a query without a routing check is, where it had the routing check's reason before. Alone it answers nothing. Bodies pinned literally against the app's own stack (zod 4.6.7). |
| `FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR` (needs `FEED_GO_V1_IMAGES_ANSWER_CURSOR`) | `/api/v1/images` | The cursor 400 below for a feed cursor in keysetCursorSchema's Date spelling too: `new Date(val)` reads the trailing Z as UTC, so a date dayjs reads strictly prints back with toISOString as sent, and one it refuses stays the string as sent; the message names the cursor as sent either way (measured: 8 cursors, a DST gap and an out-of-range day among them, under three time zones). Port `date-cursor`. |
| `FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS` (needs `FEED_GO_V1_IMAGES_SERVE_METHODS`) | `/api/v1/images` | A bodyless PUT, PATCH or DELETE computed as a GET, as HEAD and POST are (PublicEndpoint has no method gate and nothing the handler reads depends on the method); with the switch on, a request with a body is `method-body` (Next's body parser reads it first) and any other method `method-other`. Port `other-methods`. |
| `FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS` | `/api/v1/images` | A `username` the replica misses (`v1-username-miss`) is read on the primary, as findUserIdByUsername (feed path) and getAllImagesUncaptured (legacy path) read dbWrite next (`feed.V1Deps.Primary`, wired only with the switch and the primary open; refused at startup without it). A user there is the creator scope. None: the feed path's empty page (getImagesFromFeedServiceForRest: "An unknown username is an empty page, not a 404"), computed; the legacy path's throwNotFoundError('User not found') through handleEndpointError (`{"message":"User not found"}`, 404, `no-store, max-age=0`), written here (`v1-images-user-not-found`). A failed primary read is handed back `v1-username-miss-failed`. Counted by `feed_go_v1_images_username_miss_total{outcome=found,empty,not-found,failed}`. The shadow shares the dependencies, so a sampled miss is read on the primary too. |
| `FEED_GO_V1_IMAGES_ANSWER_CURSOR` | `/api/v1/images` | runImageSearch's assertFeedOffsetCursor 400 on the feed path (`v1-cursor`): `Invalid cursor: not a feed offset "<cursor>"` or `… out of range "<cursor>"`, through handleEndpointError (`{"message":…}`, `no-store, max-age=0`). A cursor in keysetCursorSchema's Date spelling (printed back as toISOString) or not printable ASCII stays handed back. |
| `FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED` | `/api/v1/images` | The `images-meta` 429 (`v1-images-meta-rate-limited`): a `withMeta=true` request past its window while `generationDataRequiresLogin` is on for its caller, decided before the page when the window already reads full, else when the computed answer is counted, or when a fixed answer of Node's that comes after its count (the paging 429, the cursor and feed-refused 400s, the username 404) is written here: that request is counted first, as Node counts it, and past the ceiling the 429 replaces it. Counted as checkFixedWindowWith counts it (INCR, the expiry set or re-asserted) and answered as sendRestRateLimited writes it: `Retry-After` and `rateLimit.retryAfterSeconds` the key's TTL after the count (the 60 s window when none), `no-store, max-age=0`, `{"error":…,"message":"Rate limit exceeded, please retry shortly.","code":"TOO_MANY_REQUESTS","rateLimit":{"retryAfterSeconds":N,"retryAt":<toISOString>}}`. A TTL unreadable after the count is Node's fail-open: served, counted. Not decided by the request alone (the window's count, the clock). Pinned against the real handler in `testdata/golden/v1-images-meta/cases.json`. |
| `FEED_GO_GETALL_NULL_PARITY` | `model.getAll` | The schema's BAD_REQUEST for an input whose only issue is a JSON null on a key that refuses it, once the viewer resolved (§15.2.20). |
| `FEED_GO_GETALL_SERVE_INPUT_PAGE` | `model.getAll` | The schema's BAD_REQUEST for an input naming `page` (`page: z.never()`), when that is its only issue and the viewer resolved: the tRPC error envelope whose message is the ZodError's (§15.2.17). |
| `FEED_GO_TRPC_ANSWER_ORIGIN` | the tRPC routes | isAcceptableOrigin's 401, the tRPC error envelope (`UNAUTHORIZED`, "Please use the public API instead: https://developer.civitai.com/") in the request's write format, with the headers of the feed-unavailable 503 (§14.11). Only a GET, unbatched, carrying no credential at all (no Authorization, no `?token=`, no session cookie), and never with an empty allow-list, nor when an Origin or Referer is one this service may read differently from WHATWG `new URL()` (several lines, a backslash, a byte outside printable ASCII, or a value Go's `url.Parse` refuses, such as a stray `%`): the app may read an allowed host there. The app accepts every origin outside production (`acceptableOrigin = !isProd || …`), so this switch is only for a deployment in front of a production build. |
| `FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE` | `image.getInfinite` | The 400 to a GET with no `input` query parameter (or an empty one, the `input-envelope` fallback's `no tRPC input`): resolveResponse leaves the call's input `undefined` (nothing is deserialized), getInfiniteImagesSchema rejects it, and the TRPCError's message is zod 4's ZodError message (`JSON.stringify(issues, null, 2)`: one `invalid_type` issue, "Invalid input: expected object, received undefined"); the tRPC error envelope (`BAD_REQUEST`, -32600) in the request's write format, with the origin 401's headers. Pinned against the app's own stack (the repo's schema, zod, @trpc/server's resolveResponse, the app's errorFormatter and writers) in `testdata/golden/zod-errors/infinite-no-input.json`, written by `gen-zod-errors.mjs`. Only an accepted origin (else the 401 comes first), unbatched, a query Go's parser reads as URLSearchParams does (no `;`, no malformed `%` escape: Go drops such a pair, the app keeps it and may serve it), no body and a Content-Type tRPC's JSON handler takes (none, or `application/json…`; form-data and octet-stream are tRPC's own 405, a body Next's parser's 400), and no credential at all (createContext resolves a session, which may write a cookie, and enforceTokenScope reads a key, before the input is parsed). Every other `input-envelope` shape stays handed back: a batch answers an array, and an input that is not a superjson envelope fails in JSON.parse or devalue with the runtime's own message. Other values the schema rejects (`input-invalid`) are handed back too: their ZodError lists every issue in the schema's order, which this service does not reproduce. |
| `FEED_GO_INFINITE_SERVE_CREDENTIAL` | `image.getInfinite` | enforceTokenScope's 403 to an API key holding neither Full nor MediaRead (the procedure's `requiredScope`), the tRPC error envelope (`FORBIDDEN`, -32003, "Your API key does not have the required scope for this action") in the request's write format, after the key resolved to a session (a key that stands for none is signed out, as in the app). The same switch answers a key holding MediaRead as its user with neither view (§14, the Viewer row). |
| `FEED_GO_GETALL_SERVE_CREDENTIAL` | `model.getAll` | enforceTokenScope's 403 to an API key holding neither Full nor ModelsRead (the procedure's `requiredScope`; MediaRead alone is refused here), the tRPC error envelope (`FORBIDDEN`, -32003, "Your API key does not have the required scope for this action") in the request's write format, after the key resolved to a session (a key that stands for none is signed out, as in the app). The same switch answers a key holding ModelsRead as its user without the owner's or the moderator's view (getModelsFeed's `heldViewer` false: no owner carve-out of the taken-down, poi and minor clauses or the showcase hold, no personal Hot lead), and decides the key on every path that reads it: the compute, an Origin the app admits only because the key stands for a session (a foreign Origin, or none), and the no-input, `page` and null 400s, which come after enforceTokenScope. A `json` of null or an array on the refused-Origin path with a key without ModelsRead is handed back (`getall-key-scope-envelope`), as on `image.getInfinite`. |
| `FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS` | `image.getInfinite` | The same 403 (and the same answer as its user for a key holding MediaRead) on the paths that read the key outside the credential switch's step. (1) A request from an Origin the app admits only because the key stands for a session (`isBearerAuth`: createContext sets `apiKeyId` only for a key whose user getBearerTokenUser kept): a foreign Origin, or none. A key that stands for none still gets isAcceptableOrigin's 401, and as-posts and model.getAll keep the `bearer-scoped-key` hand-back. (2) The no-input and sort 400s, which come after enforceTokenScope in the app, so a key without MediaRead gets the 403 there instead. (3) On the refused-Origin path, a malformed envelope whose `json` is not an object, which Go would answer 400: with `json` null or an array and a key without MediaRead the app answers enforceTokenScope's 403, so it is handed back as `infinite-key-scope-envelope`. A key-state reason, seeded but not request-determined. A primitive `json` keeps the 400 (the 2026-12-01 decision), and so does an allowed Origin. Inert without `FEED_GO_INFINITE_SERVE_CREDENTIAL`. Off, the refused-Origin path's `bearer-scoped-key` hand-back carries the safe detail `origin`. |

The three method switches decide only a request Next's body parser cannot refuse: the API resolver parses the body before any route code, whatever the method, and answers a 400 (JSON it cannot parse, a charset it cannot decode, even for an empty body) or a 413 first. So a request with a body (a Content-Length above 0, or a Transfer-Encoding), or one whose Content-Type names a charset other than UTF-8, stays `method`.

Every REST answer with a body carries the wrapper's Vary and CORS headers, its Cache-Control (unless
the table names another), next.config's `X-Frame-Options` and Next's ETag over the body, under res.json's
Content-Type (`v1models.FixedHeaders`); a conditional request that ETag satisfies gets Next's 304, and
one whose headers Next's fresh reads differently is handed back (as on a served answer, §16.8). A HEAD
or POST computed as a GET is not replayed for serve-side parity (the replay would repeat its method).

Left handed back on purpose: the schema's 400s (`v1-models-sort`, `-ids`, `-limit`, `-cursor`, the
`/api/v1/images` value-dependent ones such as `v1-input-number`, …; `/api/v1/images`' value-free kinds
above and model.getAll's `page` is the exception, §15.2.17), whose body is the serialised ZodError (`{"error":{"name":"ZodError","message":"<the issues,
pretty-printed>"}}`): its text depends on every issue in the query, in zod's order, and this service
stops at the first; and the metrics lock wait (`metrics-miss-failed` on `exhausted`), which is not
request-decided: Node's waiter re-reads the hash every 200 ms for up to 15 reads and answers the counts
of a hash that lands in that time, so after this service's shorter wait Node's answer is either
`statsUnknown` or the counts. It is not a fixed answer: the full wait (`FEED_GO_AS_POSTS_METRICS_FULL_WAIT`,
§3.1) answers it on `image.getImagesAsPostsInfinite` by waiting out Node's own budget instead.

### 6.3.1 Requests the app certainly refuses (`FEED_GO_TRPC_ANSWER_MALFORMED`, default off)

On the three public tRPC routes (`image.getImagesAsPostsInfinite`, `image.getInfinite`, `model.getAll`),
a request the app refuses whatever its state is answered here with the tRPC error envelope at the app's
status and tRPC code and **this service's own message** (`nodeanswer.TRPCMalformed`; operator decision
2026-12-01, "Same status, Go's message"), instead of handed back. The fallback reason is unchanged
(each is still counted under it in the shadow), so with the switch off nothing differs. Answered:

- **A malformed input envelope** (`input-envelope`, its safe detail now the branch, `trpc.EnvelopeBranch`):
  not JSON, a top-level `null`, number or boolean, an object with no `json` key, a `json` that is not
  an object (with no meta that could retype the root: an array-form `values` turns a primitive into a
  Date, RegExp, URL, Set or Map, which a `z.object` accepts), or a meta annotation path naming
  `__proto__` / `prototype` / `constructor`. The app's own
  answer, **measured** 2026-12-01 on the production app (`user.getCreator`, a procedure this service
  does not serve, unbatched GET, accepted origin): **400 `BAD_REQUEST`** for not JSON, `null`, a number,
  a boolean, an object with no `json` key, `{"json":null}` and a `__proto__` path; **500** only for a
  `json` that is a primitive (measured for a number and a string: `applyDomainFeature` writes to it). Answered 400
  here (operator decision 2026-12-01: "400, Go's message"), so on the measured shapes only the message
  differs from the app, except for a primitive `json` (and where the app's 403 or 429 comes first, below),
  where the status does too. (This section once said the app answers
  all of these 500, from a reading of tRPC's `getInputs`; the measurement refutes it, and what turns the
  transformer's throw into BAD_REQUEST on the app's path is not identified here.) A top-level string or array (either may be a devalue payload the app serves), every meta
  or annotation shape not modelled (the app may apply it), a batch, and an input Go's query parser
  reads otherwise than the app (`inputReadAsNode`: `queryReadAsNode`, `bodyless`, `jsonHandlerRequest`)
  are handed back. Where the input reaches the validator (a `json` of null or an array), a scoped key's
  403 or the bulkhead's 429 may come first in the app; this answer is 400 regardless (the same decision).
- **A GET with no input**, once the viewer resolves (`noInputAfterViewer`): every route's input schema
  is a top-level `z.object`, whose 400 for `undefined` comes after the middlewares (`createContext`'s
  session, `enforceTokenScope`, which `Resolve` mirrors with its own fallbacks). The message is that
  ZodError's (the same on every route). A viewer `Resolve` does not decide, or a verified crawler, is
  handed back. `image.getInfinite`'s no-credential case keeps its own answer (§6.3,
  `FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE`, the app's exact bytes).
- **model.getAll's schema refusals** (`input-invalid`, `input-page`, `model-cursor`;
  `modelfeed.schemaRefused`), carried until the viewer resolves as the `page` / null answers are
  (§15.2.17, §15.2.20): a non-member `sort`, `period`, `periodMode`, `checkpointType`, `types`,
  `availability`; a non-boolean `allowNoCredit` / `allowDerivatives` / `allowDifferentLicense`,
  `disablePoi` / `disableMinor`, `isFeatured`, `pending`, `poiOnly` / `minorOnly`; a non-string `query`,
  `tag`, `tagname`, `user`, `username`, `baseModels` element; a `fileFormats` that is not an array of
  members; any `page` (`z.never()`); and parseCursor's wrong token count. Message `Invalid input: <key>`. **Not** answered (zod may
  read what this parser refuses, or the app rewrites it first): `limit` (`Number()` preprocess),
  `browsingLevel` (`applyDomainFeature`), the int lists, the `booleanString` keys, the published days,
  the collection ids, `allowCommercialUse`, a cursor date or number token (this parser reads a narrower
  set than JavaScript's `Date` / `parseInt`).
- **The origin refusal with a credential** (`origin`, details `credential-cookie` and
  `bearer-no-session`): a session cookie alone (no `?token=`, no Authorization), or a bearer this
  service resolved to no session (no `?token=`), on a GET, unbatched, with an allow-list and
  Origin/Referer read as the app reads them: the app's `isAcceptableOrigin` 401 (`isBearerAuth` is
  false), with the app's own message. The app resolves a session cookie first and may roll it
  (`Set-Cookie`), which this answer does not. `batch`, `headers`, `credential-token`,
  `credential-authorization`, `method` and `no-allowlist` are handed back. Like `FEED_GO_TRPC_ANSWER_ORIGIN`,
  only in front of a production build of the app.

None of these is a served answer, so neither the shadow nor the serve-side parity sampler compares
them (`sampleParity` runs only for `served` / `served_empty`): the envelope's message, and its status
for a primitive `json` (400 for the app's 500), are known divergences (§13.7 does not apply; §14.7,
§15.7) that no compare flags.

#### A nested `undefined` annotation (`FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED`, default off)

`trpc.DecodeEnvelope` applies only a top-level superjson `undefined` (the key removed). A nested one
(`tags.1`, `a.b`) is not applied: the value at that path is read as it is. The app sets that member to
undefined, so where the value is not null (superjson writes null for an undefined member, which the
parsers already read as the app reads its undefined) this service reads something the app does not:
`{"tags":[1,2]}` annotated `tags.1` is `[1, undefined]` there (a required entry: its 400).

With the switch on (`trpc.DecodeOptions.HandBackNestedUndefined`, read by every tRPC route through
`Server.parseTRPCInput`), such an input is refused: branch `annotation`, not one the app certainly
refuses, so it is the `input-envelope` hand-back on every route that reads a tRPC input, with
`FEED_GO_TRPC_ANSWER_MALFORMED` on or off (safe detail `annotation` on `image.getImagesAsPostsInfinite`,
`image.getInfinite` and `model.getAll`; `other`, fallback.Wrap's class, on `homeBlock.getHomeBlock`,
`model.getResourceSelect` and the shadow-only `model.getAssociatedResourcesCardData`). Over a null, or
at a path that does not resolve, it is read as before. Off, nothing differs from before the switch.
`TestTRPCInputReadersLedger` pins `parseTRPCInput` as the only reader of a tRPC input.

## 7. Parity first: shadow mode

Nothing is served from Go until the comparator says it matches. In shadow mode Node keeps serving
every request; for a sampled fraction it also sends what it saw and what it answered to this service,
which computes its own answer and compares.

**Node side (removed with Node's implementation, §20.1; recorded here as it ran):** after the
response was written, for a sampled
request (a Flipt percentage flag), fire-and-forget a `POST /internal/shadow/image.getImagesAsPostsInfinite`
to the service's internal port with:

```json
{ "input": "<the raw ?input value>",
  "headers": { "cookie": "…", "host": "…", "cf-ipcountry": "…", "cf-region-code": "…",
               "x-isuk": "…", "authorization": "<present?>", "x-civitai-verified-bot": "…" },
  "node": { "json": …, "meta": … },
  "responseHeaders": { "cache-control": "…", "vary": "…", "cache-tag": "…", "set-cookie": "present",
                       "x-update-required": "…" } }
```

`responseHeaders` holds only the compared headers Node's
response carried (`FEED_GO_COMPARED_RESPONSE_HEADERS`): lowercased, each value cut at 1024
characters, and Set-Cookie as the literal `present`, never its value. So the sample grows by a few
hundred bytes at most.

`node` is the superjson envelope Node already produced for the response (captured where the
serializer runs, so the sample costs Node one JSON stringify of an object it already built, on the
sampled fraction only). The call has a short timeout and its failure is ignored. The internal port is
reachable only from inside the cluster.

**Go side (this PR):** `/internal/shadow/…` answers `202` immediately and compares in the background,
bounded by a queue (`FEED_GO_SHADOW_WORKERS`); a full queue drops the sample
(`feed_go_shadow_dropped_total`) rather than slowing Node. It rebuilds the request, runs the same code
path as serving, and compares decoded values:

- `json` trees structurally (object key order ignored, array order kept, numbers compared
  numerically), `meta.values` as a set (a `Date` or `undefined` on one side only is a difference the
  client would see), `meta.referentialEqualities` ignored;
- `["undefined"]` annotations applied first, as `superjson.deserialize` applies them: superjson
  writes an undefined object member as `null` plus the annotation, and so does this service's writer
  since 0.0.51 (§5 "Wire format"); before that it omitted the member. `setDeep` assigns the
  annotated path either way, so both decode to the same object, and the comparator keeps accepting
  an omitted member against an annotated null (an older release, a replayed capture). (Before this, every such member — `images.*.tags` on every image,
  `images.*.thumbnailUrl` on every image without a video thumbnail, `review` on every post without
  one — was counted `missing-in-go`, and at 64 differences per comparison those artifacts also
  truncated the report before any real difference was reached.) A real `null` against an
  `undefined` is still a difference;
- each comparison gets one result: `match`, `fields` (same posts, same order, some field differs),
  `order` (same posts, different order), `membership` (different posts), `unsupported` (Go fell back,
  with its reason), `deadline` (the compute ran past the request budget, §6.1), `go_error`;
- each differing path is counted by **category** — the path with indices folded to `*`, truncated at
  opaque JSON (`metadata`, cosmetic `data`) so label cardinality is bounded by the schema:
  `feed_go_shadow_field_diffs_total{feed_endpoint="as-posts",category="items.*.images.*.stats.likeCountAllTime",kind="value"}`;
- every `feed_go_*` series carries `feed_endpoint` (`as-posts` for this procedure, `v1-images` for §13,
  `infinite` for §14, `model-getall` for §15, `v1-models` / `v1-models-id` for §16, `model-associated`
  for §17, `site-search` for §18): eight values, so the label at most multiplies a family's
  cardinality by eight;
- differing paths (never values) are logged for a sample, so a category can be traced to a field;
- numbers compare numerically, except that two integer literals compare **exactly** (int64, else as
  big integers). As float64, an integer above 2^53 cannot be told from its neighbour, and the
  relative tolerance would also equate large integers that differ by one;
- **response headers** compare as their own result,
  `feed_go_shadow_response_total{result="match|mismatch|uncompared"}`. They are kept apart from the
  body's `feed_go_shadow_compare_total`, so the match-rate queries keep their meaning; the go/no-go
  needs both. Each difference is counted in `feed_go_shadow_field_diffs_total` under category
  `header:<name>`, with kind `value`, `missing-in-go` or `missing-in-node`. The Go side is what the
  public route writes: its Cache-Control is `trpc.ResultCacheControl`, the one function
  `trpc.WriteResult` also calls, and its Vary is `trpc.Vary` (`trpc-accept, accept`, the value tRPC's
  `resolveResponse` sets on every answer). For the three tRPC feeds (`as-posts`, `infinite`,
  `model-getall`) both results are also counted per viewer class (`server.FeedViewerClasses`:
  `anon` = no session user and no verified crawler, the answer an edge cache may keep; `crawler`;
  `banned`; `user`; `moderator`): the body's in `feed_go_shadow_compare_viewer_total`, the headers'
  in `feed_go_shadow_response_viewer_total{result="match|mismatch"}`. A signed-out cohort's gate reads
  `viewer="anon"` only, since a signed-in sample's headers (no public TTL, a refreshed session
  cookie) say nothing about what the edge stores for a signed-out visitor. Noise rules
  (`shadow.CompareResponse`):
  - Cache-Control and Vary compare as sets of lowercased directives or names (`max-age=060` reads as
    `max-age=60`); Cache-Tag as a set of tags; Set-Cookie by presence.
  - An empty value is absent.
  - A sample without the fields (a sampler that predates them) is `uncompared`.
  - X-Handled-By (the pod), Content-Type/Length and Date (transport), and the rate-limit,
    Retry-After and site-alerts headers (per caller or per moment) are never compared.
  - On `v1-images` the response is `uncompared`: that port writes no headers of its own yet, so a
    comparison would only count Node's as missing here. The model routes (`v1-models`,
    `v1-models-id`) compare the headers their public route writes, over a longer list when the
    sampler sends it (§16.8).
  - **The status is not compared.** Node posts only the samples it answered 200, and an answer
    computed here is a 200 by construction (a constant, not a status this service decided), so a
    status compare could never fire. Comparing a status needs a sampler that posts its non-200
    answers and a Go side that can answer one.

  **Edge caching of `/api/trpc-go`** (the one dated record; code comments point here): an anonymous
  probe on 2026-11-25 saw `image.getInfinite` and `model.getAll` miss and then hit on both
  `/api/trpc/` and `/api/trpc-go/`, each path its own cache entry. Signed-out browsers no longer use
  `/api/trpc-go` (the client sends them to `/api/trpc` whatever the flags say).

  Expected differences until ported: `header:x-update-required/missing-in-go` (Node tells an
  outdated web bundle to reload; this service does not). They are still counted (as `mismatch`), but
  a sample whose only differences are these is logged at Debug; a body difference or any other header difference is logged at Info.
  `image.getInfinite` is not on the list: a signed-out unbatched call is cacheable in Node
  (createContext) unless its input is viewer-scoped (noEdgeCacheWhen), and its compute applies the
  same rule (InfiniteInput.ViewerScoped).

**Expected noise.** Go answers milliseconds after Node, so a reaction count, a metric hash refresh or
a newly published image can differ without a bug. These show up as `stats.*` value diffs and rare
`membership` diffs on page 1 of busy galleries. The comparator does not hide them; the acceptance
read separates them by category.

**Acceptance (operator's call, per category):** sustained `match` + explainable-noise categories
over a window that covers every supported shape in volume, zero `membership` / `order` diffs not
explained by timing, and a fallback rate low enough that serving is worth it.

**What shadow cannot see: serve-time cache misses.** Node fills the per-entity caches while it
answers and posts its sample only afterwards, so a shadow compute always reads warm caches. A
Go-first serve meets them as they were BEFORE Node ran: a serving trial fell back on cache misses
that the shadow fallback rate never showed. The Go-first probe (§7.1) measures that miss rate on
live traffic before any serving step.

### 7.1 Go-first probe

**Node side** (`src/server/trpc/feed-go-shadow.ts`, `probe`; flag `feed-go-gofirst-probe`, default
OFF; `FEED_GO_GOFIRST_PROBE_SAMPLE_RATE`, default 0). For a request the shadow sampler sampled — so
the probe and the comparison describe the same requests — and for that fraction of them, the route
starts, right after `beginFeedGoShadow` and BEFORE the tRPC handler runs, a fire-and-forget
`POST /internal/probe/image.getImagesAsPostsInfinite` to feed-go's internal port:

```json
{ "input": "<the raw ?input value>",
  "headers": { "cookie": "<session cookies only>", "host": "…", "cf-ipcountry": "…", … },
  "startedAt": 1763200000123.25 }
```

`headers` is exactly what a shadow sample forwards (§7: the viewer context the page depends on);
`startedAt` is the route's start on the epoch clock (`performance.timeOrigin + performance.now()`,
in ms). Bounds: the probe runs only inside a sample that already took a per-second token and an
in-flight slot; it takes its own slot under the same `FEED_GO_SHADOW_MAX_IN_FLIGHT` cap (dropped as
`dropped_overload` when none is free) and has the shadow timeout. Outcomes:
`civitai_app_feed_go_gofirst_probe_total{outcome,feed_endpoint}`.

**Go side** (`internal/server/probe.go`). `/internal/probe/<procedure>` answers 202 at once and
probes in the background, bounded by its own queue (`ProbeQueue`, as many slots as
`FEED_GO_SHADOW_WORKERS`; full → `feed_go_gofirst_dropped_total`). The probe:

1. resolves the page ids **exactly as serving would**: the same `prepare` (input, viewer, domain
   cap) and the same `feed.Serve` over the same feed service and replica — gallery gates, pinned
   and sponsored posts, the page loop and the lazy post completions included — with two swaps
   (`probeDeps`): the page hydrator is `hydrate.PresenceProbe`, and the page-query cache is
   read-only (`QueryCache.ReadOnly`). Its answer is discarded, never serialized;
2. on every hydration of a page, runs `hydrate.Sources.Presence` instead: the same reads `Page`
   sends for the same ids, read-only — GETs of the packed per-id entries (an entry is present
   exactly when `Page` would use it: a `notFound` marker or a stale entry is present, a
   `{debounce: true}` marker or an undecodable value is a miss), EXISTS (and the `_populatedAt`
   field) on the metric hashes, and, as `Page`'s stage 2, GETs of the cosmetic records the present
   user-cosmetic and frame entries name. No replica query for a miss, no reactions query, no Model3D
   visibility query, no write. Three ways it differs from a serve:
   - the cosmetic-record miss count is a **lower bound**: stage 2 can only look up the cosmetics the
     PRESENT user-cosmetic and frame entries name; a serve would also read the records named by the
     entries it computes for the misses;
   - a failed cache read (a shard down, the context ended) makes the probe report `error`, where a
     serve fails open on most of these reads (a failed GET is a miss answered from the replica or
     computed) and might have answered;
   - it does not model the serving budget: its reads are fewer and cheaper than a serve's (no miss
     queries, no hydration), so a request a serve would cut at `FEED_GO_REQUEST_BUDGET_MS`
     (`deadline`) can probe `would_serve`;
   - it counts a stale tag-ids entry as a miss Go computes, as a serve with write-back off does; a
     serve with write-back on whose revalidation lock is held elsewhere serves it instead, so there
     the probe overstates the reads;
   - it does not evaluate the tag-ids browsing gate (deliberately): whether a miss needs the gate is
     known only from the tag rows a serve queries, which the probe never does. A serve fails such a
     miss (`tag-ids-miss-failed`) only when the image has a Rekognition label beside a WD14 tag AND
     the blocked-tag list cannot be read (its key absent, or a value Node would rebuild); the probe
     reports that case `would_serve`. On `image.getInfinite` the list is read before hydration, so an
     unreadable one is already `would_miss` there (`blocked-tags`); on the other procedures the
     overstatement is bounded by how often that key is absent, which
     `feed_go_cache_miss_total{cache="tag-ids",result="error"}` counts on the serving side;

   The caveats on misses Go computes (the cosmetic lower bound, the stale tag-ids entry, the tag-ids
   gate) apply equally to a raced entry on such a cache: since it is costed and classified as a miss
   there (below), whatever over- or understates that miss's reads or verdict does the same for it;
3. records the result in `feed_go_gofirst_total{feed_endpoint,result,viewer}`:
   - `would_serve`: every cache answered, or missed only where Go answers the miss itself
     (`Sources.MissReason` is `""`): from the replica (basic users, profile pictures, thumbnails,
     cosmetic records) or, with the miss computation on (`FEED_GO_COMPUTE_MISSES`, default on), by
     computing it (user cosmetics, image frames, tag ids, event decorations, and on model.getAll the
     model frames and decorations: `hydrate.MissCaches`);
   - `would_miss`: a cache Go falls back on missed — with the computation on, metric hashes when no
     ClickHouse reader is configured (the five per-image caches above too with it off) — or before hydration the session user
     (`session-cache-miss` / `-cleared`), the gallery settings (`gallery-settings-miss` /
     `-stale`) or, for `image.getInfinite`, the blocked-tag list (`blocked-tags-miss` / `-stale`);
   - `raced`: as `would_serve`, but a present entry of a cache Go falls back on
     (`Sources.MissReason` non-empty) was filled at or after the request began (its `cachedAt`, or
     a metric hash's `_populatedAt`, is at least `startedAt` − `RaceSkewMargin`, 100 ms): most
     likely by the Node request this probe races, so a Go-first serve would have found it missing
     and fallen back. A raced entry on a cache Go answers itself does not make the probe `raced`:
     a Go-first serve would have answered it as it answers a miss there, so it stays `would_serve`
     and its lookup is costed instead (the cost gate, below).
     `feed_go_gofirst_raced_total{feed_endpoint,cache}` counts the probes with a raced entry per
     cache, every cache, whatever the result. Not served: it is not in the numerator of the served
     share. `would_miss` wins over it (a miss was seen anyway);
   - `unsupported`: Go falls back for any other reason (an input shape, a bearer token, a sponsored
     post it cannot decide, the request budget); the reason is on
     `feed_go_fallback_total{mode="probe"}`;
   - `error`: a store read failed (a miss it cannot tell from one), a panic
     (`feed_go_panics_total{where="probe"}`), or a malformed probe;

   each also under `viewer`, the request's viewer class: on the three tRPC feeds the class the
   shadow counts per viewer (`server.FeedViewerClasses`: `anon`, `crawler`, `banned`, `user`,
   `moderator`, from the same `feedViewerClass` over the session user the probe resolved). Serving
   parses the input before it reads the session, so a probe that stops on a method or input fallback
   reads the session for the label alone (`server.probeViewer`, read-only, the result unchanged): an
   `unsupported` input fallback is counted under its viewer like any other probe. `unknown`
   (`server.GoFirstViewerUnknown`) is left for a malformed probe, a probe whose viewer cannot be
   resolved (an API credential: `bearer-token`; a verified bot on as-posts or model.getAll; a
   session-cache miss), and every `GET /api/v1/images` probe (an endpoint that reports no viewer
   class; its probe falls back on a session cookie before computing). Every (endpoint, result,
   viewer) series is seeded at 0 (`server.GoFirstViewers`). The go-first share of signed-out viewers
   reads `viewer="anon"` alone (below); its denominator holds only the probes whose viewer was
   resolved (a signed-out request has no session to miss), so read the `unknown` volume beside it;

   and, once per probe for each cache that missed at least one id (whatever the result),
   `feed_go_gofirst_miss_total{feed_endpoint,cache}`, so the caches that block serving read in
   order of how often. A miss Go computes is listed there too: `feed_go_gofirst_miss_total` is the
cold-cache rate, `would_miss` only the share that blocks serving.

**One enumeration.** `hydrate.PageCaches` is the single list of the per-entity caches a page reads,
with the fallback reason a miss raises without a miss computation; `Sources.MissReason` clears it
for the caches the computation answers, by the computation's own list (`hydrate.MissCaches`). The
tests pin both against `Page` itself: `Presence` reads exactly the keys `Page` reads, with each
cache emptied `Page` falls back with that row's reason or answers the page, and with frame-cache-
negative off a frame `notFound` marker is a miss for both. The golden tests (which serve with the
computation on, as production does) run the probe beside serving on every fixture, and with each
cache of every served fixture emptied, and require the same verdict; the `cold-*` fixtures are
`would_serve` with their cache reported, and every cache Go computes is required to reach that
`would_serve` arm at least once with its cache emptied. A miss Go answers itself is still reported per
cache, and costed (below). The probe never computes a miss.

**The cost gate.** A miss Go answers itself (replica path or computed) is served, but each costs a
database query a warm cache does not; so does a raced entry on such a cache, which a Go-first serve
would have found missing. Per served probe (`would_serve`, `raced`), the probe counts one query per
page and cache with such a miss or raced entry (once when that page's cache has both),
`feed_go_gofirst_db_reads_total{feed_endpoint,cache}`
(a lower bound: the user-cosmetics and frame computations, image and model, can each add the
withheld-cosmetic check's two queries, and a computed tag-ids miss counts one read, its tag-records
query for the tags `basic-tags` misses not included), over the pages it checked,
`feed_go_gofirst_pages_total{feed_endpoint}`. **These miss frequencies are
measured while Node re-warms the cache**: every probed request is also answered by Node, which
writes back what it reads. A Go-first serve with write-back OFF (`FEED_GO_CACHE_WRITEBACK`, default
off) writes nothing, so its misses recur on every Go-served request for those ids and the measured
rate understates the steady state. **Write-back must be ON before ramping past 10%** (the rollout
order, §3.1).

**Adding a procedure.** One entry in `probes` (`internal/server/probe.go`): the `feed_endpoint`
label and a `run` that resolves that procedure's ids as its serving path does, with the
`PresenceProbe` handed to it standing in for its hydrator. `image.getInfinite` is registered that
way (`probeInfinite`: `prepareInfinite` + `feed.ServeInfinite`, feed_endpoint `infinite`; before
hydration its blocked-tag list is a cache too: `blocked-tags-miss` / `-stale` →
`cache="blocked-tags"`), and the Node sampler probes its sampled requests at
`/internal/probe/image.getInfinite`. Its own go/no-go reads the same queries with
`feed_endpoint="infinite"`.

`model.getAll` (§15) is registered too (`probeModelGetAll`, feed_endpoint `model-getall`, Node
probe path `/internal/probe/model.getAll`), differently: its hydration (`hydrate.ModelPage`,
`VersionImages`, the creator memberships) is not the page hydrator `PresenceProbe` stands in for, so
its probe runs the serving path itself (`prepareModelGetAll` + `modelfeed.Serve`) under
`hydrate.WithPresence`. A miss Go computes there (the model frames and decorations, the version
showcases, the showcase images' tag ids, the model data and tags, the official models) is recorded
with its one lookup query and answered as "no entry", never looked up or written, with exceptions
for the misses whose answer decides which rows a page keeps: a showcase miss (a model without
showcase images is dropped), a model-data miss (a model with no data is dropped), a model-tags miss
(the tags decide the excluded-tag drop) and the official models (they decide the pinned page) are
looked up, read-only and on the replica, as "no entry" would make the probe page on (more page
queries, and misses a serve would never meet). Every other cache miss falls back, and the probe
reports the cache its fallback names (`creator-memberships`, `user-cosmetics`, and `model-data`,
`model-tags`, `version-images`, `model-frames`, `model-decorations`, `tag-ids` and `official-models`
with the computation off, and the pre-hydration ones) as `would_miss`.
So it sees only the FIRST cold cache Go falls back on, queries the replica as serving does (the page
query, basic users and profile pictures on a miss), and records no `raced` entries: its served share
is an upper bound by the race. Each `ModelPage` call counts as a page; its cost figure counts the
computed misses' reads only (not the replica reads of basic users, profile pictures, cosmetics, tags
or privacy defaults on a miss), so it is a lower bound, and `feed_go_gofirst_check_lag_seconds` is
observed from the first `ModelPage` call.

**The race, and how close to request start it runs.** The probe is only meaningful if its cache
reads land before Node's fills. It is not ahead by construction: both sides start at about the same
time and run the same chain. Node: the route starts the probe POST (its bytes leave at the handler's
first await, which comes before any page read), then `createContext` (session), the gallery gates, the feed-service call, the
page query, the hydration's cache MGETs, the miss reads, and only then the cache writes. Go: receipt,
the session and gallery reads, the same feed-service call and page query, then `Presence`. So Go's
first page check lands roughly where Node's hydration starts; Node's first fill comes after its own
MGET plus a miss query, which is the margin.

`feed_go_gofirst_check_lag_seconds` is the first page cache read minus request start, to hold
against Node's time to its first fill on the same procedure (the route's hydration span). It
crosses two pods' clocks; a negative difference is recorded as 0. It shows timing only, not
whether the race was lost: that is `feed_go_gofirst_raced_total` per cache, every cache whatever the
result (the `raced` result counts only the probes that lost it on a cache Go falls back on; with
every page cache answered by Go, as with the miss computation on and a ClickHouse reader configured,
it reads 0 while races still happen). Where the probe loses the race it reads an
entry Node just filled; the entry's own fill stamp says so. On a cache Go falls back on the probe is
then `raced`, not `would_serve`; on a cache Go answers itself it stays `would_serve`, with that
entry's lookup counted in the cost gate (it is what a cold miss there costs). What the stamp cannot
catch: an entry with no stamp (a frame record, a profile
picture, a watcher-fed metric hash), and a fill by another request just before ours outside the
margin (which a Go-first serve would have found anyway). Later pages of one request (the page loop,
the post completions) are checked later than the first, which makes a lost race on them likelier.

**Go/no-go for serving** (operator decision, 2026-11-15): over the same window and endpoint.

```promql
# 1. Parity: match rate of the shadow comparison >= 0.95.
sum(rate(feed_go_shadow_compare_total{feed_endpoint="as-posts",result="match"}[1h]))
  / sum(rate(feed_go_shadow_compare_total{feed_endpoint="as-posts",result=~"match|fields|order|membership"}[1h]))

# 2. Go-first served share >= 0.90: of the probes, the share Go would have answered itself
#    (`raced` is not served).
sum(rate(feed_go_gofirst_total{feed_endpoint="as-posts",result="would_serve"}[1h]))
  / sum(rate(feed_go_gofirst_total{feed_endpoint="as-posts"}[1h]))
#    The same share for signed-out viewers alone (`viewer="anon"`, input fallbacks included; probes
#    whose viewer cannot be resolved are `viewer="unknown"`, in neither side).
sum(rate(feed_go_gofirst_total{feed_endpoint="as-posts",result="would_serve",viewer="anon"}[1h]))
  / sum(rate(feed_go_gofirst_total{feed_endpoint="as-posts",viewer="anon"}[1h]))

# 3. Reported, with the decision: database reads per served page, by cache and in total.
sum by (cache) (rate(feed_go_gofirst_db_reads_total{feed_endpoint="as-posts"}[1h]))
  / scalar(sum(rate(feed_go_gofirst_pages_total{feed_endpoint="as-posts"}[1h])))
sum(rate(feed_go_gofirst_db_reads_total{feed_endpoint="as-posts"}[1h]))
  / sum(rate(feed_go_gofirst_pages_total{feed_endpoint="as-posts"}[1h]))

# The share of probes that lost the race on a cache Go falls back on (`raced`; 0 when Go answers
# every page cache itself, e.g. miss computation on with a ClickHouse reader).
sum(rate(feed_go_gofirst_total{feed_endpoint="as-posts",result="raced"}[1h]))
  / sum(rate(feed_go_gofirst_total{feed_endpoint="as-posts"}[1h]))
# How often the probe lost the race at all, per cache (every cache, whatever the result: a race on a
# cache Go answers itself is costed in (3), not counted as `raced`).
topk(10, sum by (cache) (rate(feed_go_gofirst_raced_total{feed_endpoint="as-posts"}[1h])))

# What blocks (2): the caches, then the other fallbacks.
topk(10, sum by (cache) (rate(feed_go_gofirst_miss_total{feed_endpoint="as-posts"}[1h])))
topk(10, sum by (reason) (rate(feed_go_fallback_total{feed_endpoint="as-posts",mode="probe"}[1h])))

# The race margin: p50 / p99 of the first cache read after request start.
histogram_quantile(0.5, sum by (le) (rate(feed_go_gofirst_check_lag_seconds_bucket{feed_endpoint="as-posts"}[1h])))
histogram_quantile(0.99, sum by (le) (rate(feed_go_gofirst_check_lag_seconds_bucket{feed_endpoint="as-posts"}[1h])))
```

**Serve only when `match >= 0.95` AND `would_serve / all probes >= 0.90` AND the DB-reads-per-page
figure (3) is reported with the decision** (operator decision, 2026-11-15). The second denominator is
every probe, `raced`, `unsupported` and `error` included: a request Go falls back on for any reason,
or whose served verdict the race may have flattered, is not counted as served Go-first. Write-back
must be on before ramping past 10% (the cost gate above). Read `feed_go_gofirst_dropped_total` and the Node-side `dropped_overload`
beside it: a dropped probe is not in the denominator.

**Gate windows must start after the race reclassification rolls out.** Since a race on a cache Go
answers itself stopped making a probe `raced` (it is `would_serve`, its lookup costed as a database
read), the served share (2) and the DB reads per page (3) both step up at that deploy. The step is the
reclassification, not Go serving better or reading more: a window that spans the deploy mixes the two
definitions, so read both figures over a window that begins after it.

### 7.2 Serve-side parity (`FEED_GO_SERVE_PARITY_SAMPLE_RATE`, default 0 = off)

The shadow comparison needs Node to serve the request. Once a route is served from Go for every
user, Node answers only the fallbacks, and the body parity of what Go serves goes dark. The
serve-side sampler (`internal/server/serveparity.go`) keeps it lit from the Go side: for a sampled
fraction of the requests this service **served** (`served` / `served_empty`) on `infinite`,
`model-getall`, `remix-gallery-visibility` (§25: no Node shadow, so its replays are the only body parity
it has), `v1-models` and `v1-images` (only with `FEED_GO_SERVE_PARITY_V1_IMAGES`), it replays the same
request to the Node app and compares Node's body with what Go served. Not `as-posts` (§20.1),
`site-search` (§20.3) or `v1-models-id` (§20.7) any more: the Node app's implementation of each is
deleted, so a replay would reach the app's forwarder back to this service and compare this service
with itself (§18.6 "Serve-side parity" is the record of how site search was replayed).

- **Off the latency path.** The sample is decided after `trpc.WriteResult` (the model routes: after
  `writeV1Models`); it copies the served superjson envelope (an answer written as devalue keeps its
  value, encoded as superjson in the background, the format both the shadow compute and Node's
  replay answer use; a model route's plain-JSON body and the response headers it computed) and the
  request's method, URL, host, client address and headers, before the answer's buffer is released. The replay
  runs in its own goroutine after the handler has finished with the response and never touches it:
  a replay that fails, times out or panics changes nothing the client received.
- **Upstream and viewer.** The replay goes through the fallback proxy code to the same Node app as the
  route's hand-backs (the tRPC routes: `FEED_GO_FALLBACK_URL`; the model routes:
  `FEED_GO_V1_FALLBACK_URL`, `ServeParity.V1Upstream`; site search: `FEED_GO_SEARCH_FALLBACK_URL`,
  `ServeParity.SearchUpstream`, POST with the served request's body; a route whose target is unset
  is not replayed), never to another, but its own instance, so its failures are counted as its outcome,
  never in `feed_go_fallback_proxy_errors_total`. It carries the original's headers,
  cookies included, so Node resolves the same session and computes for the same viewer; the
  original `Accept-Encoding` is dropped so the transport negotiates (and decodes) its own
  compression, and so are the client's `traceparent`, `tracestate` and `baggage` (the replay is not
  part of the user's request, and the span-less background context would inject nothing over
  them). A request with an API credential is never replayed (`skipped_credential`): Node would
  resolve the key's own viewer and scopes again. The credential is read as loosely as any route reads
  it (`parityCredential`): any `Authorization` line, an empty one included, or any non-empty `token`
  query value. The exceptions (`parityReplaysCredential`) are the images route's key answers (§13.8.1),
  the list's answered keys (§16.12), and `[id]`'s answers to a `?token=` with no `Authorization` line
  (§16.10), each replayed with its credential to the Node app a hand-back reaches. A model route's replay also drops `If-None-Match` and `If-Modified-Since`: Node would answer
  a 304 without a body, and Go's answer (a 200 or a 304) was computed over the whole body.
- **Marked.** The replay carries `X-Feed-Go-Parity-Replay: 1` (`ParityReplayHeader`). The Node app
  (`src/server/trpc/feed-go-parity-replay.ts`) then does not shadow-sample it (it would be posted
  back here as a second comparison of the same request; the REST sampler, `beginRest`, skips it for
  the model routes and site search as the tRPC one does), writes it as superjson, never devalue,
  and leaves it out of its per-procedure metrics (`civitai_app_trpc_procedure_duration_seconds`,
  the call-traffic and caller counters, `src/server/trpc.ts`): after a procedure moves to Go the
  replays would otherwise be a large share of what reads as Node's calls and latency there. Its
  slow-procedure log still names a slow replay. The replay's compute is still real Node CPU.
- **Bounds** (constants, no setting): at most `DefaultServeParityWorkers` (4) replays in flight per
  pod, taken without waiting: a replay past it is dropped (`dropped_queue`), never queued. Each
  replay, Node's answer and the comparison included, has `DefaultServeParityTimeout` (10 s;
  `timeout`). A pod holding three quarters or more of its serve slots (`FEED_GO_MAX_IN_FLIGHT`)
  skips the replay (`skipped_bulkhead`). Node's body is read up to the shadow sample's bound
  (32 MiB; past it `bad_body`). Shutdown stops new replays and cancels and waits for the running
  ones with the shadow samples; both count `skipped_closing` (a rollout, never `timeout`). A replay in flight makes any overlapping shadow
  phase non-solo (§10.1).
- **Outcomes.** `feed_go_serve_parity_total{feed_endpoint,outcome}`, one per sampled served request:
  `compared`, `dropped_queue`, `skipped_bulkhead`, `skipped_credential`, `skipped_closing`,
  `upstream_error` (Node unreachable or the connection broken), `upstream_status` (a status other
  than 200, e.g. Node's own bulkhead's 429, or site search's rate-limit 429 for a request Go served at
  its window's last slot; on `v1-models-id` a 404 is its not-found answer and is compared),
  `timeout`, `bad_body` (not a tRPC result; on a REST route, not JSON), `node_not_found`
  (`remix-gallery-visibility` only: Node answered the replay 404 with a tRPC error whose `data.code` is
  `NOT_FOUND`, where Go served an answer, i.e. a host the router's host check refuses, §25; also counted
  as the comparison result `node_not_found` under `source="serve-parity"`. Not in the body-parity ratio,
  which counts match against fields, order and membership: read it directly. Every other route's 404
  stays `upstream_status`). A body
  that is a tRPC result but not a superjson envelope (Node answered devalue: a web release without
  the marker) is `compared` with result `bad_request`.
- **Same comparator, same series.** A compared replay runs `compareAnswer`, the function the shadow
  path runs, with the endpoint's `server.CompareSelection` (`shadow.Compare`, the route's classifier;
  the model routes: `shadow.CompareJSON` with `ClassifyJSON` / `ClassifyV1ModelID`; site search:
  `CompareSearch` with `ClassifySearch` over the two answer bodies, §18.6; the one
  selection the eval harness also makes, §19.8), the response headers of the list a sampler of the
  endpoint picks (`Selection.HeaderSet`: `shadow.ComparedHeaders`, the REST list on the model
  routes, `SearchComparedHeaders` on site search) picked as the Node sampler picks them, into the same
  families:
  `feed_go_shadow_compare_total`, `feed_go_shadow_field_diffs_total` and
  `feed_go_shadow_response_total`, each with a `source` label, `shadow` for a Node sample and
  `serve-parity` for a replay. A query that sums by `feed_endpoint` (the recorded parity ratios)
  reads both; `source` splits them. The replay results are seeded at 0 per endpoint (`match`,
  `fields`, `membership`, `bad_request`; `order` except on `v1-models-id`; `match_empty` where an
  answer can be trivial, `v1-models-id`'s not-found answer included; `match_cached` on `v1-models-id`).
  The REST routes' replays (the model routes) are compared, not written to the eval
  capture (T2 is the tRPC routes' only, §19.6).

**Time skew runs the other way.** A shadow sample is computed by Go milliseconds AFTER Node answered;
a replay is computed by Node AFTER Go answered: the replay starts once the served answer is written,
and Node then runs its whole compute (session, gates, feed service, page query, hydration), so the
gap is Go's write plus Node's own latency, typically longer than shadow's. Within it a page can
legitimately move: a newly published post or image enters page 1 (`membership`), a reaction count
or metric hash changes (`stats.*` value diffs), a re-ranked feed reorders (`order`). The comparator
hides none of it. Read the replay's `membership` / `order` / `stats.*` categories against the same
categories under `source="shadow"` over the same window (the shadow sampler keeps running on the
fallbacks): a replay-only excess on busy first pages is the skew; one on later pages or on a field
that does not change with time is a difference to explain. Node's per-entity caches are warm for a
replay (Go wrote back, or Node fills them as it answers), so the replay cannot see the cold-cache
gap §7 describes either; that is the Go-first probe's (§7.1).

**Sizing the rate.** A replay costs Node one compute of the request, so the rate is a share of the
served volume Node answers again: 0.5% of a route's served requests is 0.5% extra Node load on that
procedure. A site-search replay also costs a second search-backend call (Node calls the backend again),
so the rate is that share of extra backend queries too (§18.6). Pick it so each route gets a few hundred compares per hour (the parity alert's guard is
100 per hour), and raise it on the route that falls short.

## 8. Flags the Node path reads, and what this service does with them

This service evaluates Flipt flags itself, among them `image-metrics-dedicated-clickhouse` and `generation-data-requires-login` (`internal/flipt`,
§3.1; a general Go Flipt client is a follow-up). Every other flag below is either irrelevant to the
DB path, mirrored by an env var, or makes the affected requests fall back while on.
The mirrors default to the fail-safe value (fall back) and must be set to the flag's real value.

| Flag | Node effect | Here |
|---|---|---|
| `image-index-feed` | feed-service pages (`getAllImagesIndex`) instead of the Postgres query; on in production | `FEED_GO_IMAGE_INDEX_FEED` (default on) + `FEED_SERVICE_URL`; both paths ported; on without a URL → fall back |
| `gallery-lazy-post-images` | post completion, then first 6 images per post + `imageCount`; on in production (enabled, 0% rollout: the no-match default is on) | `FEED_GO_LAZY_POST_IMAGES` (default on); ported on both page paths |
| `feed-service-degrade` | circuit breaker + last-good page when the feed fails | not mirrored: every failed feed call falls back here |
| `datapacket-read` | which replica the pages and the post counts read | not mirrored: this service reads its one replica (§3) |
| `creator-promotions` | sponsored post on page 1 of a model-version gallery | `FEED_GO_CREATOR_PROMOTIONS` names the flag's audience: `false` (off for everyone), `mods-testers` (the flag's rule as of 2026-11-14: off signed out, on for moderators, unknown for other signed-in users, who may be on a user-id list feed-go does not hold, and for a banned user's session, which Node still evaluates the flag for), `everyone`, or `true` / unset (fail-safe: unknown for everyone). Where the value is known the sponsored post is ported; where it is unknown, a page that would carry one falls back (`sponsored-post`) and a page that would not is served (the flag cannot change it) |
| `image-resource-use-write` | model-gallery queries read the primary | not mirrored: off in production; the replica is used |
| `image-feed-shared-users` | one `user` object per creator on the wire | decoded value unchanged; nothing to do |
| event decoration flags (flag `birthday-2026` for event `birthday2026`, …) | which event hats are visible to which viewer: `getVisibleDecorationEvents` asks the event engine and the event's Flipt flag per viewer (signed out: the flag's base; signed in: the flag for that user; a moderator session: always on) | `FEED_GO_DECORATION_EVENTS`: comma-separated event names (the event's `name`, e.g. `birthday2026`, not its flag key) whose hats Node shows to **every** viewer now, i.e. the event has started and its flag's base is on. It must name each such event: left empty while one is live, every image wearing that hat is `null` here and an object in Node (`items.*.images.*.eventDecoration` `type` diffs). After the event ends the hats stay visible (`canWearEventDecorations` includes `ended`), so the value does not change at the end date. Base off (the kill switch) → remove the event; then moderators and testers still see hats in Node and not here (a parity gap, §9) |
| `use-model-version-cache-for-images` | `image.getInfinite` only: a `prioritizedUserIds` request on the Postgres path takes its ids from `imagesForModelVersionsCache` and is re-sorted into that cache's order; off in production (enabled: false, no rollout) | `FEED_GO_PRIORITIZED_VERSION_CACHE` (default off): on, those requests fall back (`prioritized-version-cache`); off, the SQL branch is ported (§14.2) |
| `frame-cache-negative` | whether the image frame cache's notFound markers are live (read as "no frame", written for an hour on a miss) | `FEED_GO_FRAME_CACHE_NEGATIVE` (default off, as Node reads a flag it cannot evaluate): off, a marker is a miss (looked up, §3.1) and none is written, as in Node |
| `image-metrics-dedicated-clickhouse` | the image MetricService reads a dedicated ClickHouse for entity metrics instead of the shared one | read from Flipt (not mirrored): every 5 s in the background; on with `CLICKHOUSE_METRICS_*` set, the metric-hash populate reads the dedicated reader (§3.1) |
| `generation-data-requires-login` | `generationDataRequiresLogin`: a signed-out viewer is refused an image's generation data. `image.getInfinite` drops `include: 'metaSelect'` for a signed-out viewer (`imageFeedInputForViewer`); `/api/v1/images?withMeta=true` keeps `meta` and is counted against `checkPublicApiRateLimit`'s `images-meta` family (30 a minute per address signed out, 120 per user) | read from Flipt (not mirrored): every 5 s in the background, once per host color, as Node evaluates it signed out (entity `anonymous`, `isLoggedIn` false, `domain` = `getRequestBoardDomainColor` of the Host, none for a host with a port, `deploymentId`; `server.GenerationDataContext`). On for the request's color: a signed-out `image.getInfinite` is computed without `metaSelect`; a served signed-out `withMeta=true` has its window read before the page (no usable `cf-connecting-ip`: `v1-images-meta-rate-ip`; already full: `v1-images-meta-rate-limited`, nothing computed) and is counted on Node's own window keys on the cache cluster once its answer is written (`chargeV1Meta`); past the ceiling the charge is taken back and the request handed back (Node counts it and answers the 429). Node evaluates the flag as the user for a signed-in or keyed caller (and a banned session on the tRPC route): while the anonymous answer is on or unknown, those requests are handed back (`generation-data-viewer`). With `FEED_GO_V1_IMAGES_SERVE_META_VIEWER` a signed-in or keyed `withMeta=true` is decided on the flag read per viewer instead (`fliptuser.UserFlag`: entity the user id, `buildFliptContext(user, host)` with `domain`): off or not in Flipt, served uncounted; on, counted on `user:<id>` as above; a failed read, a session targeting property of a type Node's session does not carry, or a moderator on a credential short of the full scope (applySessionScope may withhold `isModerator`) is still `generation-data-viewer`. With `FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED` a window past its ceiling is answered Node's 429 here instead of `v1-images-meta-rate-limited`. Never read, or its last good read older than `flipt.DefaultMaxStale`: a signed-out request is handed back (`generation-data-flag`). Every such reason is seeded at 0 (`flagStateFallbackReasons`). Known off, or no `FLIPT_URL`: unchanged |
| `kysely-image-reactions`, `image-metrics-swr`, cache L1 switches | same results by another route | nothing to do |

## 9. Not at parity (yet)

Each item is either a fallback (correct, just not served here) or a known divergence the comparator
will show.

**Fallbacks (correct, not served):**
- every input shape in the right-hand column of the §2 table;
- a sponsored post for a viewer whose `creator-promotions` value is unknown (§8), a version with two or
  more live runs at once (Node rotates them at random per request), a failed promotion lookup, and a
  run payload whose `endsAt` is not an ISO timestamp or a host gallery level that is not a number;
- feed-service failures and non-200 answers, a hydrate that empties a page, and the cursors Node
  answers with a 400 (§3);
- a failed miss computation (§3.1, `<reason>-failed`; for tag ids also a browsing gate this service
  cannot read when a row needs it), cache misses on metric hashes without a ClickHouse reader
  (`metrics-miss`), session users (auth hub fetch not ported), gallery settings (rebuild not ported);
- API keys other than those §4.2 serves, verified crawlers (but on `image.getInfinite`, §14.2), POST
  (`methodOverride`) requests;
- public requests from an origin the app's allow-list does not hold (reason `origin`, see §4).

**Matched behaviour worth knowing:** a page query that runs past the 20s statement timeout answers an
empty page, as Node does, rather than falling back (which would run the same slow query a second time
on Node). A metric hash holding only the `notFound` marker is a KNOWN image with zero counts
(`statsUnknown: false`): `getImageMetricsObject` gives every id whose hash exists an entry on both
its arms, so `toImageV2Stats` only reports `statsUnknown: true` when the ClickHouse read failed and
no hash was cached — a case this service falls back on (`metrics-miss` without a reader,
`metrics-miss-failed` when its own read fails) instead of answering.

**Divergences of the miss computations (§3.1):**
- with write-back off, the frame and event-decoration lookups read the replica; Node's read the
  primary. Within replica lag of an equip or unequip, Go can answer the previous state for that one
  request (nothing is cached). With write-back on they read the primary, as Node's do;
- with write-back off, a computed answer is reused in process for 10 s (§3.1, repeated misses): an
  equip, unequip or withhold within that window shows on this pod up to 10 s late, where Node, which
  reads its own fresh write or the lookup again, shows it at once. Concurrent requests for the same
  cold ids share one lookup, run under the first request's context (its cancellation fails the
  others' computation, which then falls back);
- a nested json member order in a written entry follows the jsonb text Postgres prints, as Prisma
  parses it for Node (the integration tests pin that order against a real Postgres); a cached record
  carried into a new entry (an event decoration's cosmetic `data`) keeps its cached order.

**Divergences the comparator will show:**
- `referentialEqualities` and opaque-object key order (not visible after decode; excluded by design);
- per-viewer event-decoration visibility: only while an event's flag base is OFF (a preview before
  launch, or the kill switch), when Node shows its hats to moderators and testers alone and this
  service, which does not evaluate Flipt, shows them to nobody. With the base on every viewer sees
  them in Node and the mirror (§8) matches. A Node pod whose Flipt client has not yet initialised
  evaluates every flag as off, so it shows hats to moderators only, while the mirror shows them to
  all; once initialised the client keeps evaluating from its last config if Flipt goes away;
- the session cookie roll: Node re-issues a session cookie older than a day; this service never sets
  cookies, so the next Node request rolls it instead;
- web-client response headers Node adds (`x-update-required`, site alerts, rate-limit headers) are not
  sent;
- the version→model lookup reads Postgres directly instead of the version-model cache (same answer,
  different staleness);
- the reviews query's tie order between two reviews with the same rating by one user (Postgres order
  is unspecified on both sides);
- `feedRequestCapture` (sampled ClickHouse logging of feed requests) is not ported — a side effect,
  not part of the answer.
- the feed service answers milliseconds after it answered Node: on a busy gallery the page can move
  between the two calls (`membership` / `order` diffs on Newest first pages).
- a model gallery with a `modelId` and no `modelVersionId` on the feed-service path is an empty page,
  as in Node (the mapper cannot express it); so are `generation`, `remixOfId`, `requiringMeta`,
  browsing level 0 and more than 100 excluded tags.
- `creator-promotions` is read from the `FEED_GO_CREATOR_PROMOTIONS` mirror, not Flipt: if the flag's
  rule changes (a widened segment, a new rollout) or a Node pod carries a `FEATURE_FLAG_*` override,
  the mirror must follow or sponsored posts diverge (`membership` diffs on page 1 of a promoted
  version). With Flipt down, Node's static fallback for this flag (`availability: ['mod']`) also
  answers on for moderators and off when signed out, so `mods-testers` still agrees.
- a run that ends, or a placement approved, between Node's lookup and this one (milliseconds apart).

## 10. Measurement plan — CPU per call, Go vs Node, same traffic

Shadow mode gives both sides the same requests. During it the Go process does nothing but handle
shadow samples, so its CPU per call is a plain ratio. Every series below carries `feed_endpoint`; add
`feed_endpoint="as-posts"` (or `"v1-images"`, §13, `"infinite"`, §14, or `"model-getall"`, §15) to each
selector to read one endpoint. The whole-process ratio cannot be split by endpoint (process CPU has no
label), so with more than one shadow on read the per-phase figure, which can. **That ratio is an UPPER
BOUND for serving:**
each shadow sample also costs work serving never does — receiving and decoding Node's envelope (up
to 32 MiB) and `shadow.Compare` parsing both answers and walking the two trees. That overhead is
in `process_cpu_seconds_total`, so a whole-process figure below Node's is conservative, and one near
Node's does not by itself show Go is no cheaper. The per-phase series below separate it out.

```promql
# Go: CPU seconds per computed answer (shadow), GC and runtime included.
sum(rate(process_cpu_seconds_total{job="feed-go"}[10m]))
  / sum(rate(feed_go_requests_total{mode="shadow",outcome="served"}[10m]))

# Share of samples Go answered itself (the rest fell back and cost almost nothing).
sum(rate(feed_go_requests_total{mode="shadow",outcome="served"}[10m]))
  / sum(rate(feed_go_requests_total{mode="shadow"}[10m]))

# What blocks serving more: fallback reasons by rate.
topk(10, sum by (reason) (rate(feed_go_fallback_total{mode="shadow"}[1h])))

# Match rate, and beside it what that denominator leaves out: the share of samples Go fell back on
# (`unsupported`) or cut at the request budget (`deadline`), with the reasons behind them.
sum by (feed_endpoint) (rate(feed_go_shadow_compare_total{result="match"}[1h]))
  / sum by (feed_endpoint) (rate(feed_go_shadow_compare_total{result=~"match|fields|order|membership"}[1h]))
sum by (feed_endpoint, result) (rate(feed_go_shadow_compare_total{result=~"unsupported|deadline"}[1h]))
  / ignoring(result) group_left sum by (feed_endpoint) (rate(feed_go_shadow_compare_total[1h]))
topk(10, sum by (feed_endpoint, reason) (rate(feed_go_fallback_total{mode="shadow"}[1h])))
```

The numerators and denominators above exist at 0 from startup (`seedOutcomes` in
`internal/server/metrics.go`), so a new pod's first event is an increase `rate()` counts, not the
creation of a series at 1 that it misses: every `feed_go_requests_total` outcome and
`feed_go_shadow_compare_total` result a path can reach, per endpoint and mode, and the fallback
reasons every compute can end in (`deadline`, `canceled`, `panic`; serve's `error` and `bulkhead`).
Serving, the reasons a request alone decides (its method, region, user agent, credential form, path,
query or input: `RequestFallbackReasons`) are seeded too, per public route and only those that route
can produce (200 series): a comparison of fallback rates between a new process and an old one
subtracts them, and with `increase()` a series born inside the window loses its first event. The
other endpoint-specific fallback reasons and `feed_go_errors_total` (its `class` label is a set of
about 70) stay lazy.

### 10.1 Compute-only CPU: the per-phase series

Each shadow sample runs three phases, each recorded with `{phase, outcome}`:

| phase | covers | outcomes | serving pays it? |
|---|---|---|---|
| `decode` | reading the posted body and parsing the `ShadowRequest` (Node's envelope included) | `ok`, `bad_request` | no |
| `compute` | `compute`: auth, the page, hydration, `superjson.Serialize` — the answer serving returns | `served`, `fallback`, `error` | yes |
| `compare` | `shadow.Compare` (parses both envelopes, walks both trees) + `Classify` | `ok`, `bad_request` | no |

Series:

- `feed_go_shadow_phase_seconds` — wall time of every phase (histogram).
- `feed_go_shadow_phase_cpu_seconds_total` — **process** CPU (`getrusage(RUSAGE_SELF)`, user+system)
  consumed between the phase's start and end, added only when the phase was **solo**: it was the only
  shadow sample holding a queue slot when it started, no Go-first probe (§7.1) held one, and no
  sample or probe was admitted before it ended. (A probe of a request usually runs while that
  request's shadow sample is on its way, so with probes on, coverage drops.)
- `feed_go_shadow_phase_solo_total` — how many phases were counted in the CPU series (its denominator).
- `feed_go_shadow_phase_solo_wall_seconds_total` — the wall time of those same solo phases, to compare
  with the mean over every phase (the length-bias check below).

**Method, and why.** Go has no faithful per-request CPU clock: a request's work runs on several
goroutines (the hydration lookups run in parallel) that migrate across OS threads, so a thread CPU
clock misses work and a goroutine cannot be pinned without changing the program. Process CPU deltas
are exact when only one request is running, and a pod taking sampled shadow requests at a low rate
is in that regime almost all the time. So the CPU series counts only phases
no other sample overlapped, and `solo_total` says how many that was. Wall time is NOT a CPU proxy for
`compute`: it is mostly waiting on Redis, Postgres and the feed service, so apportioning process CPU by
wall-time share overstates compute; use the wall histogram for latency and as a sanity check only.

```promql
# Go CPU per SERVED call, compute only (the go/no-go figure), per endpoint.
sum by (feed_endpoint) (rate(feed_go_shadow_phase_cpu_seconds_total{phase="compute",outcome="served"}[1h]))
  / sum by (feed_endpoint) (rate(feed_go_shadow_phase_solo_total{phase="compute",outcome="served"}[1h]))

# Coverage: share of served computes that were solo (low share = the per-phase figure is a sample).
sum(rate(feed_go_shadow_phase_solo_total{phase="compute",outcome="served"}[1h]))
  / sum(rate(feed_go_shadow_phase_seconds_count{phase="compute",outcome="served"}[1h]))

# Length bias: mean wall of the solo computes over the mean wall of all of them. Near 1 = the solo
# phases are representative; below 1 = long computes are being excluded (see Limits).
(sum(rate(feed_go_shadow_phase_solo_wall_seconds_total{phase="compute",outcome="served"}[1h]))
  / sum(rate(feed_go_shadow_phase_solo_total{phase="compute",outcome="served"}[1h])))
/ (sum(rate(feed_go_shadow_phase_seconds_sum{phase="compute",outcome="served"}[1h]))
  / sum(rate(feed_go_shadow_phase_seconds_count{phase="compute",outcome="served"}[1h])))

# Shadow overhead per sample (what the whole-process ratio above over-counts).
sum by (phase) (rate(feed_go_shadow_phase_cpu_seconds_total{phase=~"decode|compare"}[1h]))
  / sum by (phase) (rate(feed_go_shadow_phase_solo_total{phase=~"decode|compare"}[1h]))

# Cross-check: CPU the phases do not account for (idle runtime, GC not inside a phase, scrapes,
# fallback samples). Should be small next to the phase CPU when coverage is high.
sum(rate(process_cpu_seconds_total{job="feed-go"}[1h]))
  - sum(rate(feed_go_shadow_phase_cpu_seconds_total[1h]))
```

**Limits.**

- *Background runtime work is attributed to whichever phase it lands in.* The GC runs concurrently:
  the collection of `compute`'s garbage may run during `compare` (which allocates heavily and so tends
  to trigger it) or after the sample, and a collection of an EARLIER sample's garbage (its decode and
  compare included) may run during this sample's `compute`. The direction of the net error is therefore
  not known from these series: a profile decides it. Bound it with the unaccounted-CPU cross-check, and with the Go GC
  series (`go_gc_*`) from the runtime collector; under real serving load the GC share is better read
  from a profile (below) than from these series.
- *Solo only.* Overlapping samples are excluded, not apportioned; if coverage is low (raised sample
  rate, a burst), the figure is a sample of the quiet periods, which can differ from loaded behaviour
  (less cache contention, no scheduler pressure).
- *Length bias.* A phase is excluded when another sample is admitted before it ends, and a longer
  phase is more likely to have that happen, so the solo phases lean short. Where a compute's CPU grows
  with its wall time (cache misses, large hydrations), the compute-only figure then reads LOW, which
  favours Go. The bias shrinks as coverage approaches 1; the length-bias query above measures it
  directly, and coverage alone does not.
- *Shadow-only process.* The method assumes the process runs nothing but shadow samples. The solo
  check sees only shadow samples, so in a deployment that also serves the public route (or proxies
  fallbacks) on the same process, that traffic's CPU lands in whichever phase it overlaps and the
  figure reads HIGH. Read it only from a shadow-only deployment.
- *Not covered:* building the synthetic request, the goroutine hand-off, and on the serving path the
  response write (`trpc.WriteResult`) and the reverse-proxy cost of a fallback. All are small next to
  `compute`; a fallback's proxy cost is Node's request, read on Node's side.
- A Prometheus scrape that lands inside a phase is charged to it (one scrape per interval, small).
- Off unix there is no process CPU clock: only the wall histogram is recorded.

### 10.2 CPU profile

With `FEED_GO_PPROF=true` the internal listener (the `FEED_GO_INTERNAL_ADDR` port, never the public
one) serves `net/http/pprof` under `/debug/pprof/`. Off by default; turning it on is an env change
and a restart. Anything the network allows to reach the internal port can then pull profiles, and a
`profile`/`trace` request holds its connection for the `seconds` it asks for (net/http/pprof moves its
own write deadline past the capture, so the internal listener's 30 s write timeout does not cut it),
so enable it for a profiling session and turn it off after. Pull a profile through
a port-forward to the pod's internal port:

```bash
go tool pprof -http=: 'http://localhost:9090/debug/pprof/profile?seconds=60'
```

**Heap-threshold dump.** `FEED_GO_HEAP_DUMP` (default off) and `FEED_GO_HEAP_DUMP_THRESHOLD_MIB`
(default 250) arm an in-process watcher (`internal/heapdump`): when the live heap after a GC is above
the threshold it keeps one heap profile (and a goroutine profile) in memory, captured after the next
GC cycle so the profile is the triggering cycle's heap (the runtime publishes it one cycle late), at
most once an hour,
served on the internal listener only at `/debug/heapdump/latest` and logged once per dump (base64
when it fits a 192 KiB cap). It exists for transient spikes a hand-pulled profile misses; the read
procedure is the README's "Heap-threshold dump". Off, nothing is started, registered or mounted.
Turning it on is an env change and a restart, like `FEED_GO_PPROF`, and it is independent of it.

A profile is the authority on where compute's CPU goes (including the GC share), and checks the
phase series: `compute` frames (`server.(*Server).compute` and below) against `shadow.Compare` and the
`ShadowHandler` body decode.

Node's side is the per-procedure CPU attribution already used to rank tRPC procedures (the same
measurement that identified this one), read over the same window for
`image.getImagesAsPostsInfinite`. To compare like with like:

- read Go's ratio only over answered requests. A fallback is NOT free for Go: one raised before the
  query (input shape, bearer token, origin) is cheap, but one raised during hydration (a tag-id,
  session or gallery miss, or a failed miss computation) comes after the page query and
  the parallel lookups, and in the post loop after earlier pages. That CPU lands in the numerator with
  no served request in the denominator, so it is a second reason Go's figure is an upper bound; read
  the fallback-reason rate beside it;
- run both reads over the same windows and compare medians across several windows, not one;
- note what Go does **not** pay yet: cache write-back (off by default), auth-hub fetches, ClickHouse
  populates of metric hashes while no reader is configured, and model.getAll's cache misses — misses Node pays and Go falls back
  on — while Go now pays the miss computations of §3.1; `feed_go_cache_miss_total{cache,result}`
  counts them. In shadow the misses look rare because Node filled the keys moments before the sample
  was computed (§3), so their frequency is not measured here; a serving estimate must add them from
  a Go-first miss measurement;
- add the extra Redis and Postgres reads Go makes in shadow mode to the cost side when the sample
  rate is raised (shadowing doubles the read work for sampled requests, and on the feed-service path
  each sample is one more feed-service call per page and per completion batch).

The decision input is the ratio of the two CPU-per-call figures, on the same requests, at parity.
For Go, read the compute-only figure (§10.1) as the serving estimate, with its coverage beside it,
and the whole-process figure (above) as the upper bound that includes the shadow decode and compare.

### 10.3 Traces, exemplars and fallback logs

Tracing, exemplars and the fallback lines are off until the deployment sets the variables below.
**What does change on merge** is the compute-error and proxy-error log lines (`feed compute failed;
falling back`, `shadow compute failed`, `go-first probe failed`, `fallback proxy: the Node app did not
answer`): they log the error's class and Go type instead of its text, at most
`FEED_GO_ERROR_LOG_PER_MIN` (default 60) per key per minute, and a new counter,
`feed_go_errors_total{feed_endpoint, mode, class}`, counts every one of them.

**Tracing** (`internal/tracing`) mirrors the Node app's setup (`src/instrumentation.node.ts`), so one
configuration drives both and a trace continues browser → feed-go → Node on the public routes:

| Variable | Meaning |
|---|---|
| `FEED_GO_OTEL_ENABLED` | `true` turns tracing on (with an endpoint). feed-go's own switch, not the app's `OTEL_ENABLED`: feed-go's environment includes the shared app config, and a switch read from there would turn tracing on with no change to feed-go's deployment. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The collector's base URL, as Node's: spans go to `<it>/v1/traces`, OTLP over HTTP/protobuf (Node's `exporter-trace-otlp-proto`). The standard `OTEL_EXPORTER_OTLP_*` headers/timeout variables apply. |
| `OTEL_SERVICE_NAME` | `service.name` (default `feed-go`). Set it EXPLICITLY on the feed-go deployment (`feed-go`) when turning tracing on: the shared app config in feed-go's environment could carry Node's, and would then label feed-go's spans as Node's. Node's `SERVICE_NAME` fallback is not read, for the same reason. |
| `OTEL_TRACES_SAMPLE_RATIO` | Head-sampling ratio, Node's rule: a number in [0, 1], else 0.1. |

- *Sampling* is Node's `buildHeadSampling`: ParentBased over a trace-id ratio, the ratio applied to
  remote SAMPLED parents too (a `-01` traceparent alone does not force sampling), a remote unsampled
  parent dropped, a local parent inherited. The ratio caps sampling for honest callers only: the
  decision is a function of the trace id, so a caller who picks a trace id whose words XOR low is
  sampled every time — the same as Node's `buildHeadSampling` (parity, not a defence). The ratio sampler is a port of the JS
  `TraceIdRatioBasedSampler` (`tracing.NodeRatio`: the trace id's four 32-bit words XORed, kept below
  `floor(ratio × 0xffffffff)`), NOT the Go SDK's `TraceIDRatioBased`, which reads the low 8 bytes and
  so keeps a different subset for the same ratio: with it, a trace Node kept would continue in
  feed-go only at random (its test pins decisions taken from the JS sampler itself).
- *Spans.* One server span per request, named `<mode> <feed_endpoint>` (`serve as-posts`,
  `shadow model-getall`, `probe infinite`), a child of the caller's `traceparent` when there is one
  (W3C trace context + baggage, Node's default propagators). On the public `:8080` routes that is the
  browser's (the Faro frontend sends it same-origin) or an edge's: the go-arm path, where feed-go
  serves and the Node app sees only the fallbacks. Attributes: `feed_endpoint`, `feed_go.mode`,
  `feed_go.outcome` (the `outcome` / shadow result labels), `feed_go.fallback.reason`,
  `feed_go.shadow.result`; a fallback adds a `fallback` event (reason, safe detail), an error an
  `error` event (class, type) and the error status. Children: one per pgx query (`pgx SELECT`:
  operation and a hash of the SQL text, never a bind value or the text), one per Redis command or
  pipeline (`redis get`, `redis pipeline`: the command name and count, never a key or argument), one
  per ClickHouse read of the metric-hash misses (`clickhouse query`, `internal/chread` through
  `tracing.ClickHouseTracer`: the operation keyword and the rows returned, never the SQL, not even a
  hash of it since the read inlines its ids, nor the request URL, which carries the query; a refused
  slot, a timeout or a ClickHouse exception is the error status, its class, and `error.type`), the
  waits on work the request did not start (`internal/hydrate`, `MissCompute.Tracer`): `miss lookup
  join`, on a request that joins another request's in-flight miss lookup (the lookup's own spans sit
  under the request that runs it), from reaching the flight to its answer, with `feed_go.miss.cache`
  and `feed_go.miss.shared=true` (an answer kept in the few-second in-process memo is a map read and
  gets none), and `metrics lock wait`, the metrics lookup's whole wait on a populate lock another
  process holds (a Redis read every 100 ms up to `FEED_GO_METRICS_LOCK_WAIT_MS`, five by default), with `feed_go.metrics.wait.ids` (a count),
  `.polls` and `.outcome` (`filled`, `exhausted`, `ctx_done`, `read_error`; all but `filled` are the
  error status), never an id, a key or SQL; and
  the fallback proxy hop (`fallback-proxy <endpoint>`), whose context the proxy injects as the
  outbound `traceparent` so the Node request is its child. With tracing off the proxy passes the
  inbound `traceparent` through unchanged, as before.
- *The proxy hop carries feed-go's sampling decision to Node.* With tracing on, every proxied request
  carries feed-go's `traceparent` (sampled flag included), and Node's ParentBased sampler follows a
  remote parent: an unsampled one is dropped, a sampled one is re-checked against Node's own ratio.
  Node's traces of proxied requests are therefore capped at min(feed-go ratio, Node ratio). Set
  feed-go's `OTEL_TRACES_SAMPLE_RATIO` at or above Node's (normally equal; both default 0.1), or Node
  loses traces of the requests feed-go hands back. Those requests now arrive WITH a `traceparent`, so
  Node's root pre-sampling (`otel-root-presample`), which applies only to requests without one, does
  not apply to them. No span per row or per hydrated entity; the
  store spans start only under a recording (sampled) request span.
- *Shadow and probe spans* are independent roots: the Node samplers do not send a `traceparent` on
  their POSTs, so a sample is not linked to the Node request it describes (an inbound one would be
  honoured, as on the public routes). They end when the comparison (probe) does, after the 202.

**Exemplars.** `feed_go_request_duration_seconds` and `feed_go_shadow_phase_seconds` carry the trace
id (`trace_id`) as an exemplar on observations made under a SAMPLED span only. With tracing on,
`/metrics` answers a scrape that asks for OpenMetrics in that format (the only one with exemplars);
Prometheus stores them with exemplar storage enabled. An exemplar's trace id can dangle: the head
sampler keeps the trace, but the collector may still drop it before Tempo (tail sampling in Alloy),
so a linked trace is found only once the collector retains feed-go's sampled traces (an infra
follow-up, not in this PR).

**Logs** (`server.EventLog`, the JSON slog handler on stdout). One line per fallback (`msg`
`fallback`: `mode`, `endpoint`, `reason`, `detail` when safe, `trace_id`/`span_id` when the request has
a span), per compute error (`feed compute failed; falling back`, `shadow compute failed`,
`go-first probe failed`: `err_class`, `err_type`) and per fallback-proxy error (`fallback proxy: the
Node app did not answer`, Warn for `upstream`, Debug for `canceled`). Each is rate-limited per (kind,
mode, endpoint, reason) by a token bucket; a line carries `suppressed` (lines that key dropped since
its last). No line is needed to see the rest: `feed_go_fallback_total` counts every fallback and
`feed_go_errors_total{feed_endpoint, mode, class}` (mode `serve` | `shadow` | `probe` | `proxy`) every
error, rate-limited or not.

| Variable | Meaning |
|---|---|
| `FEED_GO_FALLBACK_LOG_PER_MIN` | Fallback lines per key per minute (default 0: none). |
| `FEED_GO_ERROR_LOG_PER_MIN` | Error lines per key per minute (default 60). |
| `FEED_GO_CACHE_WRITE_LOG_PER_MIN` | `cache write` lines per (cache, result) per minute (default 0: none; §3.1). These carry the key and id written, never the value. |

*What is logged.* Never an error's text, the request input, a cookie, a token or an id. A fallback's
`Detail` (its `Error()` text) is never logged; its loggable detail (`fallback.SafeDetail`) is opt-in
at the call site: `fallback.Safef` (counts, status codes, the budget, a type name), `fallback.NewfSafe`
(a fixed field name, or an input key name / enum value through `fallback.Token`, a charset and
length filter — anything outside `[A-Za-z0-9_.-]` becomes `?`, cut to 64 bytes — that does NOT scrub
free text: `a.b@x.com` logs as `a.b?x.com`, so it is used for key names and enum values only), and `fallback.Wrap` (the error's class). `fallback.Newf` details — cursors, ids, user
values, sponsored data — log nothing but the reason.

*Error class* (`fallback.Class`, closed set `fallback.ErrorClasses`, also the counter's `class`
label): unwrapped to the most specific sentinel or kind, never text or values — `deadline`,
`canceled`; `pg_no_rows`, `pg_connect`, `pg_<SQLSTATE class>` (the two-character class only, e.g.
`pg_22` data exception, `pg_40` rollback, `pg_53` insufficient resources, `pg_57` operator
intervention; one of Postgres' classes), `pg_other`; `redis_nil`, `redis_pool_timeout`,
`redis_closed`, `redis_reply`; `timeout`, `conn_refused`, `conn_reset`, `dns`, `net_dial`, `net_read`,
`net_write`, `net_other`; `clickhouse_busy`, `http_4xx`, `http_5xx`, `http_other` (an upstream status);
`eof`, `json`, `other`. The `shadow diff` line is unchanged (paths
only), plus the trace ids.

*Overhead* (an estimate from what runs, not a measurement; the benchmarks do not cover the request
path). Off: a nil check per request. On, unsampled (1 − ratio of requests): the traceparent parse, a
non-recording span, one extra request copy (`WithContext`) and, on a fallback, the proxy hop's span —
a handful of small allocations, single-digit µs; the store hooks then cost one context lookup per
query or command. On, sampled: one recording span per request plus one per pgx query and per Redis
command or pipeline (a pipeline is one span), each built in a few µs and exported in batches off the
request path. Read the real figure from the phase CPU series (§10.1) before and after turning it on.

## 11. Deploy prerequisites (infrastructure repo, later)

None of this is in this PR.

- **Image build:** a release tag prefix (e.g. `feed-go-v`) built by the tag-webhook pipeline. Unlike
  the Node apps, the build context is `apps/feed-go/` (a self-contained Go module, see `Dockerfile`).
  `scripts/release-app.mjs` reads the version from a `package.json`; this app has none, so it needs a
  small variant (a `VERSION` file, or a version-only `package.json` plus its lockfile importer) before
  a release can be cut. Both Dockerfile base images are already pinned by digest.
- **Workload:** a Deployment on the same pool class as the Node API pods it is compared with, two
  container ports (public 8080, internal 9090), liveness on `:9090/healthz`, readiness on `:9090/readyz` (fails from SIGTERM on; §6.1 Shutdown).
- **Services:** an internal Service for 9090 (metrics scrape + shadow posts from the Node pods); a
  public route for 8080 only when serving starts.
- **Secrets / env:** the replica URL, both Redis URLs (plus `REDIS_SYS_SENTINELS` /
  `REDIS_SYS_SENTINEL_NAME`, the same values the Node pools carry, §3), the auth issuer + JWKS URI,
  `CIVITAI_MODERATION_USER_ID` (§4), `TRPC_ORIGINS` + `NEXTAUTH_URL` (the origin allow-list, serving), the
  `SERVER_DOMAIN_*` hosts, `REGION_RESTRICTION_CONFIG`, `REGION_BLOCK_CONFIG` whenever the Node pools set
  it (§6.2; unset, both use the same generated default), `IMAGE_QUERY_CACHING`, the flag mirrors, and
  `FEED_SERVICE_URL` (the same value as the Node pools) with `FEED_GO_IMAGE_INDEX_FEED` /
  `FEED_GO_LAZY_POST_IMAGES` at the flags' values, and `FEED_GO_FALLBACK_URL` (the in-cluster Node
  service) once serving. `FEED_GO_FRAME_CACHE_NEGATIVE` mirrors a live flag: the deployment must set
  it to `frame-cache-negative`'s production value (and change it when the flag changes), or frame
  markers are read and written differently from Node (§8). `FEED_GO_CACHE_WRITEBACK` stays empty (no
  cache written) until the operator decides, then lists caches one at a time; listing a cache whose
  lookup reads the primary also needs `DATABASE_URL` (§3.1). The metric-hash
  misses need `FEED_GO_CLICKHOUSE_HOST`, `FEED_GO_CLICKHOUSE_USERNAME`, `FEED_GO_CLICKHOUSE_PASSWORD`
  (§3.1): a dedicated SELECT-only login on what the populate reads, in feed-go's own Secret. The
  app's `CLICKHOUSE_*` keys reach feed-go through the shared app config but are ignored, so until
  that Secret exists the misses fall back (`metrics-miss`).
- **API keys are a separate operator decision.** Turning `FEED_GO_BEARER_AUTH` on (§4.2) requires giving
  feed-go `NEXTAUTH_SECRET`, the salt of the API-key hash. Node also uses that same secret for other
  signed tokens, so with it feed-go holds a credential well beyond what key lookups need. Enabling the
  switch therefore needs its own decision, not just a default deployment step. It also needs
  `ORCHESTRATOR_SERVICE_TOKEN` at the app's value. Until both are provided, leave the switch off: every
  API credential then falls back.
- **Network:** Node pods → feed-go `:9090` (shadow); feed-go → replica, both Redis (and the system
  Redis Sentinels), the JWKS endpoint, the image feed service, the primary (only with a primary-reading cache written back),
  ClickHouse's HTTP endpoint (only with a reader configured), and (serving) the Node service.
- **Monitoring:** a scrape of `:9090/metrics`; a dashboard of §10's queries and the shadow results.
- **Flags:** the Node-side shadow sample percentage, and later the client transport flag. Created OFF.

## 12. Remaining work to serve real traffic

Honest estimate, in order:

1. **Shadow wiring** — the Node-side sampler (companion PR) and the deployment (§11). Small; a few
   days including review.
2. **Burn down parity** — read the comparator for a week, fix the categories it surfaces. Unknown size
   by nature; expect several rounds. The SQL and hydration are ported line by line, but nothing has
   run against production data yet.
3. **Cut fallbacks that matter by volume** — in fallback-rate order (pinned and sponsored posts were
   ported on 2026-11-14; the user-cosmetics, frame and event-decoration miss paths on
   2026-11-15, the tag-ids, model-frame and model-decoration ones after, and the metric-hash
   ClickHouse populate, §3.1). The populate stays off in a deployment until feed-go has its own
   SELECT-only ClickHouse login in its own Secret (`FEED_GO_CLICKHOUSE_*`); the app's read-write
   `CLICKHOUSE_*` keys it already receives through the shared app config are ignored by design.
4. **Flags** — a Flipt evaluation client so the env mirrors go away (a few days).
5. **Serving** — the client transport flag PR, a small cohort, then ramp while watching error rate,
   latency and the Node-side CPU drop. A week of ramp. The per-pod concurrency cap is in place
   (§6.1, `FEED_GO_MAX_IN_FLIGHT`, by default the replica pool's ceiling); during the ramp, read its
   `bulkhead` fallback rate against `feed_go_serve_in_flight`, and raise `FEED_GO_DB_MAX_CONNS` (the
   cap follows it) rather than the cap alone.

So roughly three to five weeks of focused work from merge to serving a meaningful share — most of it
in step 2, which only production traffic can size. The CPU-per-call answer itself arrives earlier:
step 1 plus a few days of shadow traffic.

## 13. `GET /api/v1/images` (REST, shadow; served only behind `FEED_GO_SERVE_V1_IMAGES`, default off)

The public images API: `src/pages/api/v1/images/index.ts` (`handleImagesRequest`) →
`runImageSearch` (`src/server/services/image-search.service.ts`) → `getImagesFromFeedServiceForRest`
(`image.service.ts`). Ported in `internal/feed/v1query.go` (the query) and `v1images.go` (the rest);
compared at `POST /internal/shadow/api/v1/images`. The public route exists but computes nothing unless
`FEED_GO_SERVE_V1_IMAGES` is on (§13.8).

### 13.1 What the Node path does

1. **Query.** `imagesEndpointSchema` over Next's `req.query`: `limit` 0–200 (default 100), `page`,
   `postId`, `modelId`, `modelVersionId`, `imageId`, `ids`, `username`, `userId`, `period`, `sort`
   (default Most Reactions), `nsfw` (a deprecated level name or a boolean), `browsingLevel`, `tags`,
   `cursor` (always a string here), `type`, `baseModels`, `withMeta`, `requiringMeta`, `flatMeta`,
   `withTags`.
2. **Viewer.** `getApiAuthSession(whenBanned: 'anonymous')`: a session cookie or an API key; a banned
   user is no user at all. The viewer only reaches the query (POI / minor / tag carve-outs, the
   `viewerId` POI exemption on the feed, moderators skipping the visibility clauses).
3. **Paging guard.** `page * limit > 1000` without a cursor is a 429.
4. **Level.** `browsingLevel ?? nsfw ?? PG`; a restricted region is clamped to PG|PG-13. No domain cap
   (this route does not read the host).
5. **Gallery gates** (a `modelId`, `modelVersionId` or `postId`): the models the request selects by
   (`resolveImageModelIds`: the named model, the version's model, the post's version's model) —
   a taken-down one empties the page for everyone, its owner and moderators included; a minor or
   SFW-only one intersects the level with its held gallery level (empty → empty page). A version or
   post that cannot be found empties the page. The empty answer is `{ items: [], metadata: {} }`.
6. **Routing.** `ids`, `imageId`, or a `modelId` without a version take the legacy Postgres path
   (`getAllImages`, §13.2.1); everything else asks the image feed service (`route: 'rest'`): the browsing
   addons resolved at the level (a `userId` naming the viewer keeps its tag exclusions off), a
   `username` resolved to its id, `mapSearchInputToFeedQuery(input, 'primary', 'rest')` (a `postId`
   is served in the requested sort on this caller), then the feed's ids hydrated with
   `feedHydrateQuery` (no model scope, paging or period; `disablePoi`, `disableMinor` always on;
   `include: ['tagIds', 'profilePictures']` plus `includeBaseModel`). The answer's `createdAt` is the
   row's `sortAt`.
7. **Shaping.** Per image: `getEdgeUrl(url, { original: true, type })`, the deprecated `nsfwLevel` name,
   `browsingLevel` (the image level, raised to a video thumbnail's), a public video still
   (`getPublicVideoThumbnail`: the custom thumbnail when its level is allowed, else a transcoded
   frame, skipped past the first seconds of a long video), six counts from the metric hashes,
   `username` (a cached numeric name as a string), `baseModel` (the checkpoint resource's raw
   `baseModel`, else null: `getBaseModelFromResources` as image.service.ts imports it, from
   `src/server/redis/caches.ts`, not the same-named ecosystem-group helper in
   `generation.constants.ts`) and
   `modelVersionIds` (the detected resources), and `meta`: null without `withMeta`; with it, the
   image's entry of `imageMetaCache` (`{id, meta}`, its `meta` null when the image hides it), flat
   when `flatMeta` says so and, when it is absent, flat on the feed path and wrapped as `{ id, meta }`
   on the legacy path. Then `withoutHeldImages`: an image above its post's held model level is left
   out, whatever the request named.
8. **Body.** `res.json({ items, metadata })`, plain JSON (not superjson): `metadata` holds `nextCursor`
   (the feed's `feed:<a>:<b>`, `feed:hot:<a>:<b>` under Hot), `currentPage` / `pageSize` when paging, and `nextPage`, the request's
   own URL with `cursor` (or `page`) set, on `https://<host>` in production.

### 13.2 What is ported, and what falls back

| Area | Ported | Falls back (reason) |
|---|---|---|
| Query | every member above except those on the right, `ids` (the legacy path, §13.2.1), `imageId` and a `modelId` without a version (the legacy path too, each behind its own switch: `FEED_GO_V1_IMAGES_SERVE_IMAGE_ID`, `FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY`, default off), `withMeta` / `flatMeta`, `tags`, `baseModels` and `withTags=true` (each behind its own switch, §13.2.2: `FEED_GO_V1_IMAGES_SERVE_TAGS`, `FEED_GO_V1_IMAGES_SERVE_BASE_MODELS`, `FEED_GO_V1_IMAGES_SERVE_WITH_TAGS`, default off), Next's `req.query` parsing (repeated keys, `Object.keys` order for `nextPage`) | `imageId` with its switch off, and `imageId=0` with it on (`v1-image-id`: 0 is falsy to the routing, a present key to the feed mapper); a `modelId` without a version with its switch off (`v1-model-only`); `tags` (`v1-tags`), `baseModels` (`v1-base-models`), `withTags=true` (`v1-with-tags`), each with its switch off; with it on, a `tags` part that is not a plain decimal from 1 to 2^31-1 (still `v1-tags`: Node reads an empty part as 0, and takes fractions and negatives) and a `baseModels` part that is not a base model name (still `v1-base-models`: Node's 400); any value `Number()` would read differently from a plain integer (`v1-input-number`), an `ids` part that is not a plain decimal from 1 to 2^31-1, or more than 100 parts (`v1-input-ids`: hex, exponents and a `.0` read as integers there), a repeated schema key (`v1-input-duplicate`; a repeated `tags` / `ids` / `baseModels` is read as req.query's array with `FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS`, §6.3 for the 400s), a sort the feed does not have (`v1-sort`; `Random` / `Recently Added` reach the feed mapper with `FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS`, `v1-sort-legacy` on the legacy path), `userId=0` (`v1-user-zero`), a malformed escape (`v1-query-encoding`), a key outside the schema other than `token` (`input-unknown-key`, §5.1) |
| Viewer | signed out; session cookies (the same resolver as §4); a banned session as signed out | API keys / bearer tokens (`bearer-token`); the sampler does not send them at all (§13.4) |
| Gates | withheld, held level, unknown version / post; the per-post hold on every page | a gallery settings key Node would rebuild (`gallery-settings-miss`); a held model whose settings carry no level (`v1-held-level-unset`) |
| Pages | the feed's page, its cursor, the empty-page answers (`requiringMeta`, `limit=0`, an empty feed answer); the legacy page (§13.2.1) | a feed failure or a non-200 (`feed-unavailable`, `feed-status`), a refusal Node answers with a 400 (`feed-refused`, `v1-cursor`, `v1-page-limit`), a hydrate that errors or empties the page (`feed-hydrate-error`, `feed-hydrate-empty`: Node retries an empty one on another replica); on the legacy path a cursor that is not a positive integer (`v1-legacy-cursor`) and a query error (`v1-legacy-error`) |
| Hydration | basic users (cache, replica on a miss), thumbnails, metric hashes, image resources (cache; a miss computed from the replica while the Node lookup reads it too, §3.1), the hold's post→version and version→model caches (replica on a miss or past their TTL), a `username` on the replica; with `withMeta`, `imageMetaCache` (brotli-compressed values and plain ones, notFound markers; a miss computed from the replica with its lookup's query, §3.1, never written back) | a metric hash miss without a ClickHouse reader (`metrics-miss`; with one it is computed, §3.1), an image-resources miss Node would not answer from the replica (`image-resources-miss`: `image-resource-use-write` on or not known off, a lag-flagged image, a debounce marker or a failed read; `image-resources-miss-failed` for a failed query), a username the replica does not hold (`v1-username-miss`: Node reads the primary next; read there with `FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS`, §6.3); an image-meta miss without the miss computation (`image-meta-miss`) or one whose lookup failed (`image-meta-miss-failed`), a cached meta holding a value JSON.stringify writes as a Buffer (`image-meta-shape`) |
| Config | | no `FEED_SERVICE_URL` (`index-feed-unconfigured`), no `NEXT_PUBLIC_IMAGE_LOCATION` (`v1-image-location-unconfigured`) |

The endpoint publishes no cosmetics, frames, reactions or event decorations (and tags only with
`withTags`, §13.2.2), so this port does not read them, and their cache misses (a fallback on the gallery
procedure) cost nothing here.

### 13.2.2 `tags`, `baseModels`, `withTags`

Each behind its own switch (`feed.V1Ports`, default off; off, the request falls back with the reason it
had before its port), on the feed path and the legacy path alike:

- `tags` (commaDelimitedNumberArray) is stripped of the blocked browsing tags
  (enforceBlockedBrowsingTags, the same `system:blocked-browsing-tags` list image.getInfinite reads); a
  list made only of blocked tags is an empty page before any query (a feed cursor included). What is
  left is sent to the feed as `tags` and kept in the hydrate (getImagesFromFeedServiceForRest's
  `tags: input.tags`), and is the legacy query's tag clause.
- `baseModels` (commaDelimitedEnumArray over the base model names, read from the app's own schema
  projection: `inputschema` `itemEnums`) is sent to the feed and kept in the hydrate and the legacy
  query (the `ImageResourceNew` base-model clause).
- `withTags=true` reads `imageTagsCache` for the page (`hydrate.V1PageRequest.Tags`; a miss computed
  with the miss computation, else `image-tags-miss`) and publishes each image's tags as `{ id, name }`
  after `modelVersionIds`, `[]` for an image without tags. The viewer's votes are not read: only the id
  and name are published.

### 13.2.1 The legacy path (`ids`, `imageId`, a model without a version)

runImageSearch's `useLegacyMethod` sends three shapes to `getAllImages` instead of the feed: an `ids`
batch, a truthy `imageId`, and a truthy `modelId` without a truthy `modelVersionId`
(`feed.V1Input.Legacy`). `imageId` and the version-less model are served only with their switches on
(`FEED_GO_V1_IMAGES_SERVE_IMAGE_ID`, `FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY`, default off, mirrored in
`feed.V1Ports`; the shadow computes what the switches allow too); off, each falls back with the reason
it had before its port. What differs from an `ids` batch:

- `imageId` adds `i.id = <imageId>` after the post clauses, and makes the query personalized (never
  cached). It names no model, so no gallery gate runs for it (only `modelId`, `modelVersionId` and
  `postId` gate); the per-post hold drops the image afterwards if its post's model holds it.
- A model without a version reads `FROM "ImageResourceNew" irr … JOIN "ModelVersion" mv … WHERE
  mv."modelId" = <model>`, ordered by `irr."imageId"` (descending; `i."id"` ascending for Oldest),
  the cursor on that column. The join lists an image once per version of the model it used, so such an
  image is TWO items (or more) on Node's page, and on this one. The engagement sorts collapse to that
  order, as Node's are commented out. Its gallery gates (withheld, held level) run first, as for a
  version. The page is cached 10 minutes under the `images-model:<id>` bust tag in this service's own
  page cache (only with `IMAGE_QUERY_CACHING` on), as Node caches it in its own.
  **Cost.** Postgres plans Node's join by reading every resource row of the model's versions before
  it sorts and limits (the `ORDER BY … LIMIT` is not pushed into the per-version index scans), so
  that query's time grows with the model's whole gallery, not with the page. This service sends the
  same page read per version instead (`ImagesQuery.PerVersionTopN`, set by the legacy path only):
  `SELECT t.* FROM "ModelVersion" mv CROSS JOIN LATERAL (<the page query, scoped to irr."modelVersionId"
  = mv.id, ordered by irr."imageId", LIMIT skip + limit + 1>) t WHERE mv."modelId" = <model> ORDER
  BY t."cursorId" OFFSET <skip> LIMIT limit + 1`. Each version's slice is a newest-first (oldest-first
  for Oldest) scan of the `("modelVersionId", "imageId" DESC)` resource index that stops after its
  limit. It is the same page: a row of the page is among its own version's first skip + limit + 1 in
  the page's order (one resource row per image and version, the primary key), and an image two
  versions share is still one row per version, the rows identical (nothing per version is selected).
  Oldest's order and cursor are spelled `irr."imageId"`, the same value as `i."id"`, so the cursor
  bounds the index scan. `page` is at most 1000 / limit (`v1-page-limit`), so a slice reads at most
  1001 matching rows. Measured on a production replica (plain `EXPLAIN (ANALYZE, BUFFERS)`, PG level,
  limit 100, first page, cold then warm): from 59k to 21M resource rows, 31 ms-2.6 s cold and
  7-218 ms warm, where Node's join took 1.9-21 s or ran past 30 s on the largest three (cancelled; past
  Node's own statement timeout, which it answers with an empty page). A `page=10` request reads up
  to 1001 rows per version: up to 6 s cold and 0.7 s warm on the largest; a cursor page stays a
  first page's cost. The rows were byte-identical to Node's join on every model where it finished,
  pages with shared images included. Under `plan_cache_mode = force_generic_plan` (a `PREPARE`d
  statement, as pgx's statement cache can reach) the plan kept that index scan and the timings
  matched. That index lives on the production database but in no Prisma migration (the schema
  declares only `("modelVersionId")`); without it each slice reads and sorts its whole version, about
  the join's cost again, so check it before turning the switch on. Not measured: a filter that keeps
  few of a version's rows (`type`, `requiringMeta`, a sparse level) makes a slice scan deeper, up to
  its whole version, which is still no more rows than the join reads.
- `requiringMeta` reaches getAllImages on every legacy shape (the handler spreads it in `data`):
  `i."blockedFor" = 'AiNotVerified'` after the visibility gates (Node drops those gates for it on the
  red domain only, and this route passes no domain), so a signed-out page is empty and an owner sees
  only their own AiNotVerified-blocked images.

An `ids` batch is `getAllImages` itself, not the feed: the same page query as image.getInfinite's
Postgres arm (`ImagesQuery.Build`), with the batch as `i."id" = ANY(…)` and the request's period
(`createdAt` since the period's start), type, post, version, creator (`userId`, or a `username`
resolved on the replica), the browsing addons (here the session user, username included, decides
the own-feed carve-out), POI and minor always excluded, no cache unless a version scopes it. Its
order is getAllImages', never the request's: the id descending (ascending for Oldest, the resource
join's id with a version), a post's own media by index when `postId` comes without `modelId`; a
repeated or unknown id is simply absent. Paging: `page` is `OFFSET (page - 1) * limit` (a 429 past
1000 as on the feed path), a cursor is the inclusive keyset on the order's column. `LIMIT limit + 1`;
the look-ahead row is popped and its cursor column is `nextCursor` — a NUMBER here (the id, or a
post's index, which can be 0 or NULL; then `nextCursor` is `0` / `null` and there is no `nextPage`),
so `limit=0` reads one row and answers an empty page with a `nextCursor`. A page of only unselectable
levels is empty without a query, and so is a statement timeout (as Node answers it on this path). The
publish filter, shaping and the per-post hold are the feed path's, except that `createdAt` is the
image's own (the feed path publishes `sortAt`), and an empty page is an answer (no read rescue).

### 13.3 Flags and settings

| Flag / setting | Node effect | Here |
|---|---|---|
| (no flag) | the REST route always takes the feed service when `FEED_SERVICE_URL` is set (`feedPrimaryAvailable`); `image-index-feed` is not read on this route | `FEED_SERVICE_URL` |
| `datapacket-read` | which replica the hydrate reads, and whether an empty hydrate is retried on the other one | not mirrored: an empty hydrate falls back |
| `feed-service-degrade` | breaker + last good page on a feed failure | not mirrored: a failure falls back |
| `isProd` | `nextPage` on `https://<host>`, else `http://localhost:3000` | always the production form (the shadowed app is a production build) |
| `NEXT_PUBLIC_IMAGE_LOCATION` | the edge URL prefix | the same variable |

### 13.4 The Node sampler (flag `feed-go-shadow-v1-images`, default OFF)

`src/server/trpc/feed-go-shadow.ts` (`beginV1Images` / `captureV1Images`), wired in the route's
handler. Its own Flipt flag, so the REST route is enabled separately from the gallery procedure; it
shares `FEED_GO_SHADOW_URL`, the sample rate and the in-flight cap with `feed-go-shadow`, and has its
own per-second bucket of the same `FEED_GO_SHADOW_MAX_PER_SECOND` size, so REST traffic cannot spend
the gallery's tokens. The in-flight cap is shared, though: while feed-go is slow to answer, REST
samples hold slots and the gallery's are dropped as overload
(`civitai_app_feed_go_shadow_samples_total{outcome="dropped_overload",feed_endpoint="as-posts"}`). The sampling decision is made after the handler's cheap rejects (the 400 and
429) and its bulkhead slot, and the in-flight slot and the token are taken only once the handler has
answered 200, so a sample holds nothing while the handler runs. A sampled 200 keeps a reference to the
body the handler passes to `res.json`; after the handler, from `setImmediate` and never awaited, it
POSTs

```json
{ "input": "<the raw query string>", "path": "/api/v1/images",
  "headers": { "host": "…", "cookie": "<session cookies only>", "cf-ipcountry": "…", … },
  "node": { "items": […], "metadata": { … } } }
```

A request carrying an API credential (a bearer header or `?token=`) is never mirrored, only counted
(`skipped_credential`): `metadata.nextPage` repeats the request's query, `?token=` included, and this
service would fall back on it anyway. Outcomes are counted in
`civitai_app_feed_go_shadow_samples_total{outcome,feed_endpoint="v1-images"}`; the encode counters carry
`feed_endpoint` too.

### 13.5 Comparison

`shadow.CompareJSON`: the same structural walk as §7 (object key order ignored, array order kept,
numbers numerically), with no annotation step — a Date is its ISO string on both sides, and an
undefined member is absent on both (`JSON.stringify` drops it; this service's writer, `superjson.Plain`,
does the same). Categories stop at `meta` only: `metadata` is the paging object here, so
`metadata.nextCursor` / `metadata.nextPage` keep their keys. Results classify by `items[].id`
(images, not posts): `match`, `fields`, `order`, `membership`, `unsupported`, `deadline`, `go_error`.
This endpoint's samples are compared by `shadow.CompareV1Images`, which is `CompareJSON` with one
exception: `items.*.modelVersionIds` is compared as a multiset of numbers (sorted on both sides, then
walked by index, so a missing, extra or changed id is still a `fields` diff under
`items.*.modelVersionIds[.*]`). The ids are in the image-resources cache's order, which the endpoint
never promised; a miss each side computes for itself (this service never writes one back) came out
in different orders before both lookups carried the same `ORDER BY`, and does again whenever the two
sides run different releases of it. Every other path, `baseModel` included, keeps its exact compare.

### 13.6 Measurement: the go/no-go is for the ported subset

The shadow samples of both endpoints share one queue, so §10.1's solo-phase method covers both;
read it per endpoint.

**Trivial answers are kept apart.** An answer computed without loading any image — a withheld or
fully held gallery, `limit=0`, a shape the feed cannot express, a feed page with no ids — costs
almost nothing on either side and would pull CPU per call down and the match rate up. It is
recorded as compute outcome `served_empty` (not `served`) and, when it matches, as result
`match_empty` (not `match`); a trivial answer that differs is still counted as its diff.

**The go/no-go figure** is CPU per non-trivial served call on the ported subset, with the match rate
over the same calls:

```promql
sum(rate(feed_go_shadow_phase_cpu_seconds_total{feed_endpoint="v1-images",phase="compute",outcome="served"}[1h]))
  / sum(rate(feed_go_shadow_phase_solo_total{feed_endpoint="v1-images",phase="compute",outcome="served"}[1h]))

sum(rate(feed_go_shadow_compare_total{feed_endpoint="v1-images",result="match"}[1h]))
  / sum(rate(feed_go_shadow_compare_total{feed_endpoint="v1-images",result=~"match|fields|order|membership"}[1h]))

# What the match rate's denominator leaves out: fell back (`unsupported`) or cut at the budget
# (`deadline`), as shares of all v1 samples, and the reasons (`deadline` is one of them).
sum by (result) (rate(feed_go_shadow_compare_total{feed_endpoint="v1-images",result=~"unsupported|deadline"}[1h]))
  / ignoring(result) group_left sum(rate(feed_go_shadow_compare_total{feed_endpoint="v1-images"}[1h]))

topk(10, sum by (reason) (rate(feed_go_fallback_total{feed_endpoint="v1-images",mode="shadow"}[1h])))
```

**What share of the route that is.** The figure above says nothing about the requests the port
cannot take. Node counts every request of the route, sampled or not and whatever the flag, by shape
class in `civitai_app_feed_go_v1_shape_total{class}`: `ported` (a shape the port answers, `ids` and
`withMeta` included), the `unported_*` shapes it falls back on by construction (`imageId`,
`modelId_only`, `tags`, `baseModels`, `withTags`), `unported_unknownKey` (a query key outside
`imagesEndpointSchema` other than `token`, read from the raw query since zod strips it; §5.1),
`api_key`, and `non200`. The share of the route a Go service
could take is

```promql
sum(rate(civitai_app_feed_go_v1_shape_total{class="ported"}[1d]))
  / sum(rate(civitai_app_feed_go_v1_shape_total{class!="non200"}[1d]))
```

and is an upper bound: a `ported` request can still fall back on a cache miss or a feed failure
(the fallback-reason rate above). A saving read from the go/no-go figure applies to that share only.

Node's side is the route's own timer, `images_search_request_duration_seconds{route="api/v1/images"}` (wall time), and
the per-route CPU attribution over the same window.

**An emptied feed page** (`FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY`, default off). A feed page whose every id the hydrate filters out
is Node's `hydrate:empty`: it retries the read on its other replica (`hydrateWithReadRescue`), which
rescued none in production (`feed_hydrate_datapacket_rescue_total`: 0 of 116,145 in the 7 days to
2026-12-01), and answers answerWithoutFeed('rest'): `{ items: [], nextCursor }`, which the REST handler writes as any page (`metadata` with `nextCursor` and `nextPage`), the same object as the feed's own empty page. With the
switch on this route answers it so instead of the `feed-hydrate-empty` fallback (counted
`served_empty`). Every empty hydrate on the public feed routes also logs `empty_hydrate` (the request's
schema keys, never a value, and the feed's id count; 6 per endpoint per minute), to name the filter
that drops the rows.

### 13.7 Known divergences

- the hold caches: this service reads the post→version and version→model caches and, on a miss, its
  own replica (Node's lookups read theirs); a gallery-settings key is read, never rebuilt;
- the username lookup runs on this service's replica only (a miss falls back);
- `Object.keys` order of `req.query` is reproduced for `nextPage`; Next's parser and this one agree on
  plain `&`-separated `key=value` text (`+` as a space, percent-escapes), and a malformed escape
  falls back rather than guess;
- milliseconds between Node's feed call and this one: `membership` / `order` diffs on busy Newest
  pages, `stats.*` value diffs, as in §7;
- the legacy path reads this service's replica (Node: the DataPacket or the read replica by flag, the
  primary for a model or version scope while `image-resource-use-write` is on) and its own page cache
  (a model scope's page can differ from Node's for up to the 10 minutes either side caches it);
- `imageMetaCache`: an entry past its 4h TTL is served as it is (Node re-reads the row when it takes
  the refresh lock, which only matters when the meta changed since); a miss is read from the replica
  and not written back, so it stays a miss for the next reader until Node fills it.

### 13.8 Serving (`FEED_GO_SERVE_V1_IMAGES`, default off) and the response headers

**Route and switch.** With `FEED_GO_V1_IMAGES_FALLBACK_URL` set, the public listener routes exactly
`GET /api/v1/images` (no subtree: Node's pages under it are other routes) to `ServeV1ImagesHTTP`
(`internal/server/v1images_serve.go`); unset, the path is not mounted. That URL is the route's ONE
upstream (the same proxy as the model routes'), REQUIRED and never defaulted: `FEED_GO_V1_FALLBACK_URL`
(the model routes', §16.8) is never used for it, since the Node pool answering the rest of `/api/v1`
need not be the one answering this, the heaviest REST route, and a fallback must land where Node
answers the route today. With `FEED_GO_SERVE_V1_IMAGES` off (the default) every request there is the
`v1-images-off` fallback: nothing is computed, no serve slot is taken, and the request is proxied as
it came. The switch on without `FEED_GO_V1_IMAGES_FALLBACK_URL` fails startup. Every answer carries
`X-Feed-Go-Served`.

**The gates, in order** (the model routes', §16.8):

1. The API request policy (§6.2): `region-blocked` (Node's 451; written here with
   `FEED_GO_ANSWER_REGION_BLOCKED`), `crawler-user-agent`. No
   origin check: `PublicEndpoint` answers any origin with `Access-Control-Allow-Origin: *` and no
   credentials, and this route has no block-scope middleware.
2. A serve slot from the one shared pool (`bulkhead`), the request budget (`deadline`), `canceled`
   not proxied, as every public route.
3. Before anything is computed, in the shadow too: not a GET (`method`: HEAD and an OPTIONS
   preflight included, which Node answers itself), any API credential (`bearer-token`: an
   Authorization header of any value, any non-empty `?token=`). On the public route only
   (`v1ImagesServeOnly`): a conditional request whose `If-None-Match`, `If-Modified-Since` or
   `Cache-Control` is not one ASCII line (`v1-images-conditional`), and a cookie under any session
   cookie name, valid or not (`v1-images-session-cookie`). **Signed-out callers only** (by default;
   §13.8.1 and §13.8.2 lift it per credential): every credentialed request is handed back to Node, as
   the model list does; a session the resolver still resolves (any cookie name it reads) falls back
   too (`v1-images-session`), so a served answer is never one viewer's. An absolute-form request line falls back (`v1-host`: the Host header
   `nextPage` is built from is gone).
4. The port, with every fallback of §13.2 (the query, the shapes not ported, the cache misses Go does
   not compute, the feed service's refusals).
5. The body as `JSON.stringify` writes it (`v1models.NodeBody`); a body with an escaped U+FFFD falls
   back (`v1-images-invalid-utf8`; in the shadow it is compared as computed, its headers uncompared).

An answer is that body with the headers below, Next's `Content-Type: application/json;
charset=utf-8` and `X-Feed-Go-Served: go`, counted `served` (or `served_empty`). A conditional
request is answered by Next's `fresh` over the answer's ETag exactly as on the model routes (§16.8:
a 304 with every header of the 200 but `Content-Type`, the one known divergence).

**The response headers** (`v1models.ResponseHeaders` with `HeaderInput.NoStore`), the same function
the model routes write and the shadow compares:

| Header | Value | Set by (Node) |
|---|---|---|
| `X-Frame-Options` | `DENY` | next.config.mjs `headers()` (configheaders.json, §16.8) |
| `Vary` | `Authorization` (a served request presents no credential); `Authorization, Cookie` on a credentialed shadow sample | `PublicEndpoint` (`ANONYMOUS_VARY` / `CREDENTIALED_VARY`) |
| `Access-Control-Allow-Origin` / `-Headers` / `-Methods` | `*` / `Authorization, Content-Type, *` / `GET` | `addCorsHeaders` |
| `Cache-Control` | `public, s-maxage=300, stale-while-revalidate=150`; `max-age=0, private, no-cache` with a credential or a verified crawler (shadow samples only); `private, no-store` when the requested level is not within SFW | `PublicEndpoint`, then the handler: `withinSfw` over `browsingLevel ?? nsfw ?? PG` before the region clamp (`feed.V1Input.WithinSFW`: an integer from 0 to PG\|PG-13 with only SFW bits) |
| `ETag` | Next's `generateETag` over the body string | `res.json` → `sendData` |

**The shadow.** The sampler has always sent a v1-images sample's REST response headers
(`responseHeaderSet: "rest"`); the shadow now computes the route's headers too, so
`feed_go_shadow_response_total{feed_endpoint="v1-images"}` reads `match` / `mismatch` instead of
`uncompared`. Its ETag compares the exact body text, so a key order or number spelling that differs
from Node's while the structural body compare matches shows there. A sample is marked as one
(`withSampled`), so its verified-crawler header is the app's decision. The shadow keeps computing a
signed-in sample for its viewer; only the public route hands it back.

**Go-first probe.** Registered as `api/v1/images` (`/internal/probe/api/v1/images`, feed_endpoint
`v1-images`): `probeV1Images` runs the public route's compute (`v1ImagesCompute(true)`, so a session
sample is `unsupported` there as serving would hand it back) under `hydrate.WithPresence`, as
model.getAll's probe does: the image-resources (while computed), image-meta and metric-hash (with a
ClickHouse reader) misses are recorded with their one lookup and answered as no entry; any other
cache miss falls back and is reported by its reason (`image-resources-miss`, `image-meta-miss`,
`metrics-miss`, `gallery-settings-miss`). The Node route starts it where it decides its sample (after
the cheap rejects and the bulkhead slot, before the gallery gates and the search), at its own rate
`FEED_GO_GOFIRST_PROBE_V1_IMAGES_SAMPLE_RATE` (default 0: off) under the same `feed-go-gofirst-probe`
flag, posting `{input: <raw query>, path, headers, startedAt}`. Its served share is an upper bound by
the race (no `raced` entries, as model.getAll's).

**Kill and routing.** The kill is the switch: `FEED_GO_SERVE_V1_IMAGES` off proxies every request
again, with nothing computed. Routing public traffic to the path (a weighted ingress route in the
infrastructure repo) is a separate step; with the switch on and no route, nothing is served.

### 13.8.1 API credentials (`FEED_GO_V1_IMAGES_BEARER_AUTH`, `FEED_GO_V1_IMAGES_SERVE_BEARER`, each default off)

Off, a request carrying an API credential (any Authorization line, any non-empty `token` value) is
the `bearer-token` fallback on both paths, as before. Each switch turns the credential's decision on
for one path: `FEED_GO_V1_IMAGES_BEARER_AUTH` for the shadow, `FEED_GO_V1_IMAGES_SERVE_BEARER` for the
public route (which also needs `FEED_GO_SERVE_V1_IMAGES`). Both read keys with the `FEED_GO_BEARER_AUTH`
resolver and refuse startup without it.

**What Node does.** `handleImagesRequest` reads `getApiAuthSession({ whenBanned: 'anonymous', scope:
{ anyOf: [MediaRead, AIServicesRead] } })`: the credential is read first (`readRequestBearerToken`,
`authorization.split(' ')[1]`, else `?token=` unless it is the webhook token), and with one the
cookies are never read; `getSessionFromBearerToken` reads the principal cache (the primary on a
miss) and may write `lastUsedAt`; `runImageSearch` then reads with `credentialViews`: a full-scope
personal key gets a cookie session's views (`asOwner`, and `asModerator` for a moderator); any other
key gets neither (its own unpublished images are withheld from it, its own feed keeps the browsing
addon's tag exclusions), while its user's id is still the feed query's `currentUserId` and
getAllImages' `userId` (a page of its own content is a personalized page).

**What is ported** (`auth.Resolver.ImagesCredential`): the same reading over the principal cache
only, with `feed.V1Request.Viewer` (the views' viewer: nil for a scoped key) apart from
`V1Request.SessionUserID` (the session user: the feed query's `viewerId` and
`ImagesQuery.SessionUserID`, which decides `Built.PersonalizedViewerID`). A provider or service token
and a client-credentials or runner key are signed out; a banned or memorialized user and the
moderation account are signed out. Every case whose answer is not in the cache, or turns on a setting
this service does not read, falls back:

| Case | Reason |
|---|---|
| a miss, a revocation, an OAuth client's key, an expired or expiring key, a `lastUsedAt` write due | `bearer-key-cache-miss`, `bearer-key-revoked`, `bearer-key-uncacheable`, `bearer-key-expiry`, `bearer-last-used` |
| a `?token=` with `FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN` off (the webhook-token comparison needs a secret; on: below) | `bearer-query-token` |
| several Authorization lines; a key with a byte outside printable ASCII | `bearer-multiple-headers`, `bearer-malformed` |
| a header with no token part (the app resolves the cookies; answered with `FEED_GO_V1_IMAGES_SERVE_KEY_NONE`, below) | `v1-images-key-none` |
| a scoped key short of MediaRead and AIServicesRead (answered signed out or as the user by `REST_SCOPE_ENFORCE`; answered with `FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE`, below) | `v1-images-key-scope` |
| a scoped key of a moderator (`applySessionScope` withholds the flag in every `REST_SCOPE_ENFORCE` mode) | `v1-images-key-scoped-moderator` |
| a system account's write key | `bearer-system-account` |

**`?token=` keys** (`FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN`, default off; needs
`FEED_GO_V1_IMAGES_SERVE_BEARER` and `FEED_GO_BEARER_AUTH`, refused at startup without either; public
route only, as the Node sampler never samples a `?token=` request). With no Authorization header (or
one empty line), `readRequestBearerToken` takes the first `token` value (`URLSearchParams.get`) as the
bearer unless it equals `WEBHOOK_TOKEN` or `WEBHOOK_TOKEN_PREVIOUS` (`matchWebhookToken`), in which
case there is no bearer and `resolveSession` reads the cookies. This service holds neither secret and
needs neither for a principal-cache hit: the cache holds entries only for ApiKey rows, so a hit proves
the value is an API key Node hands to `getSessionFromBearerToken`, and it is decided on the header
key's path (`imagesKey`: the same principal read, `lastUsedAt` write and user read; the cookies are not
read either way, so a hit with a session cookie is answered as the key's, with
`FEED_GO_V1_IMAGES_SERVE_SESSION` on). The same entry point does it
(`auth.Resolver.ImagesCredentialWith`, `ImagesOptions.QueryToken`):

| `?token=` case | Answer / reason | Class |
|---|---|---|
| a principal-cache hit | the header key's answer and reasons | `full` / `scoped` (by the key) |
| a miss with no ApiKey row behind it (may be the webhook token: its fill finds no row and writes nothing), a failed read, or a full fill bulkhead; a miss with a row is filled and answered as the header key (`FEED_GO_BEARER_KEY_MISS_FILL`) | `v1-images-query-token-miss` | `miss` |
| a token holding `:` or the orchestrator service token | signed out, no lookup | `signed-out` |
| the same with a session cookie (a webhook token there would have Node read the cookie) | `v1-images-query-token-cookie` | `signed-out` |
| several `token` pairs, an empty one included (which is first is left to every proxy) | `v1-images-query-token-multiple` | `other` |
| a value URLSearchParams and Go's parser read differently (an invalid escape, a `;`) | `v1-images-query-token-escape` | `other` |
| a byte outside printable ASCII, or a space (`+` included) | `v1-images-query-token-malformed` | `other` |
| a cached entry the app would not answer from the cache; no `NEXTAUTH_SECRET` | the header path's reasons; `bearer-unconfigured` | `other` |

`feed_go_v1_images_query_token_total{feed_endpoint="v1-images",class}` counts every `?token=` read,
served or handed back, seeded at 0 for each class. On the public route the query parse runs before the
credential, so an invalid escape anywhere in the query is `v1-query-encoding` first. Serve-parity
replays an answered hit (`api-key`, `api-key-scoped`) with the request's own URL, `?token=` included,
so Node reads the same value; a body or header that differs is a mismatch like any replay's. A
signed-out answer (`api-key-anon`) stays `skipped_credential`, as for a header token.

A session cookie beside a key is still handed back on the public route (`v1-images-session-cookie`)
unless `FEED_GO_V1_IMAGES_SERVE_SESSION` is on too (§13.8.2): the key is read first and the cookie
never, so the answer is the key's either way.
The headers are PublicEndpoint's credentialed arm (`private`, `Vary: Authorization, Cookie`).

**Key ports** (public route only, each default off and refused at startup without
`FEED_GO_V1_IMAGES_SERVE_BEARER`; the shadow is unchanged). Each decision is counted by
`feed_go_v1_images_key_port_total{feed_endpoint="v1-images",port,outcome}` (`decided` or
`handed-back`), seeded at 0, only with its switch on:

| Switch (port) | Node (src/server/auth) | Answer | Still handed back |
|---|---|---|---|
| `FEED_GO_V1_IMAGES_SERVE_KEY_NONE` (`key-none`) | `readRequestBearerToken` returns `header.split(' ')[1]` for a truthy header: `Bearer` gives no token, the `?token=` is not read, and `resolveSession` reads the cookies | read as a request with no API credential: signed out with no cookie; a session cookie as §13.8.2 decides it (`v1-images-session-cookie` with `FEED_GO_V1_IMAGES_SERVE_SESSION` off). The headers stay the credentialed arm (`requestCarriesCallerCredentials` sees the header) | a moderator's session (`v1-images-session-moderator`), a session read that falls back |
| `FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE` (`key-scope`; needs `REST_SCOPE_ENFORCE` set, mirrored from the app's pods) | `applySessionScope(scope: {anyOf: [MediaRead, AIServicesRead]})`: `enforce` returns no session (`insufficient` defaults to `anonymous`: no 403); `off` and `report` return the session as resolved, a moderator's flag withheld, and `credentialViews` gives the key neither view | `enforce`: signed out, the user not read; `off` / `report`: the key's user with neither view, as a scoped key | a moderator's key under `off` / `report` (`v1-images-key-scope-moderator`); `report`'s `rest-scope-decision` Axiom event is not written here |
| `FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY` (`oauth-key`; needs `FEED_GO_BEARER_KEY_MISS_FILL`) | the principal cache never holds a key with a `clientId` or of type `Access` (`isCacheableApiKey`), so `getSessionFromBearerToken` reads its row from the primary on every request; such a key is never `isFullScopeUserKey` | its row read as the miss fill reads it, cached nowhere, then decided as any key that is not a full-scope personal key (held to the route's scope; its user with neither view) | a moderator's token (`v1-images-key-scoped-moderator`), a due `lastUsedAt` write without `FEED_GO_BEARER_LAST_USED_WRITE`, an expiring token, the system user's |

**The shadow.** The Node sampler mirrors a credentialed request only with
`FEED_GO_SHADOW_V1_IMAGES_CREDENTIALS` (default off; a `?token=` never, since `nextPage` keeps it),
sending the key's description in `x-feed-go-credential` (`apiCredentialDescriptor`: `key:<generateSecretHash>`,
`provider`, `service` or `none`), never the key. `SyntheticV1Request` moves it onto the rebuilt
request's context, where only `ImagesCredential` reads it.

**Viewer classes.** Every images compare is counted under its viewer class
(`feed_go_shadow_compare_viewer_total`, `feed_go_shadow_response_viewer_total`;
`V1ImagesViewerClasses`): the tRPC feeds' classes without a credential, and `api-key` (a full-scope
key), `api-key-scoped` and `api-key-anon` (a credential that stands for no session) with one.

**Serve-parity** (`FEED_GO_SERVE_PARITY_V1_IMAGES`, default off; needs `FEED_GO_V1_IMAGES_FALLBACK_URL`):
the §7.2 sampler also replays the images route's served answers to that route's own Node app. It is
the one route whose API-key answers (`api-key`, `api-key-scoped`; never `api-key-anon`, whose
credential stands for no session) are replayed with their credential (`parityReplaysCredential`):
the answer is the key's user's, which is what the replay compares, and it goes only to the Node app
the request would have been handed back to. Every other credentialed answer stays `skipped_credential`.
The images replays share `FEED_GO_SERVE_PARITY_SAMPLE_RATE` and the replay queue with the tRPC
routes: turning the switch on sends that fraction of this (heavy) route's served answers to its Node
app, and its replays can push tRPC ones into `dropped_queue`. Size the rate for both before turning it on.

The viewer classes are set on every images compare, switches or not, so cookie and signed-out
images samples are counted per class from this release on (new series only; nothing is answered
differently).

### 13.8.2 Session cookies (`FEED_GO_V1_IMAGES_SERVE_SESSION`, default off)

Off, the public route hands back every request carrying a session cookie (`v1-images-session-cookie`,
before anything is computed) and every session resolved any other way (`v1-images-session`), as
before. On (it needs `FEED_GO_SERVE_V1_IMAGES`, not the key resolver), the cookie is read as the shadow
reads it and the answer is that session's:

**What Node does.** With no API credential, `getApiAuthSession({ whenBanned: 'anonymous' })` reads the
cookie through `getServerAuthSession` → `getHubSession` (the shared session cache, the hub on a miss);
a banned user is `null`, so the route answers as for anyone; `runImageSearch` reads a cookie session
with a cookie session's views (`credentialViews`: `asOwner`, and `asModerator` for a moderator).
`PublicEndpoint` puts any request with a session cookie name on its credentialed arm (`private`,
`Vary: Authorization, Cookie`), whether or not the cookie resolves.

**What is served** (`computeV1For`, `v1ImagesServeOnly`): `auth.Resolver.Resolve`, the tRPC routes'
session reading, then the port as the shadow runs it:

| Session | Answer |
|---|---|
| a user | its page with the owner's view (class `user`) |
| a cookie that resolves to nobody (unverifiable, revoked, the moderation account) | the signed-out page, credentialed headers (class `anon`) |
| a banned user (a banned moderator included) | the signed-out page, credentialed headers (class `banned`) |
| a moderator | handed back, `v1-images-session-moderator`: the moderator view is not yet measured against Node's in production |
| a session-cache miss the resolver cannot fill, any other resolver fallback | handed back with that reason |

The shadow is unchanged: it has always computed a cookie sample for its viewer and compared it,
headers included (classes `user`, `moderator`, `banned`, `anon` of `feed_go_shadow_compare_viewer_total`
and `feed_go_shadow_response_viewer_total`). With `FEED_GO_SERVE_PARITY_V1_IMAGES` on, a served cookie
answer IS sampled by serve-parity like any other (only API credentials are skipped,
`skipped_credential`), and the replay carries the request's Cookie header to the same Node upstream a
hand-back would reach; Node may roll the session there, which the replay discards. Known divergence,
the tRPC routes' (§9): Node may roll the session cookie (`maybeRollHubCookie`, a `Set-Cookie` on the
answer); this service never sets one, so the caller's next Node request rolls it.

**Routing.** The switch decides only what a request that reaches the route gets; routing public
requests with a session cookie to it is a separate step (as for the keys), and with the switch on and
no such route nothing more is served.

## 14. `image.getInfinite` (tRPC, shadow; served only behind `FEED_GO_SERVE_INFINITE`, default off)

The flat image feed (`/images`, a creator's images, a post's carousel tail, a tag page):
`src/server/routers/image.router.ts` (`heavyProcedure`, input `getInfiniteImagesSchema`) →
`getInfiniteImagesHandler` (`image.controller.ts`) → `getAllImagesIndex` (the feed service) or
`getAllImages` (Postgres), then `withSharedFeedUsers`. Ported in `internal/feed/infinite.go`; compared at
`POST /internal/shadow/image.getInfinite`. The public route exists but computes nothing unless
`FEED_GO_SERVE_INFINITE` is on (§14.8). It reuses the gallery port's feed
client, page query, page cache, hydration (one cluster pipeline per stage, `hydrate.Sources.Page`), the
REST port's post→version / version→model readers and username lookup, the session resolver and the
domain cap.

### 14.1 What the Node path does

1. **Middleware.** The same `applyDomainFeature` cap as §1 (every public procedure runs it). The
   procedure is in `NEVER_BATCH_PROCEDURES`, so the client sends it alone. Its cache policy is
   createContext's (nothing in the chain lowers it): a signed-out, unbatched call that is not a
   verified crawler is `public, max-age=60, s-maxage=60, stale-while-revalidate=30`, as for §1. The
   compute here records the same signed-out TTL, so the shadow header compare reads it as expected.
2. **Hat Turf.** `hatSort`, `hatTurfMine`, `hatTurfExpired`, `hideTurfHats`, `hideWornHats` are acted on
   only with the `hatTurfFeedCard` and `hatTurfFeedSorts` features on, on an unscoped feed, and when
   `getHatTurfFeedEvent` finds a live event; then the page comes from the turf rank
   (`readTurfRankPage` / `readMyTurfPage`) or is filtered by `turfHiddenIds` (`fillTurfPage`).
3. **Routing.** `requiresImageDbPath`: a `postId`, `postIds`, `collectionId`, `reactions`, `imageId`,
   `ids`, `hidden`, a `modelId` without a version, `prioritizedUserIds` with a model, or `publishedOnly`
   or `requiringMeta` with a `userId` take `getAllImages`; a `hubId` always takes the feed; everything
   else takes the feed when `image-index-feed` is on. `requiringMeta` reaches every `getAllImages` call
   (this page; the gallery's page, pinned and sponsored posts): `i."blockedFor" = 'AiNotVerified'`
   after the visibility gates, which the red domain (the request's board color) leaves out for it.
4. **Gates** (not for a moderator): `isModelGalleryWithheld` (a taken-down model, except to its owner)
   and `getHeldGalleryLevel` (the held level of a minor or SFW-only model), both over the models the
   request selects by (`resolveImageModelIds`: the named model, the version's, the post's version's).
   Withheld, or a held level that leaves nothing: `{ items: [], nextCursor: undefined }`.
5. **One page.** No overscan, no grouping. Feed path (`getAllImagesIndex`): `prepareImageFeedRequest`
   (`enforceBlockedBrowsingTags`: blocked tag ids stripped from `tags`, all of them blocked → an empty
   page; the addon exclusions, the tag ones off on the viewer's own feed by id or by name; the
   hide-challenges tag; a `username` resolved to its id, unknown → 404), for `followed` with a
   signed-in viewer their follow list (`getUserFollows`; none: an empty page before the mapping), the
   feed query (`mapSearchInputToFeedQuery(input, 'primary', 'website')`, `tags` and `userIds` included,
   the follow list as `userIds`), then the rows by `feedHydrateQuery` (no paging, period or model scope;
   `tags`, the creator and `followed` kept, so the hydrate reads the follow list again and filters by
   it). Postgres
   path: one `getAllImages` call; a post's media are ordered `i."index", i."id"` and paged on the index,
   so `nextCursor` is the look-ahead row's index (a number, `0`, or `null`). A `collectionId` first
   reads the viewer's permission on the collection (`getUserCollectionPermissionsById`): no read is
   `{ nextCursor: undefined, items: [] }`; otherwise the page joins the collection's items (the `ct`
   CTE, below).
6. **Wire.** Each image as `getAllImagesUncaptured` builds it under `stripImageForInfiniteWire` only:
   the gallery's image plus `availability`, `meta` (`null` without `metaSelect`; with it, behind
   `FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT`, each image's `imageMetaCache.fetch` value, `{ id, meta }`
   as stored less `cachedAt`, `null` for a notFound marker or an image with no row; misses looked up on
   the replica as Node's fetch does, never written back), `baseModel`
   (undefined without `includeBaseModel`) and `judgeScore` (`null` outside a collection; in one,
   `parseJudgeScore` of the item's note), and on a collection page the item's `collectionItemStatus`
   and `collectionItemAddedById` (its note is selected but not on the wire). Profile
   pictures only when `include` holds `profilePictures` (the handler adds `tagIds` alone); the votable
   `tags` (and the viewer's votes on them) only when it holds `tags`. The result is
   `{ items, nextCursor, source: 'feed' }` (feed), `{ nextCursor, items, source: 'db' }` (Postgres), and
   the bare `{ items, nextCursor }` of the gates and of an all-blocked tag scope on the feed path.
7. **`withSharedFeedUsers`** (`image-feed-shared-users` and `trpc-fast-superjson-shared-refs` both on):
   equal `user` objects become one shared object. superjson writes that as a referential equality, which
   the comparator ignores; no decoded value changes, so nothing is ported.

### 14.2 What is ported, and what falls back

| Area | Ported | Falls back (reason) |
|---|---|---|
| Input | the global feed; `modelVersionId` (with or without `modelId`), `model3dId`; a `modelId` alone (Postgres); the creator scope (`userId`, `username`); the post scope (`postId`, Postgres); the tag scope (`tags`); `baseModels` (below); `prioritizedUserIds`, `pending` and an `include` without `cosmetics` (below); `include` values Node never reads (`count`, `report`: answered as the list without them); `include` holding `tags` (below); `include` holding `metaSelect` (behind `FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT`, default off: `input-include`; the wire above); `followed` (below); `collectionId` with `collectionTagId` and the Recently Added sort (below); `ids`, `reactions` and `newCreators` (below); `publishedOnly` and `postIds`, each only behind its own switch (§14.2.1, §14.2.2); `hubId` with `hubExcludedSources`, only behind its own switch (§14.2.3); the stripped keys of §5.1 (`view`, `section`, `query`, `similarTo`, `useIndex`, `search`); every sort, period, browsing level, filter and cursor §2 ports, with the same cursor refusals | Hat Turf keys (`infinite-hat-turf`; where Node ignores them, and on a signed-in main feed while no turf event can be running, each only behind its own switch, §14.2.5, §14.2.6); a Hat Turf value the schema rejects (`input-invalid`); every key in §2's right-hand column but `baseModels`, `followed`, `collectionId`, `collectionTagId`, `ids`, `reactions` and `newCreators` (`input-<key>`), `publishedOnly`, `postIds`, `hubId` and `hubExcludedSources` included while their switch is off (§14.2.1, §14.2.2, §14.2.3); `include` holding `metaSelect` with `FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT` off, or any other value not listed here (`input-include`, the entry in the safe detail; the gallery still falls back on `tags` too); `userId: 0` (`infinite-user-zero`: the feed and the hydrate read it differently) |
| `baseModels` | `z.string().array()`, read as sent (no list of names is consulted: the schema has no enum, and the match is on `ModelVersion."baseModel"` text). Feed path: the non-empty names, in order with repeats, as the feed query's `baseModels` after the POI exclusion (`.map(String).filter(Boolean)`, written as URLSearchParams writes it); the hydrate, and every Postgres read, binds the whole list into getAllImages' `EXISTS (… "ModelVersion" mv RIGHT JOIN "ImageResourceNew" ir … WHERE mv."baseModel" = ANY(…))`; the cache policy is unchanged (Node does not mark it personalized). `image-resource-use-write` would send these reads to the primary in Node; it is not mirrored (§8) | not a list, or an entry that is not a string (`input-invalid`: Node's BAD_REQUEST) |
| `prioritizedUserIds` (the model page's showcase carousel: `modelVersionId`, the owner's id, `pending`, `include: []`) | with a `modelId` or `modelVersionId`, the Postgres page of `getAllImages`' prioritizeUser branch with the version cache off: no `ImageResourceNew` join (`p."modelVersionId" = <version>` when there is one, no model scope at all for a model alone), `i."userId" = ANY(<ids>)`, ordered `(i."postId"::bigint * 100) + COALESCE(i."index", 0), i."id"`, the cursor column still the sort's (`nextCursor` is the look-ahead row's id), never cached; without a model, the feed path's empty page (the mapper refuses `input:prioritizedUserIds`); `[-1]` alone (the system user) with a version: Node's `hasSystemPosts` read on the replica (`SELECT id FROM "Post" WHERE "userId" = -1 AND "modelVersionId" = <version> LIMIT 1`); with a post, the branch above; without one, no creator clause and `IIF(i."userId" IN (-1), i.index, 1000),  ` ahead of the sort's own order | a truthy cursor (`prioritized-cursor`: Node's BAD_REQUEST); `[-1]` alone on a model without a version (`prioritized-system-user-no-version`: Node reads no post and sorts every visible image on the site by the `IIF`, with no model or creator clause; that unbounded sort is left to Node); `FEED_GO_PRIORITIZED_VERSION_CACHE` on (`prioritized-version-cache`); with a `modelVersionId`, a curated version (`prioritized-curated-showcase`) or no showcase entry without the miss computation (`prioritized-showcase-miss`; with it, a replica lookup: a row is `prioritized-curated-showcase`, a failed read `prioritized-showcase-miss-failed`; a bust's debounce marker or a lag-flagged version is `prioritized-showcase-miss` unless `FEED_GO_INFINITE_SERVE_SHOWCASE_MISS` decides it as Node's fetch does, §16.9) or a failed showcase cache GET or lag-flag read (`prioritized-showcase-miss-failed`) or an uncurated one past the cache's hour (`prioritized-showcase-stale`): the curated carousel is not ported (§16.9) |
| `ids` | `z.array(z.number()).max(200)`, as sent; non-empty, always the Postgres path (`requiresImageDbPath`): `i."id" = ANY(<ids>::int[])` first in the WHERE clause, the sort's own order and cursor, the scope's cache policy. The answered images are then held by their own post's model (the handler's `withoutHeldFromViewer`, not for a moderator): `getHeldLevelsByPost` over the post→version and version→model caches and the gallery settings, and for a held model its owner (`SELECT id, "userId" FROM "Model"` on the replica); an image on a held model's post is kept only at a level intersecting the hold, or for the model's owner. An empty list is no filter and no routing (`?.length`) | not a list, a null, an entry that is not a number, or more than 200 (`input-invalid`); an entry that is not an int4 integer (`ids-not-int4`: Postgres refuses the bind); a held model without a level (`held-level-unset`); the gallery still falls back (`input-ids`) |
| `reactions` | `z.array(z.enum(ReviewReactions))`, as sent; non-empty, always the Postgres path. Signed in: `i.id = ANY(ARRAY(SELECT ir."imageId" FROM "ImageReaction" ir WHERE ir."userId" = <viewer> AND ir.reaction = ANY(<kinds>)))` after the prioritizeUser branch and before `tools`, never cached. Signed out: no clause (`userId && reactions?.length`), the unfiltered Postgres page | not a list, a null, or a value outside the enum (`input-invalid`); the gallery still falls back (`input-reactions`) |
| `newCreators` | `z.boolean()`, not coerced. The board of the request's board color (`getRequestBoardDomainColor`: a host on red's list, or an alias of a color whose primary is, reads `images-new-red`; every other `images-new`), read from `getNewCreatorUserIds`' fetchThroughCache entry (`packed:caches:new-creators:<board>`, fresh within its hour) once per request where Node reads it twice; the addons resolved under the `newCreators` scope. Feed path: an empty board is `serveFromFeed`'s empty page before the mapping; past 10,000 (`newCreators>10000`), or beside a creator scope or any `followed: true` (`flag:newCreators:userId`), the mapper's empty page, refused after the follow list's checks; otherwise the board's positive ids as `userIds`, and the hydrate binds the board. Postgres path: `i."userId" = ANY(<board>)` after the follow clause, `1 = 0` for an empty board. Not personalized | not a boolean, a null included (`input-invalid`); no entry (`new-creators-miss`: Node builds it from the database), an expired one or one whose `data` is not a list of integers (`new-creators-stale`), a failed read (`new-creators-read-failed`); the gallery still falls back (`input-newCreators`) |
| `pending` | no published-before-now clause; a moderator's view `(nsfwLevel & level) != 0 OR nsfwLevel = 0`, a signed-in viewer's `pendingViewerImageSql` (no `reviewCollectionId`: server-set), signed out the reviewed view; the pending view is never cached; on the feed path the mapper's empty page (`flag:pending`) | |
| `include` without `cosmetics` | no user-cosmetic, frame or cosmetic read (nor their miss lookups): `user.cosmetics` `[]`, `cosmetic` `null`; the probe checks the same keys | (the gallery still falls back: `input-include-no-cosmetics`) |
| `include` holding `tags` | the votable tags (`getImageTagsForImages`): `imageTagsCache` (`packed:caches:image-tags:<imageId>`) read in the page's first pipeline, each tag `{...rest, imageId, id: tagId, type: tagType, nsfwLevel: tagNsfwLevel, name: tagName}` in cached order; for a signed-in viewer their `TagsOnImageVote` rows on the page's images (replica, as Node's `dbRead`) merged as `vote` (`1` for a vote > 0, else `-1`) on the tags they voted; an image whose entry is a `notFound` marker or holds no tag has `tags: undefined`. A miss is computed (§3.1, `image-tags-miss`), never written back; the probe checks the same keys | a miss without the miss computation (`image-tags-miss`), a failed lookup (`image-tags-miss-failed`), an entry Node's `.tags.map` would throw on (`image-tags-shape`); the gallery still falls back (`input-include`) |
| `followed` | `z.boolean()`, not coerced. Signed out: dropped on both paths (no follow read). Signed in: the viewer's follow list (`getUserFollows`: `userFollowsCache`, `packed:caches:user-follows:<userId>`, `userFollows[userId]?.follows ?? []`, a `notFound` marker as none), read once per request where Node reads it twice (the feed call and the hydrate). Feed path: no follows is `serveFromFeed`'s empty page before the mapping (an unreadable cursor included); more than 10,000 (`followed>10000`) or beside a creator scope, `userId` or a resolved `username` (`flag:followed:userId`), the mapper's empty page, refused after the post ids and before the sort and cursor; otherwise the positive ids, in cached order, as `userIds`, and the hydrate binds the list as `i."userId" = ANY(…)` after the creator clause (Node inlines `IN (…)`). Postgres path: the same clause for a non-empty list, none for an empty one (the unfiltered page, as `prefetchedUserFollows?.length` reads it). Personalized: never cached. A miss is computed (§3.1, `user-follows-miss`), never written back | not a boolean (`input-invalid`); a miss without the miss computation (`user-follows-miss`), a failed lookup (`user-follows-miss-failed`), an entry Node would read differently: another user's record under the key, a `follows` that is not a list of integers (`user-follows-shape`); on the Postgres path a list longer than 10,000 (`followed-db-many`: Node binds one parameter per id); beside `newCreators` or a Hat Turf key, those keys' own fallbacks (beside `hubId`, §14.2.3's `hub:driver` with its switch on, `input-hubId` off); the gallery still falls back (`input-followed`) |
| `collectionId` | `z.number()`, a positive int4; always the Postgres path (`requiresImageDbPath`). After this service's own refusals (the cursor, `prioritizedUserIds`), the permission read on the replica: the `Collection` row's `read` and owner, and for a signed-in viewer their `CollectionContributor` permissions (Node's accepted-invite join only feeds `isCollaborator`, so it is not read). Answered: a Public or Unlisted collection (to anyone, a moderator included), a collection the viewer owns, and no read at all (a collection that does not exist, a private one signed out, to a contributor without VIEW, or to anyone else): Node's `{ nextCursor: undefined, items: [] }`, stamped `source: 'db'`, with no page query. The page: the `ct` CTE over `CollectionItem` (`ci."collectionId"`, `ci."imageId" IS NOT NULL`, the status filter `ci."status" = 'ACCEPTED'`, for a signed-in viewer `OR (ci."status" <> 'REJECTED' AND ci."addedById" = <viewer>)`, the empty-seed `sortKey` hash Node computes outside Random), `JOIN ct ON ct."imageId" = i.id` after the Post join, `ct.note`, `ct.status` and `ct."addedById"` selected after the cursor column; outside the pending view the acceptableMinor clause is `= FALSE` signed out, `(= FALSE OR i."userId" = <viewer>)` signed in, none for a moderator. Not personalized: the cache policy is the scope's (a version, model or Model3D gallery in a collection is cached as without it). The collection, tag and viewer are bound where Node inlines the tag and the viewer. `collectionTagId` (truthy only: `0` is none) adds `AND ci."tagId" = <tag>`. Recently Added (only beside a collection) orders `ct."collectionItemId" DESC`, the cursor on it (inclusive), so `nextCursor` is the look-ahead item's id. Random (only beside a collection, and only with `FEED_GO_INFINITE_SERVE_SORT_RANDOM`, §14.9) hashes each item with the seed instead, orders `ct."sortKey" DESC, i."id" DESC` and pages on its own `seed:sortKey:id` cursor (§14.9). Each item's `collectionItemStatus` and `collectionItemAddedById` on the wire; `judgeScore` is `parseJudgeScore(note)`, answered only when it is null, or behind its own switch (§14.2.4) | not a number (`input-invalid`); `0`, a negative, a fraction or past int4 (`collection-id`); read granted only by the moderator branch (`collection-moderator`) or only by a contributor row holding VIEW (`collection-contributor`; answered behind `FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR`, default off, with the page any signed-in reader gets: `getAllImagesUncaptured` reads only `read` of the permissions, so the contributor's page is the owner's query bound to the contributor); a failed permission read (the request's error); an item whose note holds a score that is not null (`collection-judge-score`; with §14.2.4's switch on, only a score it does not rebuild); the Random sort with `FEED_GO_INFINITE_SERVE_SORT_RANDOM` off (`input-sort`), and with it on the fallbacks of §14.9; `collectionTagId` that is not an int4 integer (`collection-tag-id`: Node inlines it) or without a collection (`input-collectionTagId`: Node's BAD_REQUEST); Recently Added without one (`input-sort`); `pendingReviewOnly` (`input-pendingReviewOnly`); the gallery still falls back (`input-collectionId`) |
| refusals (`FEED_GO_INFINITE_ANSWER_FEED_REFUSED`, `_SERVE_USERNAME_MISS`, `_ANSWER_INPUT_SORT`, each default off) | A feed query the mapper rejects (`sort:<sort>`, `offset>20000`, `cursor:unparsed`) is answerWithoutFeed's BAD_REQUEST with Node's own message (`Sort "<sort>" is not supported`, `This feed cannot be paged this far; narrow the filters`, `Malformed cursor; pass the nextCursor from the previous page`), rethrown by getInfiniteImagesHandler. A `username` the replica misses is read on the primary as findUserIdByUsername reads its dbWrite fallback: found, the creator scope; not found, on the feed path getAllImagesIndex's NOT_FOUND `User not found`. A `sort` outside ImageSort (`feed.SortOutsideSchema`) is the input schema's BAD_REQUEST once the viewer resolves, with this service's message (§6.3.1's malformed-input pattern) | off, `feed-<reason>`, `username-miss`, `input-sort`; any other rejected reason; a username neither database holds on the Postgres path (Node answers it after its own steps); a username the switch reads with no primary open; Random / Recently Added outside a collection (ImageSort values the app answers later) |
| Viewer | as §4 (signed out, cookie sessions, a banned session as signed out); the session's username for the own-feed rule. A verified crawler: on a Node sample (shadow, probe) the app has already decided `x-civitai-verified-bot`, read as `parseVerifiedBotHeader` reads it (`googlebot` or `bingbot`); it counts as signed in for the cap where NSFW is viewable and as signed out elsewhere, is no viewer, and is never edge-cached (createContext): the private Cache-Control. On the public route the app's policy strips the header from any user agent that is not a crawler's, so such a request is a signed-out visitor whatever it carries. With `FEED_GO_INFINITE_SERVE_CREDENTIAL` on, an API key that is not a full-scope personal key (§4.2 row 19) is decided as createContext and enforceTokenScope decide it (`internal/server/infinite_credential.go`): a key holding MediaRead (MediaRead alone, the ReadOnly preset, a `System` key holding Full, Full plus an opt-in bit) is answered as its user with neither the owner's nor the moderator's view (`credentialViews`: `feed.InfiniteRequest.KeyUser`); a moderator's key reads as its user without moderator rights (`withModeratorRightsFor`, whose system-account exception is id -1, a userId no cached key passes). The user is read wherever the handler and getAllImages read `user?.id` (reactions, `hidden`, the follow list, the feed query's `viewerId` and last-good key, the collection permission, the hydrate's reactions and tag votes, `publishedOnly`'s own-scope rule, the hat-turf gate, the `music` flag) and nobody wherever they read feedViewer's owner id or the moderator view (the owner carve-outs, the gallery gates, the hub, the held images, the own-feed tag rule). A key with neither Full nor MediaRead gets enforceTokenScope's 403 FORBIDDEN (`Your API key does not have the required scope for this action`, `nodeanswer.InfiniteKeyScope`, outcome `fixed_answer`), whoever its user is; a key that stands for no session (a banned user's) is signed out before that, as in the app. A credentialed answer is not replayed by the serve-side parity sampler (`skipped_credential`) | as §4; on the public route a crawler's user agent (`crawler-user-agent`), unless `FEED_GO_SERVE_CRAWLERS` is on: then the header is decided here as the app decides it (§6.2), and only `crawler-unreadable` falls back. With `FEED_GO_INFINITE_SERVE_CREDENTIAL` on: an OAuth client's key (`bearer-key-uncacheable`: enforceTokenScope also writes the external OAuth scope-usage audit row, which this service does not); the FORBIDDEN inside a batch (the batch is handed back, as for every fixed answer); a scoped key beside an origin the app refuses without one (`bearer-scoped-key`), with no input or with a `sort` outside ImageSort (their own hand-backs): those paths read the key through Resolve alone |
| Gates | withheld, held level, a version or post that cannot be found; moderators exempt; with `FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS` (default off) an absent settings key's hold, from the model's row (§14.9) | a held model whose settings carry no level (`held-level-unset`), a settings key Node would rebuild (`gallery-settings-miss`; with the switch on only a lag-flagged model or a failed flag read, and an entry from before the SFW hold, `gallery-settings-stale`), a failed hold read (`gallery-settings-miss-failed`) |
| Tag scope | `system:blocked-browsing-tags` read from the cache cluster | that key absent (`blocked-tags-miss`) or not a `[{id}]` list (`blocked-tags-stale`): Node rebuilds it from the database |
| Pages | the feed's page and cursor, the empty-page answers; the Postgres page for a post, a collection or a model alone | a feed failure or non-200 (`feed-unavailable`, `feed-status`), a refusal Node answers with a 400 (`feed-cursor:unparsed`, `feed-offset>20000`), a feed cursor on the Postgres path (`input-cursor`), a hydrate that errors or empties the page (`feed-hydrate-error`, `feed-hydrate-empty`), a username the replica does not hold (`username-miss`) |
| Hydration | as §2 (the same `hydrate.Sources.Page`, profile pictures skipped without the include, the votable tags read only with it) | as §2 |
| Config | | no `FEED_SERVICE_URL` with the index mirror on (`index-feed-unconfigured`) |

### 14.2.1 `publishedOnly` (behind its own switch, default off)

`FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY` (default off) ports `publishedOnly`, the flag the
own-content submit pickers send beside the viewer's own `userId` (the remix gallery, a challenge, add
to collection). Off, a truthy `publishedOnly` is the `input-publishedOnly` fallback it always was,
checked in the same order; on, it is computed on the public route and in the shadow alike
(`feed.ParseInfiniteWith`, `feed.InfinitePorts`). It changes nothing while `FEED_GO_SERVE_INFINITE`
is off, except what the shadow computes.

- **Schema.** `z.boolean().optional()`, not coerced: a boolean is read as sent; a null or any other
  value is the schema's BAD_REQUEST (`input-invalid`). `false` is no flag (as before the port).
- **Withdrawal** (getInfiniteImagesHandler's `scopedInput`). Beside a `userId` that is not the
  viewer's own (`unhatted.userId !== user?.id`; signed out or banned there is no viewer, so any
  `userId`), the flag is dropped before anything reads it: the request is the creator's feed as
  without it. Only `userId` is compared: a `username` scope keeps the flag.
- **Routing.** Kept beside a `userId` (so the viewer's own), `requiresImageDbPath` sends the request
  to Postgres: the creator's page of `getAllImages`, the scope's order and cursor (`i."id" DESC` for
  Newest, the look-ahead row's id as `nextCursor`), no feed call. On that path `publishedOnly` only
  suppresses the owner's scheduled carve-out, which needs `scheduled` (unported: `input-scheduled`),
  so it adds no clause here. Kept without a `userId` (none, or a `username`), the request stays on
  the feed path, where the mapper refuses it (`flag:publishedOnly`, after `pending`): the empty page
  `{ items: [], nextCursor: undefined, source: 'feed' }`, after the `username` lookup (an unknown name
  is still `username-miss`).
- **Cache policy.** Unchanged: `publishedOnly` is not one of `isViewerScopedInfiniteFeed`'s inputs, so a
  signed-out request (whose flag is always withdrawn or refused) keeps the public TTL.

### 14.2.2 `postIds` (behind its own switch, default off)

`FEED_GO_INFINITE_SERVE_INPUT_POST_IDS` (default off) ports `postIds`, several posts' media in one
page (the storyline views send it). Off, a non-empty `postIds` is the `input-postIds` fallback it
always was, checked in the same order; on, it is computed on the public route and in the shadow
alike (`feed.ParseInfiniteWith`, `feed.InfinitePorts`). It changes nothing while
`FEED_GO_SERVE_INFINITE` is off, except what the shadow computes.

- **Schema.** `z.number().array().optional()`: a list of numbers, kept as sent (order, repeats, zero
  and negative ids). A null, a non-list or an entry that is not a number is the schema's BAD_REQUEST
  (`input-invalid`). An entry that is not an int4 integer falls back (`input-postIds`, detail
  `not-int4`): Node binds each entry as a parameter against the integer column, which Postgres
  refuses. An empty list is no filter and no routing (`?.length`), as before the port.
- **Routing and query.** Non-empty, `requiresImageDbPath` sends the request to Postgres:
  getAllImages' `i."postId" IN (…)` right after the `postId` clause (bound here as
  `i."postId" = ANY(…)`, the same rows), the sort's own order and cursor (`i."id" DESC`, or ASC for
  Oldest; beside a `postId` without a model, the post scope's `i."index", i."id"`), the look-ahead
  row's cursor as `nextCursor`. It is not personalized, and the cache policy is the scope's (Node sets
  no cache time for it).
- **Gates.** The gallery gates (§14.1, not for a moderator) run over every listed post's model too:
  `resolveImageModelIds` folds each `postIds` entry's version (the post→version cache) into the model
  set beside a `postId`'s, so a post on a taken-down model withholds the page from anyone but its
  owner, and one on a minor or SFW-only model holds the level. A listed post the cache does not hold
  is skipped; only a missing `postId` makes the selector unresolvable.

### 14.2.3 `hubId` (behind its own switch, default off)

`FEED_GO_INFINITE_SERVE_INPUT_HUB_ID` (default off) ports `hubId`, a user-composed hub (the `/hubs`
pages send it, with `hubExcludedSources` for the sources a viewer switched off on a hub they do not
own). Off, a present `hubId` or a non-empty `hubExcludedSources` is the `input-hubId` /
`input-hubExcludedSources` fallback it always was, checked in the same order; on, both are read on
the public route and in the shadow alike (`feed.ParseInfiniteWith`, `feed.InfinitePorts.HubID`,
`feed/hub.go`). It changes nothing while `FEED_GO_SERVE_INFINITE` is off, except what the shadow
computes. Each step below names the Node function it follows.

- **Schema** (`getInfiniteImagesSchema`). `hubId` is `z.number().optional()`: a null or any other
  non-number is the BAD_REQUEST (`input-invalid`); a number that is not an int4 integer falls back
  (`input-hubId`, detail `not-int4`: Prisma refuses it in the hub read, a 500 not reproduced here). 0
  is no hub (every Node check is truthiness); a negative id is a hub no row has. `hubExcludedSources`
  is `z.array(hubSourceExclusionSchema).max(50).optional()`: not a list (null included), more than 50
  entries, or an entry without a UserHubSourceType `type` and a positive integer `targetId` is the
  BAD_REQUEST; an entry's other keys are stripped; without a hub it is read by nothing. The
  superRefine: a truthy `hubId` beside an input `requiresImageDbPath` routes to Postgres (`postId`,
  `postIds`, `collectionId`, `reactions`, `ids`, a `modelId` alone, `prioritizedUserIds` with a model,
  `publishedOnly` or `requiringMeta` beside a `userId`, read on the input as sent) is the BAD_REQUEST.
- **The `user-hubs` gate** (getInfiniteImagesHandler, first step). The handler refuses a `hubId` with
  an UNAUTHORIZED while `features.userHubs` is off. The flag (`user-hubs`, `availability: []`) is read
  per viewer from Flipt as createContext's feature flags read it (`hasFeature`): the session user's id
  and `buildFliptContext(user)` (a banned session included), or `anonymous` with the signed-out
  context (`isLoggedIn: false`, the deployment id when set), cached per viewer (`fliptuser.UserFlag`). Off
  is `infinite-hub-flag-off`; no reader (no `FLIPT_URL`), a failed read or an unknown key is
  `infinite-hub-flag-unknown` (Node's static fallback for an `availability: []` flag is off). Both are
  Flipt-determined, so neither is seeded. Residual risk: the evaluation is the Flipt server's, not
  the engine Node runs, and an answer is reused for its TTL; on here while off in Node serves a hub
  Node would refuse for that window (its contents are still resolved for the viewer's own access).
- **Routing.** A hub pins the feed path whatever `image-index-feed` says (`useIndex = !!input.hubId ||
  …`); without `FEED_SERVICE_URL` it is `index-feed-unconfigured` (Node answers an empty page).
- **Resolution** (resolveHubForFeed → resolveHubSources, user-hub.service.ts), after the gallery gates,
  the blocked-tag scope, the `username` lookup, the follow list and the board, as Node reads them in
  parallel. The viewer is a session or a full-access key (the only credentials served), so `userId`
  is the viewer, `isModerator` and `holdExempt` the moderator flag, `galleryOwnerId` the viewer:
  1. the `UserHub` row under `hubViewerWhere` (a moderator any hub; anyone else their own and the
     Public ones) and its enabled `UserHubSource` rows, read in id order (Prisma's nested select names
     no order; the order arranges the lists the feed is sent, which the cap below cannot trim);
  2. the session exclusions narrow the positive sources only, a tag taking its whole AND-group
     (`hubTagGroupKey`, polarity included) with it;
  3. Model sources expand to versions newest first under each model's share of what the explicit
     versions leave of 750 (`ROW_NUMBER() OVER (PARTITION BY "modelId" ORDER BY id DESC)`, one rank
     past the share read to mark the trim), the list capped at 750; excluded Models expand to every
     version (`resolveExcludedSources`, never trimmed);
  4. not for a moderator: a taken-down model's versions leave the hub unless the viewer owns it
     (`getWithheldVersionIds`, through the version→model cache and the `Model` row), and the held level
     is the intersection over the held models of every capped version (`getHeldGalleryLevel` over
     `getShowcaseHeldLevels`; a held model without a level is `held-level-unset`; a gallery-settings miss
     as §14.10);
  5. no creator, version or tag group left (collections are dark: `HUB_COLLECTION_SOURCES_ENABLED` is
     false), or `hubBrowsingLevel` (the level, PG when 0, under the hub's `forcedBrowsingLevel` and the
     held level) of 0, is `hubSources: null`: serveFromFeed's empty page, before the mapping.
- **Feed query** (mapHubSources, after the new-creators checks and before the sort). A hub beside a
  creator (`userId` or a resolved `username`), `followed: true` as sent, `newCreators`, or a
  `model3dId` is `hub:driver`; non-positive ids `hub:ids`; past the feed's ceilings (50 creators, 750
  versions, 50 tag groups, 750 excluded versions, 20 excluded tag groups, 50 tags a group) its reason:
  each the mapper's empty page. Otherwise the hub's excluded creators head `excludedUserIds`, and
  `anyUserIds`, `anyVersionIds`, `anyTagGroups` (`a,b;c`), `excludedVersionIds`, `excludedTagGroups`
  follow it. The feed is asked at the hub's level; the hydrate keeps the request's own
  (feedHydrateQuery hydrates the uncapped input, without `hubId` and `hubExcludedSources`).
- **Route check** (serveFromFeed's HUB_ROUTES). An answer whose `route` is not `union-walk`,
  `union-gather` or `empty` is a feed build that ignored the sources (`hub:route`): answerWithoutFeed's
  empty page, answered here as Node answers it.
- **Cache policy.** Unchanged: `hubId` is not one of `isViewerScopedInfiniteFeed`'s inputs.
- **Tests.** The golden fixtures `hub-*` (the `HubID` rows of `TestInfinitePortsSwitch` and
  `TestInfinitePortsShadow`: on, Node's answer; off, `input-hubId`, or `input-hubExcludedSources` for
  the exclusions alone) and `fallback-hub-*`; `TestResolveHubSources*`, `TestHubBrowsingLevel`,
  `TestHubForFeed`, `TestGroupTagIDs`, `TestParseInfiniteHubID` (internal/feed); `TestMapHub`,
  `TestClientFetchRoute` (internal/feedsvc); `TestUserHubsGate`, `TestUserHubsGateOnlyForAHub`
  (internal/server).

### 14.2.4 A collection item's judge score (behind its own switch, default off)

`FEED_GO_INFINITE_SERVE_JUDGE_SCORE` (default off) answers a collection page whose items carry a
judge's score. getAllImagesUncaptured sets each item's `judgeScore` to `parseJudgeScore(note)`
(src/server/games/daily-challenge/daily-challenge.utils.ts: `JSON.parse(note)?.score ?? null`, null
when the parse throws), and the infinite wire keeps it. The note is the `ct.note` column the page query
already selects, so the port reads nothing more: the score is the parsed value, objects in JS property
order with a repeated key's last value, as superjson writes it. Off, a page holding any score but
null is the `collection-judge-score` fallback, as before. On, a score this service does not rebuild
byte for byte still falls back: a number superjson annotates (-0, or one past float64 that JSON.parse
reads as ±Infinity), a key superjson refuses (`__proto__`, `constructor`, `prototype`: its walker throws), and a score whose note escapes a surrogate half (Go's decoder
replaces a lone one; JSON.parse keeps it). A null score is answered whatever its note escapes, as before.

### 14.2.5 Hat Turf keys Node ignores (behind its own switch, default off)

`FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED` (default off) answers a request carrying a Hat Turf sort or
Show filter (`hatSort`, `hatTurfMine`, `hatTurfExpired`, `hideTurfHats`, `hideWornHats`) where the
handler never asks whether the viewer plays: with no session user (signed out, a banned session, a
crawler), `getHatTurfFeedEvent` returns null before any read; on a scoped feed (`isScopedImageFeed`: a
model, version, Model3D, hub, collection, post, posts, creator, ids, or remix scope) the hat-turf flags
are not even read. Node then strips every hat key (`hatTeams` too) and serves the feed without them;
so does this port. The answer is still viewer-scoped (`isViewerScopedInfiniteFeed` reads the hat
keys), so it is never edge-cached. A signed-in viewer's main feed stays the `infinite-hat-turf`
fallback with the switch on: deciding it needs the two flags (`hat-turf-feed-card`,
`hat-turf-feed-sorts`, per viewer) and the event engine (the turf config, the shadow testers, the
viewer's `inTurf`), and a live event pages from the turf rank. Serving that viewer the plain feed on a
flag read that disagrees with Node's engine would be a different page, not a hand-back, so it is not
ported (§14.2.6 answers it while no turf event can be running, when no flag is needed). Whatever the switch, the hat keys are validated as getInfiniteImagesSchema does (`hatSort` one
of `most`/`fewest`, the four filters booleans, `hatTeams` at most 8 strings of at most 32 UTF-16
units; null is refused): a rejected value is the BAD_REQUEST (`input-invalid`).

### 14.2.6 Hat Turf keys on a signed-in main feed while no turf event runs (behind its own switch, default off)

`FEED_GO_INFINITE_SERVE_HAT_TURF` (default off; it needs `FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED` on,
without which a hat key falls back at parse) answers the case §14.2.5 keeps: a Hat Turf sort or Show
filter on a signed-in viewer's main feed, but only while no turf event can be running. The handler's
`turfEvent` (`image.controller.ts`) is set only when both hat-turf flags are on for the viewer and
`getHatTurfFeedEvent` (`events/turf/turf-feed.ts`) finds an event with a `turf` config that
`isRunning` (`turf.service.ts`: mode not `off`, `startDate <= now < endDate`) and that the viewer plays.
Outside every such event's window no viewer plays, whatever the flags, the live override or the
viewer's settings say, so Node strips the hat keys and serves the feed without them, and so does this
port, with no read: the answer is the HatTurfIgnored one.

The window is the Node registry's turf events (`events` in `src/server/events/registered-events.ts`; today only
`birthday2026`, 2026-11-01T00:00Z to 2026-12-01T00:00Z), mirrored in `internal/feed/hat_turf.go` and
read back from the TypeScript source by `TestTurfEventsMirrorNode`, which fails when an event gains or
loses a `turf` config, a date moves, `PLAYER_TTL_MS` changes or `isRunning` is rewritten. It is
widened on both sides: after the end by `PLAYER_TTL_MS` (60 s; each Node server reuses a viewer's
event that long, so it can still act on one found just before the end), and by 5 minutes each way for
clock differences between hosts. Inside it, the request stays the `infinite-hat-turf` fallback: who
plays reads two per-viewer Flipt flags (and, in shadow mode, the event's tester flag) that this
service's Flipt evaluation is not parity-checked against, then `User.settings`; and a player's page
is paged from the turf rank (Redis), the viewer's own stickers (Postgres) or filtered by the hatted
set (Redis) and the worn hats (system Redis), up to three reads per page. None of that is ported: a
request whose answer cannot be reproduced exactly keeps its hand-back.

### 14.2.7 `notPublished`, `scheduled`, `jumpTo`, `includeBaseModel`, `hidden`, `imageId` and unknown keys (each behind its own switch, default off)

Seven switches, each lifting one input from the unsupported list (`feed.InfinitePorts`); off, the input
is the `input-<key>` (or `input-unknown-key`) fallback it always was, checked in the same order. Each
changes nothing while `FEED_GO_SERVE_INFINITE` is off, except what the shadow computes. Node:
`getInfiniteImagesSchema` (src/server/schema/image.schema.ts), `getInfiniteImagesHandler`
(src/server/controllers/image.controller.ts), `getAllImagesUncaptured` / `getAllImagesIndex`
(src/server/services/image.service.ts), `mapSearchInputToFeedQuery` (feed-shadow.service.ts),
`resolveJumpTo` (src/shared/utils/jump-to-month.ts).

- **`notPublished` (`FEED_GO_INFINITE_SERVE_INPUT_NOT_PUBLISHED`) and `scheduled`
  (`FEED_GO_INFINITE_SERVE_INPUT_SCHEDULED`).** Both `z.coerce.boolean().optional()`: absent is none,
  any present value is `Boolean(value)` (`"false"` and `[]` are true, `0`, `""` and null false). One
  Node code path reads both (the mapper's `visibility` ternary and getAllImages' publish clause), but
  each has its own switch: with one on and the other off, a request carrying the other still falls
  back. Feed path: `visibility=unpublished` (else `scheduled`), set after `model3dIds`, refused without
  a creator (`flag:<visibility>:no-user`, the empty page). Postgres page and the feed hydrate:
  `notPublished` for a moderator or the viewer's own creator scope (canRequestUnpublished) is
  `(p."publishedAt" IS NULL)` in place of the publish clause; otherwise, not pending, a signed-in
  viewer's `scheduled` without `publishedOnly` is `(p."publishedAt" < now() OR (p."userId" = <viewer>
  AND p."publishedAt" > now()))`, and anything else the strict clause. Both are viewer-scoped
  (isViewerScopedImageFeed): never edge-cached.
- **`jumpTo` (`FEED_GO_INFINITE_SERVE_INPUT_JUMP_TO`).** `jumpToMonthSchema` (`^\d{4}-(0[1-9]|1[0-2])$`;
  anything else, a null included, is `input-invalid`). It acts only with a creator (the resolved
  `userId`) and a Newest / Oldest sort; the month is `Date.UTC`'s, which reads a year 0-99 as 1900 +
  year. Feed path: unless a feed cursor already pages, the keyset `<end-1>|2147483647` (Newest) or
  `<start>|0` (Oldest); beside an offset cursor `jumpTo:offset`, the empty page. Postgres page: the
  creator's edge image id (`i."id" <= (SELECT j.id … "createdAt" < <end> ORDER BY "createdAt" DESC
  LIMIT 1)`, or `>=` from `<start>` ascending), after the period clause. The feed hydrate drops it.
- **`includeBaseModel` (`FEED_GO_INFINITE_SERVE_INPUT_INCLUDE_BASE_MODEL`).** `z.boolean().optional()`.
  True, the page reads imageResourcesCache (hydrate.Sources.ImageResources, the public images endpoint's
  reader: a miss computed from the replica, else `image-resources-miss`), and each image's
  `modelVersionIds` / `modelVersionIdsManual` are the detected / uploader-asserted resources' version
  ids in cached order and `baseModel` the first Checkpoint's raw base model (caches.ts'
  getBaseModelFromResources), null for none or no entry. Without it the three stay `[]`, `[]`,
  undefined.
- **`hidden` (`FEED_GO_INFINITE_SERVE_INPUT_HIDDEN`).** `z.boolean().optional()`. True, always the
  Postgres path (requiresImageDbPath; beside a `hubId` the schema's BAD_REQUEST). Signed out Node throws
  a 401, left to it (`hidden-signed-out`). Signed in, the viewer's Hide engagements (replica); none is
  `{ items: [], nextCursor: undefined, source: 'db' }`, read ahead of the collection, prioritized and
  cursor branches as there; otherwise `i."id" = ANY(<ids>)` first (Node's `IN (…)`), never cached. A
  list past 30 000 ids falls back (`hidden-many`): Node binds one parameter per id. Viewer-scoped.
- **`imageId` (`FEED_GO_INFINITE_SERVE_INPUT_IMAGE_ID`).** `z.number().optional()` (null and non-numbers
  are `input-invalid`; a number that is not an int4 integer `input-imageId`, detail `not-int4`). Non-zero,
  always the Postgres path, `i.id = <imageId>` after the post clauses, never cached, a scoped feed (Hat
  Turf keys are ignored there), and the answered image held by its own post's model
  (withoutHeldFromViewer), as for `ids`.
- **Unknown keys (`FEED_GO_INFINITE_SERVE_INPUT_UNKNOWN_KEY`).** zod strips a key outside the schema.
  Only the keys production sends (2026-11-29: `deleted`, `id`, `imageIds`, `includeMeta`, `nsfw`, none of
  them a schema key; `feed.strippedUnknownKeys`, matched case-sensitively) read as absent; any other
  unknown key stays the `input-unknown-key` hand-back, the owner's choice, so §5.1's deploy-gap guard
  holds: a key the app adds to the schema before this build knows it is handed back, never ignored.

### 14.2.8 `nextCursor` and `withTags` (each behind its own switch, default off)

Two switches (`feed.InfinitePorts.NextCursor`, `.WithTags`); off, each is the hand-back it always was
(`input-unknown-key`, `input-withTags`), checked in the same order. Each changes nothing while
`FEED_GO_SERVE_INFINITE` is off, except what the shadow computes.

- **`nextCursor` (`FEED_GO_INFINITE_SERVE_INPUT_NEXT_CURSOR`).** Not a `getInfiniteImagesSchema` key,
  so zod strips it whatever its value, and nothing ahead of the schema reads it (applyDomainFeature
  reads the levels, noEdgeCacheWhen the viewer-scoped keys). On 2026-12-02 every `input-unknown-key`
  hand-back on the public route over 6h named it. Read as absent, matched case-sensitively; any other
  key outside the schema beside it is still the `input-unknown-key` hand-back (§5.1's deploy-gap
  guard), and the `_UNKNOWN_KEY` allowlist (§14.2.7) is its own switch. Measured: Node's page for
  `{limit: 1, nextCursor: "abc"}` is its page for `{limit: 1}`.
  `TestStrippedNextCursorIsStrippedByZod` fails when the schema gains the key.
- **`withTags` (`FEED_GO_INFINITE_SERVE_INPUT_WITH_TAGS`).** `z.boolean().optional()`, then the
  schema's transform: `true` adds `'tags'` to `include` (after its `['cosmetics']` default), so the
  request is computed exactly as the same input with `'tags'` in `include` (each image's votable
  `tags`); `false` adds nothing. Any other value, a null included, is the schema's 400, handed back
  as `input-invalid` (off, a null or `""` is read as no filter, a pre-existing gap the switch closes).
  Measured: Node's page for `{limit: 2, withTags: true}` equals its page for `{limit: 2, include:
  ['cosmetics', 'tags']}`, and it answers `{withTags: null}` and `{withTags: "true"}` with its 400.

Tests: `internal/feed/infinite_nextcursor_withtags_test.go`, and the golden fixtures
`infinite/next-cursor-ignored` and `infinite/with-tags-signed-out` (rows of `goldenInfinitePorts`: on,
Node's answer; off, the port's hand-back).

### 14.2.9 `accept_types` and `deletedUser` (`FEED_GO_INFINITE_SERVE_INPUT_CLIENT_KEYS`, default off)

One switch (`feed.InfinitePorts.ClientKeys`); off, either key is the `input-unknown-key` hand-back it
always was. It changes nothing while `FEED_GO_SERVE_INFINITE` is off, except what the shadow computes.

Neither is a `getInfiniteImagesSchema` key, and no source in this repository sends, names or reads
either one (ahead of the schema or after it): a client outside the repository sends them, in bursts.
zod strips both whatever their value, so Node answers the request as the same input without them. On
2026-12-02, after the `nextCursor` port (§14.2.8), nearly every `input-unknown-key` hand-back on the
public route named one of the two. Read as absent, matched case-sensitively; any other key outside the
schema beside one is still the `input-unknown-key` hand-back (§5.1's deploy-gap guard), and
`nextCursor` and the `_UNKNOWN_KEY` allowlist (§14.2.7) keep their own switches.
`TestStrippedClientKeysAreStrippedByZod` fails when the schema gains either key.

Tests: `internal/feed/infinite_client_keys_test.go`, and the golden fixture
`infinite/client-keys-ignored` (a row of `goldenInfinitePorts`; its expected answer is the generator's
page for the input without the two keys, byte-identical to `next-cursor-ignored`'s).

### 14.2.10 JSON nulls (`FEED_GO_INFINITE_NULL_PARITY`, default off)

One switch (`Server.InfiniteNullParity`; the reader `feed.InfiniteNullRefused`, `internal/feed/infinite_null.go`,
read by the route ahead of the parser); off, the parser reads a null on any key as the key absent and
serves the page, as it always did. It changes nothing while
`FEED_GO_SERVE_INFINITE` is off, except what the shadow computes.

`getInfiniteImagesSchema` types every key `.optional()` or `.default(…)`, never `.nullish()`, so a JSON
null (one with no superjson `undefined` annotation; `trpc.DecodeEnvelope` removes those) is the
schema's 400 on every key but these, whatever else the input holds:

- `fromPlatform`, `notPublished`, `scheduled`: `z.coerce.boolean`, so `Boolean(null)`, false. Read so
  already.
- `browsingLevel`, `preCapBrowsingLevel`: applyDomainFeature runs ahead of the input parser and sets
  each to `(null ?? 0) & cap || cap`, the domain cap, where there is one; the schema sees the null only
  where nothing is capped. Named by the reader and decided by the route once the viewer,
  and so the cap, resolves: under a cap the page (the level read as absent, which is the cap too);
  with none the 400 (a verified crawler, whose cap is decided apart, is handed back). A banned viewer
  is no case of its own: trpcViewer moves it off `ctx.user`, so its cap is the signed-out one there
  as here.

Refused too: a null entry of a list key (each list's element is required) and a null
`hubExcludedSources` entry or its `type` / `targetId`. A key outside the schema is stripped whatever
its value. The refusal (`input-invalid`, safe detail `null`, `feed.NullRefusedPath` naming the first
path in key order) is read before every other key and answered as the `sort` refusal is (§14.2,
refusals row): the schema's BAD_REQUEST with this service's message, `Invalid input: <path> does not
accept null` (fixed-answer kind `infinite-input-null`), once everything ahead of the validator ran as
the app runs it (a scoped key's 403 first; an undecided session, a verified crawler or an input not
read as the app reads it is the hand-back). A batch of one (`FEED_GO_INFINITE_SERVE_BATCH`) writes no
error envelope here, so it is handed back as it came, never served; `X-Feed-Go-No-Handback` decides
only that request's hand-back (the 503), as everywhere.

Measured (2026-12-03, signed out): `{"limit":1,"cursor":null}` was answered 200 with a page here and
400 `invalid_union` by the app; `limit`, `withMeta` and `userId` null were the app's 400, and
`fromPlatform`, `notPublished`, `browsingLevel` and `preCapBrowsingLevel` null its page.

Tests: `internal/feed/infinite_null_test.go` (every schema key classified, the port-off reading of
each), `internal/server/infinite_null_test.go`.

### 14.3 Flags

| Flag | Node effect | Here |
|---|---|---|
| `image-index-feed` | the feed path for every shape `requiresImageDbPath` allows | `FEED_GO_IMAGE_INDEX_FEED` (§8) |
| `use-model-version-cache-for-images` | the prioritizedUserIds page from `imagesForModelVersionsCache` | `FEED_GO_PRIORITIZED_VERSION_CACHE` (§8; default off, as in production) |
| features `hatTurfFeedCard`, `hatTurfFeedSorts` | the Hat Turf sorts and Show filters | not mirrored: a request carrying a hat key falls back whatever they say |
| feature `userHubs` | a hub feed | not mirrored: `hubId` falls back |
| `image-feed-shared-users` (+ `trpc-fast-superjson-shared-refs`) | one shared `user` per creator | no decoded difference; nothing to do |
| `datapacket-read` | which replica the rows read, and the empty-hydrate retry | not mirrored, as §8: an empty hydrate falls back |
| event decoration flags | as §8 (`eventDecorationViewer` is the viewer here too) | `FEED_GO_DECORATION_EVENTS`, as §8 |

### 14.4 The Node sampler (flag `feed-go-shadow-infinite`, default OFF)

The same mechanism as the gallery's (§7): `src/server/trpc/feed-go-shadow.ts` decides in `begin` (a GET
of `image.getInfinite`, unbatched, its own flag on, sampled at `FEED_GO_SHADOW_SAMPLE_RATE`), the
server transformer captures the envelope Node wrote, and `finish` posts
`{ input, headers, node }` to `/internal/shadow/image.getInfinite` after a 200, from `setImmediate`,
never awaited. It shares `FEED_GO_SHADOW_URL`, the sample rate and the in-flight cap with the other
routes and has its own per-second bucket of the same `FEED_GO_SHADOW_MAX_PER_SECOND` size, so it cannot
spend the gallery's or the REST route's tokens. The bucket isolates tokens only, not in-flight slots:
the cap is shared, so while feed-go is slow to answer, this route's samples can hold the slots and the
other routes record `dropped_overload` (read
`civitai_app_feed_go_shadow_samples_total{outcome="dropped_overload",feed_endpoint="as-posts"}` beside
this route's own rate). Outcomes are counted in
`civitai_app_feed_go_shadow_samples_total{outcome,feed_endpoint="infinite"}`, seeded at 0 for every
outcome; the encode counters carry the label too.

### 14.5 Comparison

`shadow.Compare`, the superjson comparator of §7 (annotations applied, referential equalities
ignored), classified by `shadow.ClassifyFlat`, which keys the items by image `id`: `match`, `fields`
(same images, same order), `order` (same images), `membership` (different images), plus `unsupported`,
`deadline`, `go_error`. Categories are the flat shape's: `items.*.<field>`, `items.*.user.<field>`,
`items.*.stats.<count>`, `nextCursor`, `source`, truncated at the same opaque keys (`metadata`, cosmetic
`data`, `remixOfId`).

### 14.6 Measurement

The shadow queue and §10.1's solo-phase method are shared, so the per-endpoint figures read with
`feed_endpoint="infinite"`. As in §13.6, an answer computed without loading an image row (a withheld or
held gallery, an all-blocked tag scope, a shape the feed cannot express, a feed page with no ids) is
`served_empty` / `match_empty`, kept out of the served CPU and the match rate:

```promql
sum(rate(feed_go_shadow_phase_cpu_seconds_total{feed_endpoint="infinite",phase="compute",outcome="served"}[1h]))
  / sum(rate(feed_go_shadow_phase_solo_total{feed_endpoint="infinite",phase="compute",outcome="served"}[1h]))

sum(rate(feed_go_shadow_compare_total{feed_endpoint="infinite",result="match"}[1h]))
  / sum(rate(feed_go_shadow_compare_total{feed_endpoint="infinite",result=~"match|fields|order|membership"}[1h]))

topk(10, sum by (reason) (rate(feed_go_fallback_total{feed_endpoint="infinite",mode="shadow"}[1h])))
```

**An emptied feed page** (`FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY`, default off). A feed page whose every id the hydrate filters out
is Node's `hydrate:empty`: it retries the read on its other replica (`hydrateWithReadRescue`), which
rescued none in production (`feed_hydrate_datapacket_rescue_total`: 0 of 116,145 in the 7 days to
2026-12-01), and answers getAllImagesIndex's `{ ...answerWithoutFeed(served, 'website'), source: 'feed' }`: `{ items: [], nextCursor, source: 'feed' }`, the same object as the feed's own empty page. With the
switch on this route answers it so instead of the `feed-hydrate-empty` fallback (counted
`served_empty`). Every empty hydrate on the public feed routes also logs `empty_hydrate` (the request's
schema keys, never a value, and the feed's id count; 6 per endpoint per minute), to name the filter
that drops the rows.

### 14.7 Known divergences

- with `FEED_GO_TRPC_ANSWER_MALFORMED` on, its answers carry this service's message where the app's
  differs, and a malformed envelope whose `json` is a primitive is answered 400 where the app answers
  500 (§6.3.1); none is a served answer, so no compare sees them;
- those of §9 that apply to a page of images (timing between the two feed calls, `stats.*` noise, the
  per-viewer event-decoration gap, response headers);
- the username lookup runs on this service's replica only (Node's hydrate reads the primary next);
- a post scope's `nextCursor` is the look-ahead row's raw index (`0`, or `null` when that index is
  NULL), exactly as Node's; whatever the client then does with such a cursor, both sides do the same;
- the blocked tag list is read from its cache key and memoized in-process for 30 s (single flight, an
  error never memoized), as Node's `createTtlMemo` does: a changed list reaches both within that
  window, each pod on its own clock.
- `include: ['tags']`: Node's `imageTagsCache` has a per-pod L1 (`localTtl` 15 s) this service does
  not mirror; it reads the cache cluster on every page (and keeps a computed miss in process for
  `recentTTL`). After a tag vote or edit busts the entry, a Node pod holding a copy can answer the old
  tags for up to 15 s while this service answers the new ones; a shadow diff on `items.*.tags` inside
  that window is this, not a port error.
- `followed`: Node reads the follow list twice per request (`serveImagesFromFeedService`, then the
  hydrate's `getAllImagesUncaptured`), this service once and uses it for both. A follow or unfollow
  landing between Node's two reads makes the hydrate drop (or keep) a creator the feed call named
  differently; this service's answer is the one both reads agreeing would give.

### 14.8 Serving (`FEED_GO_SERVE_INFINITE`, default off)

The same shape as `model.getAll`'s (§15.8). The public listener routes `GET /api/trpc/image.getInfinite`
to `ServeInfiniteHTTP`. With `FEED_GO_SERVE_INFINITE` off (the default) every request there is the
`infinite-off` fallback: nothing is computed, no serve slot is taken, and the request is proxied to the
Node app as it came
(`feed_go_fallback_total{feed_endpoint="infinite",mode="serve",reason="infinite-off"}`). On, the
request runs the gallery route's gates in the same order (the API request policy, the origin check, a
serve slot from the shared `FEED_GO_MAX_IN_FLIGHT` pool, the request budget) and then
`computeInfinite`; every fallback of §14.2 is proxied, as for the gallery. Cache policy: as
`computeInfinite`'s doc comment states.

Two switches gate real traffic, both off by default and each independent of the other procedures':
this one, and the web client's per-user flag that sends a signed-in browser's `image.getInfinite` to
`/api/trpc-go/image.getInfinite` (an exact-path route in front of the app rewrites that path to
`/api/trpc/image.getInfinite` on this service). The client flag alone, with this switch off, moves the
cohort through this service to the Node app unchanged.

Serve slots are shared by all three public routes. In Node `image.getInfinite` is a `heavyProcedure`
(the `heavy-image` bulkhead, as the gallery's), so here it draws on the same pool the gallery does;
`feed_go_serve_in_flight` and the `bulkhead` fallbacks are seeded at 0 for it too. Before the switch
goes on and for as long as it is on, watch them per endpoint as §15.8 says: a gallery or model
`bulkhead` rate that rises when `image.getInfinite` is served means the shared pool is too small.

### 14.9 Ported input shapes behind their own switch

Each is off by default (`feed.InfinitePorts`, read by `ParseInfiniteWith` and `ServeInfinite`). Off,
the shape falls back exactly as before its port, in the same check order; on, it is computed in the
shadow and, with `FEED_GO_SERVE_INFINITE`, served. Neither changes anything while
`FEED_GO_SERVE_INFINITE` is off, except what the shadow computes.

**`FEED_GO_INFINITE_SERVE_SORT_RANDOM`: a collection's `sort: 'Random'`** (getAllImages' Random
branch; the challenge entries feed and contest collections send it). Only beside a `collectionId`:
without one Node answers `Random sort requires a collectionId` (a BAD_REQUEST), which stays the
`input-sort` fallback.

- **Seed.** The cursor's when it is `seed:sortKey:id` with a truthy seed; otherwise the stored one,
  `collection:random-seed` on the system redis (`getCollectionRandomSeed`), read only after the
  collection read permission is granted (an unreadable collection is Node's empty page whatever the
  seed). Node computes the hour's seed and writes the key when it is missing; this service writes
  nothing to the system redis, so a missing key is `collection-random-seed-miss` and a failed read
  `collection-random-seed-read-failed` (Node fails that read open to the hour's seed, which can
  differ from the stored one). A stored value that is not digits, or `0` (Node's `!collectionSeed`),
  is `collection-random-seed-stale`. The hourly job keeps the key written (two-hour TTL), so the
  miss is rare.
- **Order.** The `ct` CTE's sort key is `abs(mod(hashtext(concat(ci.id::text, '<seed>')),
  1000000000))` (the seed bound as text where Node inlines it), the CTE ends `ORDER BY "sortKey"
  DESC`, and the page orders `ct."sortKey" DESC, i."id" DESC`. Never cached (`isPersonalized`).
- **Cursor.** `String(cursor)` split on `:`. Anything but three parts (a number, any other string) is
  no cursor at all, as in Node: the first page under the stored seed. Three parts page inside the
  CTE, `"sortKey" < <key> OR ("sortKey" = <key> AND "imageId" < <id>)` (bound where Node inlines),
  and no `getCursor` clause is added. The comparison is strict, so the look-ahead row that produced a
  cursor is on neither page: Node's behaviour, kept. A part that is not digits (Node inlines `NaN`, a
  sign or a fraction into the SQL) is `collection-random-cursor`, a request-determined reason seeded
  at 0.
- **Beside a `postId`.** Node's Random branch replaces the post scope's `i."index"` order (then
  appends `, i."id"`) and builds the `seed:sortKey:id` cursor; this service's post scope
  (`ImagesQuery.IndexOrder`) would order and page on the index, so a second page came back nearly
  empty. Any Random request with a `postId` is `collection-random-post-id`, a request-determined
  reason seeded at 0, and Node answers it.
- **`nextCursor`.** Node selects `concat(<seed>::text, ':', ct."sortKey"::text, ':', i."id"::text)`
  as the cursor column; here the sort key is the cursor column and the string is built from the bound
  seed and the look-ahead row's key and id: the same text for the integers both sides hold.
- **Tests.** The golden fixtures `collection-random-*` (the mirror's sort keys are literals from a
  real Postgres, pinned against the CI Postgres by `TestIntegrationCollectionRandomSortKeys`; neither
  the mirror nor the Go fake reimplements `hashtext`), the `SortRandom` rows of `TestInfinitePortsSwitch` (on:
  Node's answer; off: `input-sort`) and `TestInfinitePortsShadow` (a Node sample is `match` on,
  `unsupported` off), `TestParseInfiniteRandomSortPostID` and `fallback-collection-random-post-id`, `TestIntegrationCollectionRandomPage` (the order, the cursor column and the
  strict next page on Postgres).

### 14.10 A gallery-settings miss (`FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS`, `FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS`, default off)

The hold gates (`getHeldGalleryLevel` for a model, version or post scope, and `getHeldLevelsByPost`
under `ids`) read each model's `model:gallery-settings:<modelId>` key through
`getShowcaseHeldLevels`, which on an absent key calls `getGallerySettingsByModelId`: it reads the model
(`getModel`, through `getDbWithoutLag('model', id)`), and for a minor or SFW-only model caches
`sfwHeld: true` with `level: heldGalleryLevel(stored.level, model)`
(`Flags.intersection(stored ?? 0, limit) || limit`, the limit `modelBrowsingLevelLimit`: PG|PG-13 for
both flags). The gates read nothing else of the entry. With the switch off, the absent key is the
`gallery-settings-miss` fallback, as before. On (`InfinitePorts.GallerySettingsMiss`, wired to
`hydrate.Sources.GalleryHolds`), the absent keys of the request are answered from the replica in one
statement (`SELECT id, minor, "sfwOnly", jsonb_typeof("gallerySettings"->'level'), "gallerySettings"->>'level'
FROM "Model" WHERE id = ANY($1)`): a model with no row has no hold (Node's `null`), one with neither flag
none, a held one the level above. `GET /api/v1/images` reads the same gates and computes its misses
the same way behind its own switch (`feed.HoldComputingGallery`). The other routes that read the key
(`getImagesAsPostsInfinite`, which also reads the pinned posts; `model.getAll`; the v1 models routes)
keep falling back on a miss.

- **Lag.** Node reads the primary for a model a recent write flagged (`lag-helper:model:<id>`).
  Without write-back this service reads only the replica, so a flagged model among the misses is still
  `gallery-settings-miss` and Node reads the primary; with write-back it reads the primary too. A failed
  flag read is `gallery-settings-miss` either way.
- **Nothing kept; written only with `gallery-settings` in `FEED_GO_CACHE_WRITEBACK`.** Without it the
  key is never written (Node's next read rebuilds it), so a miss stays a miss and every request for that
  model repeats the statement. Concurrent requests for the same models share one statement
  (singleflight), but no answer is kept in process (`MissCompute.memoized`): the hold is a safety rule
  and a kept answer could outlive the bust a flag change sends.
- **Write-back (`gallery-settings`, needs `DATABASE_URL`).** The whole entry is rebuilt as
  `getGallerySettingsByModelId` rebuilds it (`hydrate/gallerysettings.go`): the model
  (`id, "userId", "gallerySettings", minor, "sfwOnly"`) from the replica, or from the primary for a
  lag-flagged model (as `getDbWithoutLag`, so a flagged model no longer falls back); the stored `tags` /
  `users` looked up as `{id, name}` / `{id, username}` on the replica (`dbRead`); the creator's hidden
  users (`getCreatorGalleryHiddenUserIds(userId, { fresh: true })`) from the primary; `hiddenImages` and
  `pinnedPosts` as stored (`{}` when absent); `level ?? allBrowsingLevelsFlag`, `heldGalleryLevel` for a
  held model; the `none` marker for an unheld model without settings; nothing for a model with no row.
  It is serialised as `toJson` (JSON.stringify) writes it, members in JS order, and SET under the same
  key with `EX 604800` (`CacheTTL.week`), as **SET NX**: Node's own SET is plain, but NX never replaces
  an entry Node rebuilt since the read, which can only be as fresh. The hold is read off the rebuilt
  entry. A bust (`DEL`) that lands between this read and the write leaves the entry as stale as Node's
  own rebuild would in the same race (the hidden-users change re-busts after 5 s for that reason).
  Written once per flight; counted in `feed_go_cache_writes_total{cache="gallery-settings"}`, its
  misses in `feed_go_cache_miss_total{cache="gallery-settings"}`. A stored value Node would reject
  (`tags`/`users` not a list of integers) is `gallery-settings-miss-failed`. The bytes differ from Node's
  only where `superjson.Plain` differs from JSON.stringify (U+2028/U+2029 escaped), which parse alike.
- **Values JS would coerce.** A stored `level` that is not a JSON number or null (a string, a
  boolean), a fraction, or past int32 on a held model is not guessed at: `gallery-settings-miss-failed`.
- **Stale entries.** A present entry Node would rebuild (`null`, or no `sfwHeld`: before the SFW hold)
  still falls back (`gallery-settings-stale`).
- **Go-first probe.** The image.getInfinite probe runs the serving path, so it computes the hold as
  serving would (a replica read, nothing written).
- **Counted** as `feed_go_cache_miss_total{cache="gallery-hold",result="computed"|"error"}` (models per
  computed miss; `cache="gallery-settings"` with write-back).

Golden fixtures: `infinite/cold-gallery-settings-*` (a held version, the `ids` per-post hold, an
unheld model), each with the key absent; the `GallerySettingsMiss` rows of
`TestInfinitePortsSwitch` and `TestInfinitePortsShadow` require the old fallback with the switch off.

### 14.11 A failed feed call (`FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE`, default off)

When the feed-service call fails, Node's `serveFromFeed` returns `timeout`, `error` or `status:5xx`
and `answerWithoutFeed` throws `SERVICE_UNAVAILABLE` ("Image search is temporarily overloaded — please
retry.", `isTransientFeedReason`). Handed back as the `feed-unavailable` / `feed-status` fallback, the
request makes the app call the feed again, and the app answers the 503 only when that second call
fails too. With the switch on, the public route writes that 503 here instead (`writeFeedUnavailable`),
after making the second call itself when the request budget has room for it, and otherwise still
hands the request back (the retry, below). It is counted as request outcome `feed_unavailable`, neither `served`
nor a fallback.

- **Which failures.** A failed call (a transport error, the 5 s `FEED_PRIMARY_TIMEOUT_MS`, a body that
  is not JSON) and a 500–599 answer (`^status:5\d\d$`). A 2xx other than 200, a 4xx or a status past
  599 is Node's empty page and stays the `feed-status` fallback. A failed hydrate (`hydrate:error`) is
  also Node's 503 but is not part of this port: it stays `feed-hydrate-error`. The request's own budget
  or client ending first stays `deadline` / `canceled` (with `FEED_GO_REQUEST_BUDGET_MS` under the feed
  timeout plus the work before the call, a hung feed ends as `deadline`).
- **feed-service-degrade.** With that Flipt flag on, Node may answer a failed call with a last-good
  page from its pod's cache, which this service does not hold and cannot see. That cache holds
  anonymous first pages only: `lastGoodKey` is undefined for a signed-in viewer and for a feed query
  with `cursor`, `offset`, `before` or `viewerId`, and for those requests the failed call is the 503
  whether the flag is on or off. Only those are answered here (`feed.UnavailableError`, set in
  `infiniteFromFeed`); an anonymous first page always falls back. The flag is not read. Both copies
  of the `lastGoodKey` condition run one fixture, `internal/feed/testdata/last-good-key.json` (Go:
  `unavailable_test.go`; Node: `feed-primary-degrade-last-good-key.test.ts`), so a change to either
  fails a test until the other follows.
- **Why it failed.** The 503 replaces a fallback, so it records what that fallback would have:
  `feed_go_feed_unavailable_total{feed_endpoint, reason, detail}` and a `feed_unavailable` span event
  with the same two values. `reason` is `feed-unavailable` (the call failed; `detail` is the error's
  class, `fallback.ErrorClasses`: `deadline` for the feed client's own 5 s timeout, `conn_refused`,
  `conn_reset`, `dns`, `json` for a body that is not JSON, ...) or `feed-status` (`detail` is the
  5xx status); a value outside those sets is `other`. Lazy, like `feed_go_errors_total`.
- **The answer.** The tRPC error envelope as the route writes it for one unbatched query in a
  production build (`trpc.WriteAppError`): status 503; body `{"error":<shape>}`, the shape
  `{message, code: -32603, data: {code: "SERVICE_UNAVAILABLE", httpStatus: 503, path: "image.getInfinite"}}`
  (no stack; the error formatter keeps a 503's message), superjson, or devalue when the request's
  answer would be (an error is never edge-cacheable, so never pinned to superjson); `Content-Type: application/json`,
  `Vary: trpc-accept, accept`, the policy's private `Cache-Control`, next.config.mjs's
  `X-Frame-Options: DENY`, and `X-Feed-Go-Served: go`. Not `X-Handled-By` (the app's pod) nor the
  per-caller headers `responseMeta` may add (`x-update-required`, the site-alerts version, rate-limit
  headers), as on every answer here (§7). A batch never reaches the call (`trpc.ParseInput` refuses it).
  The bytes are derived from the app's code and its own superjson and devalue, not captured from a
  running server; `internal/trpc/apperror_test.go` and `internal/server/feed_unavailable_test.go`
  pin them as literals.
- **The retry.** Node's `serveFromFeed` makes one feed call and has no retry of its own (`fetchFeedAnswer`:
  one `fetch`, `AbortSignal.timeout(FEED_PRIMARY_TIMEOUT_MS)`, no second attempt; `answerWithoutFeed`
  then throws the 503). But a request this service hands back makes the app call the feed itself, so at
  the request level a failed call has always had a second one: this service's, then the app's (the same
  query, at once, with its own whole 5 s). Answering the 503 here removes that second call, so with the
  switch on the route makes it here instead (`feed.WithFeedRetry`, set only by `ServeInfiniteHTTP` when
  the switch is on; `fetchInfiniteFeed`): once, at once (no delay), the same GET query, and only when
  the first call failed as the app's 503 (`UnavailableError`: a failed call or a 5xx, on a page no
  last-good copy can answer). A page, a 4xx, an unmarked anonymous first page's failure and the
  request's own context ending are never retried. The second call gets a whole call's time, as the
  app's does: if the request budget (`FEED_GO_REQUEST_BUDGET_MS`, 6 s) leaves less than the feed
  client's per-call timeout (`feedsvc.Client.AttemptTimeout`, 5 s), there is no second call here and
  the failure is handed back unmarked, the app's call being the retry. So a 503 is answered here only
  after two whole calls failed, as the app answers it after a hand-back. That keeps the 503 rate
  the app's, and gives up part of what answering it here was for: a first call that timed out
  (5 s of the 6 s budget) is always handed back, so a hung feed's 503 still arrives after the app's
  own call (about 10 s), as with the switch off. Only a fast failure (a refused connection, a 5xx)
  is retried here and, failing again, answered here at once. With the switch off there is
  no retry here: the hand-back already gives the second call, and a retry would make a third.
- **The app's breaker.** With `feed-service-degrade` on and its breaker open, the app answers a
  handed-back request's 503 without calling the feed (`breaker`, also `isTransientFeedReason`). This
  service cannot see that breaker, so its retry is made anyway: while the breaker is open a retried
  request costs the feed two calls where the hand-back cost one. Accepted, not mirrored: only fast
  failures are retried (a timed-out call, the load the breaker is for, is handed back and meets the
  breaker), and a fast failure costs the failing service little. `feed_go_feed_retry_total{outcome="failed"}`
  is the rate of those extra calls. A retry that answers 200 can still end the request past its
  budget (the hydrate after the call), which is the `deadline` fallback and a hand-back; it is
  counted `recovered` all the same.
  Outcomes on `feed_go_feed_retry_total{feed_endpoint, outcome}` (seeded on `infinite`): `recovered`
  (the second call answered 200), `failed` (it failed as the 503 again: the 503),
  `other` (any other answer, or the request ending: handled as that answer always is), `handed_back`
  (too little budget for a whole call), `short_recovered` / `short_handed_back` (the short call of the
  switch below answered 200 / failed too and was handed back). A `failed` retry is also on
  `feed_go_feed_unavailable_total`, with the second call's cause.
- **Short retry when no whole call is left (`FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME`, default
  off).** With the budget at 6 s and a feed call at 5 s, a first call that timed out always leaves under
  one call, so it is handed back and the app makes the second call. With this switch on as well, a
  second call is made here first with the time left (`feed.WithShortRetry`, `feed.shortRetryLimit`):
  only when at least `ShortRetryMin` (500 ms) is left, with that time minus `ShortRetryPageReserve`
  (250 ms) for the page and so that a hung call fails before the request's deadline. A page from it is
  served (`short_recovered`); a failure of it is handed back unmarked exactly as without the switch
  (`short_handed_back`), so the app's call still follows. The first call is never cut short, and the
  switch answers no 503 the hand-back would not have. The cost of a failed short call is time: the
  hand-back then leaves at about 5.75 s rather than 5 s, before the app's own call.
  This does retry a timed-out call, which the breaker paragraph above chose not to: a feed that is
  timing out gets up to one more short call per such request (at most the ~1 s left), on top of the
  app's after the hand-back. Accepted by the operator for this switch (2026-11-29), measured by
  `short_handed_back`. Its first version answered the failure with the 503 at once instead (the switch
  name is from it); on its canary each feed timeout became a 503 the hand-back's app call would often
  have answered, and it was rolled back.
- **The app's timeouts (`FEED_GO_NODE_TIMEOUT_PARITY`, default off).** Everything above makes up
  for the hand-back's second call. Measured on hand-backs over 12 h (traces of `feed-unavailable`
  hand-backs, 202 sampled): the app's own call after the hand-back is one call with the same 5 s
  timeout; it timed out in 127 and answered in 75, in a median 2.5 s, the same query this service had
  just given up on at 5 s. It answers because it is the second run of the query, not because it waits
  longer. The app on its own makes that call once and answers a failure with its 503
  (`serveFromFeed`, `answerWithoutFeed`); the 503's client retries it as any query. With this switch
  on (and `FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE` on), the route does exactly that: one call,
  never retried here, whole or short (`feed_go_feed_retry_total` stays at 0; the no-time switch
  changes nothing), and the 503 at 5 s for a timed-out call instead of the hand-back. And the app's
  procedure has no request deadline, so with the switch on the `image.getInfinite` and `model.getAll`
  public computations run under `server.NodeParityBudget` (90 s) instead of the request budget: a
  computation past 6 s is not the `deadline` fallback (which the app then runs again from the start)
  but answered here, as the app answers it. 90 s is past anything those procedures take in a working
  cluster and short of the edge's own wait, so a request the app would still be answering is never cut
  here. The public listener's write deadline is sized for it (`Server.ListenerBudget`). The shadow, the
  Go-first probe and every other route keep the request budget. A computation past the request
  budget holds its serve slot for the rest of its run, so at most `FEED_GO_NODE_PARITY_LONG_IN_FLIGHT`
  (default 4) of them run past it at once per pod (`Server.parityLongSlot`): one that reaches the
  request budget with none free is cancelled and is the `deadline` hand-back, as without the switch
  (`feed_go_parity_long_refused_total`). A burst of slow statements then holds at most that many of the
  pod's serve slots past 6 s, and the other routes keep the rest. Rollback: switch off.
- **The REST routes' timeouts (`FEED_GO_V1_NODE_TIMEOUT_PARITY`, default off).** The same for the
  public `GET /api/v1/models` list (§16.8) and `GET /api/v1/images` (§13.8): the app's handlers have
  no request deadline either (`runModelSearch` and `runImageSearch` run to their end; the images
  route's bulkhead is a concurrency cap, not a timer, and its page query's 20 s ceiling is mirrored
  already). Measured on `deadline` hand-backs of those routes over 24 h (103 traces): each was one
  database statement stopped here at 6 s, and the app answered every one with a 200 after a further
  0.4 s to 20 s, running the same statements again. With the switch on both routes compute under
  `server.NodeParityBudget`, take the same per-pod long slots as the tRPC routes (one pool for all
  four), and count a refusal on `feed_go_parity_long_refused_total` under their own `feed_endpoint`.
  `GET /api/v1/models/{id}` stays on the request budget. It is a switch of its own:
  `FEED_GO_NODE_TIMEOUT_PARITY` leaves these routes on the request budget, and this one the tRPC
  routes. The listener's write deadline is the longest budget any served route computes under
  (`Server.ListenerBudget`), so either switch sizes it. Rollback: switch off.
- **Shadow and Go-first probe.** Unchanged: they write to no client, count the fallback
  (`unsupported` with its reason) as before, and never retry (Node's shadow call is one call too).
- **Rollback.** Switch off: every such request is the fallback again, with no retry here. The no-time
  switch off alone: the no-time case is handed back again.

### 14.12 The SSR serve endpoint (no switch of its own; the Node app opts in)

Two pages prefetch `image.getInfinite` in their `getServerSideProps` (the model page's carousel and the
post page's image list) through the server-side helpers, in-process, so none of those calls crosses
`/api/trpc` and the public route never sees them. `POST /internal/serve/image.getInfinite` on the
internal listener answers them instead: the Node app posts the shadow sample's body for this
procedure (§14.4, decoded into the same `ShadowRequest`: the raw `input` and the forwarded headers,
the session cookies only, the verified-crawler header the app decided; Node's answer is not sent, and
any other field is ignored), and gets one of two answers back:

- **Served**: a 200 with `X-Feed-Go-Served: go` and the superjson envelope (`{json, meta}`) of the
  procedure's result, exactly what the shadow comparison computes for the same sample. The caller
  decodes it and seeds its dehydrated state with it.
- **Handed back**: a 204 with `X-Feed-Go-Served: node` and the fallback reason in
  `X-Feed-Go-Handback-Reason` (`error` for a compute error). Nothing is proxied: the caller runs its
  own resolver, as it would have without this endpoint.

The request is the shadow sample's synthetic request (`SyntheticInfiniteRequest`) computed by
`computeInfinite` with every §14.9 port switch, so what it answers is what the shadow has compared.
It does not run the public route's browser policy (the origin check, the region block, the crawler
user-agent hand-back): those belong to the app's `/api/trpc` route, which a page's in-process call
never passes through either. A verified crawler is the app's own decision (the header the app's
bot-detection middleware set on the page request), read as on a shadow sample. An API credential is
the `bearer-token` fallback (the caller forwards only its presence). It takes a serve slot from the
shared `FEED_GO_MAX_IN_FLIGHT` pool (a full pod is the `bulkhead` hand-back) and runs under the request
budget, never `NodeParityBudget`: the caller bounds its own wait, and a computation it stopped waiting
for is cancelled with its request (`canceled`).

The endpoint has no switch here: nothing reaches it unless the Node app opts in, and the app's
default-off Flipt flag (`feed-go-ssr-prefetch-infinite`) is the kill switch; with `FEED_GO_SHADOW_URL`
unset on a pool, that pool never calls it. 🔴 `FEED_GO_SERVE_INFINITE` off does NOT stop it: that
switch is the public route's alone; to stop serving page prefetches, turn the app's flag off. Eval
mode does not mount it.

Parity is read through the existing shadow comparison (§14.4/§14.5): the app posts an ordinary
`image.getInfinite` shadow sample of the prefetches its resolver answered, marked `"source": "ssr"`
(`ShadowRequest.Source`, read only from that allow-list: anything else, absent included, is the
`/api/trpc` sampler's). Those samples are compared exactly as the others but counted in families of
their own, `feed_go_ssr_shadow_compare_total`, `feed_go_ssr_shadow_field_diffs_total`,
`feed_go_ssr_shadow_response_total` (always `uncompared`: a prefetch has no response headers) and
`feed_go_ssr_shadow_compare_viewer_total` (per viewer class, the crawler class included), so every
`feed_go_shadow_*` series, and every sum over them (the recorded parity ratios, the canary gates that
decide `FEED_GO_SERVE_INFINITE`), still counts the `/api/trpc` samples alone. A panic in the SSR
compute is `feed_go_panics_total{where="ssr"}`. Counted under `mode="ssr"` on `feed_go_requests_total`
(served, served_empty, fallback, error, bad_request), `feed_go_fallback_total`,
`feed_go_request_duration_seconds` and `feed_go_errors_total`; these series are created on first use,
not seeded. Rollback: the app's flag off.

### 14.13 A tRPC batch of one call (`FEED_GO_INFINITE_SERVE_BATCH`, default off)

The web client never batches image.getInfinite (`NEVER_BATCH_PROCEDURES`), but other callers send
`?batch=1` to its route (on 2026-12-02 every `input-envelope` hand-back of the route over 6h was a
batch). tRPC v11's JSON handler reads a batch as `batch` exactly `"1"`, its `input` JSON.parse'd (an
object, else its BAD_REQUEST), call i's input `inputs[i]` deserialized on its own, one call per path
segment; so a batch of this route's one procedure is call `"0"` alone, answered as an array of one.

With the switch on, `batchOfOneInput` takes a batch only when the app reads it exactly as the
unbatched call with that input and its answer is written here as the app writes it: a GET with no body
and a Content-Type tRPC's JSON handler takes, a query of exactly one `batch=1` and one `input` (no
`token` or other pair, which the credential and policy steps read) that Go's parser reads as
URLSearchParams does, no `trpc-accept` header and no `application/jsonl` in Accept (a jsonl stream;
an Accept holding any byte past ASCII is handed back too: Node reads header bytes as latin1 and JS's
trim() drops U+00A0, which Go's TrimSpace keeps),
an `input` object holding exactly the key `"0"`, and no devalue-capable caller while
`TRPC_WRITE_DEVALUE` is on (the app's batch write format for it is not measured). That call is
computed as the unbatched request (`unbatched`: its input the only query pair), with no feed retry
(§14.11: a failed feed call is handed back, never answered with the 503).

- **Served.** `[{"result":{"data":<envelope>}}]`, 200: transformTRPCResponse over the one-element
  results array. createContext never caches a batch (`!req.query?.batch`), so it is
  `cache-control: max-age=0, private, no-cache` whatever the viewer, with tRPC's Vary and the
  next.config.mjs headers. Measured: the app's batch body for `{"0":{"json":{limit: 1, postId:
  2147483000}}}` is its unbatched body inside `[` `]`, byte for byte, and its batch answers carry that
  private Cache-Control signed out.
- **Anything else** (a refusal, a fixed answer of §6.3, the region block, the feed 503, any fallback) is
  handed back as the request came, under the call's own reason: each of those answers is written here
  as an unbatched envelope, which a batch caller does not read. A batch outside the shape above is the
  `input-envelope` hand-back, as before.

Counted as the unbatched requests are (`feed_go_requests_total{feed_endpoint="infinite",mode="serve"}`),
so after a flip the batch share shows only as the `input-envelope` count falling. Not taken by the
serve capture (§19, `sampleServeCapture`): a corpus request holds one unbatched input, which replays as
neither the batch nor what production answered it. A served batch the serve-side parity samples (§7.2)
is replayed and recorded as its unbatched call against the app's answer to that same call, which is
self-consistent. Like every answer this service writes, it carries none of the web client's
response headers (`x-update-required`, the site-alerts version); the web client never batches this
procedure. Tests: `infinite_batch_test.go`. Rollback: the switch off.

## 15. `model.getAll` (tRPC, shadow; served only behind `FEED_GO_SERVE_MODEL_GETALL`, default off)

The model browse feed (`/models`, a creator's models, a tag's models): `src/server/routers/model.router.ts`
(`publicProcedure`, input `getAllModelsSchema`) → `getModelsInfiniteHandler` / `getModelsFeed`
(`src/server/controllers/model.controller.ts`) → `getModelsWithImagesAndModelVersions` → `getModelsRaw`
(`src/server/services/model.service.ts`). Ported in `internal/modelfeed`; compared at
`POST /internal/shadow/model.getAll`. The public route exists but computes nothing unless
`FEED_GO_SERVE_MODEL_GETALL` is on (§15.8). It shares the session resolver, the
domain cap, the browsing-settings addons, the gallery-settings reader and the user / cosmetic /
profile-picture / image-tag cache readers with the gallery port; its own readers are in
`internal/hydrate/models.go`.

### 15.1 What the Node path does

1. **Levels.** `applyDomainFeature` (every public procedure), then `resolveRequestBrowsingLevels`: a
   signed-in caller with no `browsingLevel` gets their saved one, then the domain cap clamps it.
2. **The loop** (`getModelsFeed`): up to three `getModelsWithImagesAndModelVersions` pages until
   `limit` items; each later page starts from the previous one's lookahead cursor. The answer's
   `nextCursor` is the cursor of the last page that had one, so a last page without a lookahead leaves
   the previous cursor in place. Hot with a base-model filter (and no query) leads page 1 with the
   official checkpoints and drops them from every page.
3. **`getModelsRaw`.** `enforceBlockedBrowsingTagsForModels`: a blocked tag name is an empty page; the
   addons' poi / minor switches and tag exclusions are resolved at the request level (the tag ones off
   on the viewer's own `username`). With a `collectionId`, the viewer's read permission on the
   collection (`getUserCollectionPermissionsById`, no moderator branch): no read is an empty page
   (`isPrivate`); otherwise the query gains a `CollectionItem` semi-join. The query: `ModelMetric`
   joined to `Model`, or, with
   `base-model-feed-metrics` on and a base-model filter, one of three per-base-model paths (one base
   model drives from `ModelBaseModelMetric`; several on Newest / Oldest / Hot drive from `ModelMetric`
   with a LATERAL sum; several on the other sorts aggregate per model); every filter clause; a keyset
   cursor of `CONCAT(sort fields, '|')`, split into an equality and a strict branch under UNION ALL
   for the DESC-headed sorts. Then, for every row (the lookahead included): basic users, profile
   pictures, user cosmetics, `dataForModelsCache` (versions, hashes, and tags through
   `modelTagCache` → `tagCache`), the model frames, the paid-access gates, the visible event hats.
   Per row: the .com face, the visible versions (Published, not mature-restricted at a mature level,
   Public unless a creator is named), the badge's base models, the base-model selection, the first
   version, the excluded-tag drop.
4. **`getModelsWithImagesAndModelVersions`.** The shown versions' cached showcases
   (`imagesForModelVersionsCache`, image tags from `tagIdsForImagesCache`), held to a minor or
   SFW-only model's gallery level except for its owner (moderators exempt); the covers (on the shown
   version, else located on the replica and read from that version's cache, unless a base-model filter
   or Hide Paid pins the card; a cover neither finds can be a community image featured in a version
   showcase, `withCommunityCovers`, which is guarded by a fallback, §16.9); the owners' metric-privacy defaults and, for owners with a hide flag, their Creator
   Program membership; per model: the cover hoisted, the face's images, `filterImagesForViewer`, the
   excluded-tag image filter, the imageless rule, `canGenerate`, the hidden metrics, the image cap
   (12, or the 6-image coverage slice with `getAllModelImagesSlim`) and field trim.
5. **Encoding.** superjson (devalue only for opted-in web bundles; the sampler re-encodes those).

### 15.2 What is ported, and what falls back

The ported set was chosen by the input shapes' share of the route's successful answers, read from
request logs before the port (the figures are not recorded here): base-model filters, cursors, tag
names and creators are the common shapes and are ported; a collection, the largest fallback measured
after them, is ported too (§15.2.1), and so is Hot with a base-model filter, the largest left after
that (the official-checkpoint pin, §15.2.2); every other unsupported key is rare. A ported shape can still fall back on
a cache miss. In shadow that is not measured: the sample is computed after Node answered the same
request and filled every key it read, so the shadow's miss fallbacks undercount the misses a Go-first
read would see. Serving needs a Go-first miss measurement and Go-side miss filling first (§3).

| Area | Ported | Falls back (reason) |
|---|---|---|
| Input | every sort but Recently Added; `period` / `periodMode`; `limit`; the keyset cursor; `types`, `checkpointType`, `baseModels`, `tag` / `tagname`, `username` / `user`, `fileFormats`, `fromPlatform`, `earlyAccess`, `paidAccess`, `onSale`, `archived`, the licensing filters, `excludedTagIds`, `excludedUserIds`, `disablePoi`, `disableMinor`, `collectionId` with `collectionTagId` (§15.2.1); Hot with a base-model filter (the official-checkpoint pin, §15.2.2); `ids` and `followed`, each only behind its own switch (§15.2.4); `newCreators` (§15.2.8) and `publishedFrom` / `publishedTo` (§15.2.9), each only behind its own switch; a text `query`, `hidden` and Recently Added beside a collection, each only behind its own switch (§15.2.10–§15.2.12); `supportsGeneration`, `isFeatured`, `availability` and keys outside the schema, each only behind its own switch (§15.2.14–§15.2.16, §15.2.18); `page`'s 400 behind its switch (§15.2.17); the price range (`priceMin` / `priceMax`) behind its switch (§15.2.23); `downloadable` behind its switch (§15.2.25); a creator's name query, a creator name only the primary has and an API key with no ApiKey row, each behind its switch (§15.2.26–§15.2.28); a collection's name query behind its switch (§15.2.29) | `query` (Meilisearch) and `hidden` with their switches off (§15.2.10, §15.2.11), `followed` and `ids` with their switches off (§15.2.4), `newCreators` with its switch off (§15.2.8), `modelVersionIds`, `status`, `needsReview`, `pending` with its switch off (§15.2.19), `supportsGeneration`, `isFeatured`, `availability` with their switches off (§15.2.14–§15.2.16), `publishedFrom` / `publishedTo` with their switch off (§15.2.9), `poiOnly` / `minorOnly`, `page` (any value; answered with its switch on where it is the only issue, §15.2.17), `priceMin` / `priceMax` with their switch off (§15.2.23), a truthy `downloadable` with its switch off (§15.2.25) (`input-<key>`); with the downloadable switch on, a value `booleanString` refuses (`input-invalid`); with the price switch on, a bound the schema refuses (`input-price-invalid`) or a string spelling not read (`input-price-unread`); with the published-range switch on, a range getModelsRaw refuses (`input-published-range`) or a day the schema refuses (`input-invalid`); with the `newCreators` switch on, a board entry Node would rebuild or refresh (`new-creators-miss`, `new-creators-stale`, `new-creators-read-failed`); `hidePaid` true with its switch off, the default (`input-hidePaid`, §15.2.7); Recently Added without a collection, or beside one with its switch off (`model-sort-recently-added`, §15.2.12); with the text-search switch on, no search host or a refused call (`input-query`) or a failed one (`model-query-search-failed`); a `collectionId` or `collectionTagId` that is not an int4 integer (`model-collection-id`; not a number, `null` included, is `input-invalid`); a cursor Node answers with a 400, or a date token not in Postgres' CONCAT form (`model-cursor`); `ids` present at all, `[]` and `""` included, with its switch off (`input-ids`); with it on, an id JS `Number` does not read as an int4 integer (`model-ids`) |
| Viewer | as §4 | as §4; a signed-in request with no level (`model-level-absent`: the saved level is not read); a viewer the `personal-hot-lead` flag is on for on page 1 of a Hot feed Node leads with `FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1` off (on a later page with `FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR` off), or one it could not be read for (`model-getall-personal-hot-lead`, `model-getall-personal-hot-lead-unknown`; the lead entry's read, `model-getall-personal-hot-lead-read-failed` / `-undecodable`; page 1's compute, `model-getall-personal-hot-lead-candidates` / `-hidden` / `-failed`; §15.2.3) |
| Flags | the state production runs (§15.3) | any model flag mirror off (`flag-off-state`) |
| Lookups | the tag by name and the creator by name on the replica; the blocked tag list; the collection read permission on the replica | a creator the replica does not hold (`model-username-miss`: Node reads the primary, then 404s); the blocked list absent or unreadable (`blocked-tags-miss`, `blocked-tags-stale`) |
| Covers | the owner's image on the shown version, or located on another of the model's versions (§15.1 step 4); a chosen cover neither finds and that has no featured community showcase row for the model (Node's `withCommunityCovers` finds nothing either) | a chosen cover neither finds that has a Community, not-removed `ModelVersionShowcaseItem` row on a version of the model (`model-community-cover`: Node may serve that community image as the cover, §16.9) |
| Caches | basic users, profile pictures, cosmetics and tags by id on a miss (the replica); privacy defaults on a miss (`User.settings` on the replica); computed misses (§3.1) on the model data, the model tags, the model frames, the model hats, the version showcases and the showcase images' tag ids; the official models (§15.2.2) | misses on user cosmetics (`user-cosmetics-miss`; with its switch on, computed: §15.2.5) and memberships (`membership-miss`; with its switch on, computed: §15.2.6), and on the model data, model tags, model frames, model hats, version showcases, image tags and the official models without the computation (`model-data-miss`, `model-tags-miss`, `model-frame-miss`, `model-decoration-miss`, `model-images-miss`, `tag-ids-miss`, `official-models-miss`); a failed miss computation (`<reason>-failed`); a gallery-settings key Node would rebuild (`gallery-settings-miss`, `gallery-settings-stale`); a held setting with no level (`model-held-level-unset`) |

### 15.2.1 Collections

`getModelsRaw` with a `collectionId` (truthy: 0 is no filter), after the tag and creator lookups and
before the cursor is parsed, as Node orders them (`internal/modelfeed/collection.go`, `servePage`):

- **Read.** `getUserCollectionPermissionsById({ userId, id })`, called without `isModerator`: a
  collection reads when its `read` is Public or Unlisted, when the viewer owns it, or when the
  viewer's `CollectionContributor` row holds VIEW. A missing collection reads for no one. No read is
  `{ items: [], nextCursor: undefined }` with no page query, whatever the cursor (Node returns before
  parsing it). One indexed read of the `Collection` row (with the viewer's contributor row when signed
  in) on the replica, on every page of the loop, as Node reads it on every `getModelsRaw` call.
- **Items.** `getAvailableCollectionItemsFilterForUser` without `statuses` (model.getAll never passes
  them; `collectionItemStatus` is ignored): `ACCEPTED` items, and for a signed-in viewer also the
  `REVIEW` items they added, as `EXISTS (SELECT 1 FROM "CollectionItem" ci …)` on `mm."modelId"`,
  narrowed by `collectionTagId` when it is set. Every sort, filter, base-model path and the keyset
  cursor apply as without a collection; Recently Added (the `JOIN` ordered by `ci."id"`) falls back.
- **Versions.** A collection turns `hidePrivateModels` off: Private versions are listed.
- **Cache policy.** Unchanged: Node's `isPrivate` sets `canCache = false` on the copy of `ctx.cache`
  `skipEdgeCache` hands the handler, which no header reads (its comment in `model.router.ts`), so a
  signed-out answer stays public and a session's private. A signed-out viewer reads no private
  collection, so nothing private reaches a shared cache.

### 15.2.2 The official-checkpoint pin

`getModelsFeed` with `sort: Hot`, a non-empty `baseModels` and no `query` (a query falls back before
this) leads the first page with the official checkpoints and drops them from every page
(`internal/modelfeed/serve.go` `Serve`, `internal/hydrate/official.go`):

- **The ids.** `getOfficialModelIds` (`src/server/services/resource-select.service.ts`):
  `fetchThroughCache(OFFICIAL_MODELS, …, { ttl: 300, retryCount: 0 })` over
  `dbRead.model.findMany({ where: { isOfficial: true, status: Published }, select: { id, type } })`,
  one key `packed:caches:official-models` holding `{data: [{id, type}], cachedAt: <epoch ms>}`, then
  the controller keeps the `Checkpoint` ones, in the cached order. A fresh entry (`cachedAt` within
  the 5 min ttl) is used as is. Otherwise feed-go does what `fetchThroughCache` does: with write-back
  on it takes the same refresh lock (`cache-lock:<key>`, SET NX EX 10), reads the replica, writes the
  entry (SET EX 600, plain, as Node's under its lock) and releases the lock; a lock held elsewhere
  serves the expired entry, or with none answers no pin (Node's `retryCount: 0` throws and
  `getOfficialModelIds`' catch answers `[]`); a failed lock write serves the expired entry or reads
  the replica without writing; a failed cache read reads the replica without writing (Node's
  fail-open path). With write-back off (and under the Go-first probe) nothing is written and no lock
  is taken: the lock is only read (EXISTS) and answered as above, and a free lock means a replica
  read, kept in process for 10 s (`lookupShared`). A replica read that fails falls back
  (`official-models-miss-failed`); without the miss computation an entry that would be read falls
  back (`official-models-miss`).
- **First page** (no cursor). One `getModelsWithImagesAndModelVersions` call restricted to the
  pinned ids (`mm."modelId" = ANY(…)`, Node's `IN (…)`), with take = their count and every other
  filter, the base-model path and the hydration of any page; its lookahead cursor is not read, and
  its items lead the answer and do not count towards `limit`. A pinned id with no row on this base
  is simply absent.
- **Every page of the loop** (the first included) drops the pinned ids (`mm."modelId" != ALL(…)`,
  Node's `NOT IN (…)`), so a cursor never re-emits them; a later page (a cursor) runs no pinned page.
  Neither filter relaxes the private-model filter. The answer's `nextCursor` is the main loop's.

### 15.2.3 The personal Hot lead

An experiment in the Node app: for a viewer the Flipt flag `personal-hot-lead` is on for, page 1 of
the default Hot feed leads with models picked for them (`getPersonalLeadIdsForFeed` in
`src/server/controllers/model.controller.ts`, `getPersonalLeadModelIds` in
`src/server/services/model.service.ts`), and every later page of that feed drops the ids of the
viewer's cached lead from the stream, so no model shown in the lead comes back further down. Page 1
is ported behind `FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1` and a later page behind
`FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR` (each default off: that page falls back,
`internal/server/personal_lead.go`, as before its port), so a flagged viewer's whole Hot feed matches
Node's whichever are on.

- **Page 1** (no cursor; `modelfeed.Request.PersonalLeadFirstPage`, `internal/modelfeed/personal_lead_page1.go`).
  Node's `getPersonalLeadModelIds` with `firstPage: true` (`model.service.ts`, the `PERSONAL_LEAD_*`
  constants and `pickPersonalLead` / `computePersonalLead`). The entry above is read first: a list is
  the lead, served as it is (a cached `[]` included); a missing entry, or any value that is not a list,
  is computed. The compute races a 150 ms budget (`PERSONAL_LEAD_BUDGET_MS`): it reads the global
  candidate list (`packed:caches:personal-hot-lead-candidates`, `{ data, cachedAt }`: every model with a
  version new in 14 days, hottest first, at most 5000; kept in process for 60 s as Node's
  `candidatesL1`), then together the viewer's stake (`listModelStake` on the replica: recommended
  reviews and the Favorite and Notify engagements, each capped at 500, Notify newest first, and every
  Mute), their follows of the last 180 days with when (`listRecentFollows` on the replica, the newest 1000, bounded at
  100 ms: past it the pick runs with no follows, counted `follows-timeout`, so the lead is still cached
  for the hour) and their hidden preferences
  (`getAllHiddenForUser`'s hidden models and hidden / blocked / blocked-by users, from
  `packed:user:<id>:hidden-prefs`). The pick: a stake arm of the models they hold a non-muted stake
  in whose new version came after their latest touch, then a creator arm of one model per creator
  they followed in the last 180 days or hold a stake with (models they have no stake in). Each arm is a
  stable sort on `max(hotScore ?? 0, 0)` × a recency weight: a model's strongest touch (`leadDecay` of a
  like or favourite's age, half-life 30 days, linear between half-lives so Node and Go agree bit for
  bit; 1 for Notify), a creator's strongest follow or touch; `now` is read once per compute. Both
  sides are pinned by `internal/modelfeed/testdata/personal_lead_vectors.json`. The viewer's own, muted, hidden and blocked-owner models and versions
  outside the browsing level are dropped; the first 6 (`PERSONAL_LEAD_K`). The lead is cached at the
  entry for an hour (`PERSONAL_LEAD_TTL_S`), msgpackr's bytes for the list (so the later-page read,
  Go's or Node's, sees it). Past the budget the page has no lead and `[]` is cached for 60 s
  (`PERSONAL_LEAD_TIMEOUT_TTL_S`), as Node does. The page then fetches the lead alone (take its
  length) and puts the items back in the lead's order, then the official ids the lead does not hold
  (Hot order), then the main pages with lead and official ids excluded
  (`[...leadItems, ...pinned.items, ...results]`). Hand-backs, each with nothing written: a candidate
  list that is missing, stale (`cachedAt` older than 5 min), unreadable or misshapen
  (`model-getall-personal-hot-lead-candidates`: Node serves a stale list while it refreshes it in the
  background, and gives no lead on a missing one; this service never refreshes the list, so handing
  those pages back is what keeps it refreshed); a hidden-preferences hash lacking a field
  `getAllHiddenForUser` would fill from the database, or holding one this side cannot read
  (`model-getall-personal-hot-lead-hidden`);
  a failed compute (`model-getall-personal-hot-lead-failed`: Node answers its own failure with no lead,
  which a page computed here could not tell from one Node would not have failed); and the entry's
  `-read-failed` / `-undecodable` as on a later page. Timing is the one input not shared: a compute
  near the budget can land on opposite sides of it here and in Node.

- **Later pages** (a cursor; `modelfeed.Request.PersonalLeadCursor`, `modelfeed.PackedPersonalLeads`).
  Node's `getPersonalLeadModelIds` with `firstPage: false` only reads `<key>:<userId>:<browsingLevel>`
  (`REDIS_KEYS.CACHES.PERSONAL_HOT_LEAD`, `packed:caches:personal-hot-lead`, under the cache key
  prefix), at the level the request resolves to (`input.browsingLevel` after
  `resolveRequestBrowsingLevels`: Blocked stripped for a non-moderator, then the domain cap). A packed
  list of integers is the lead; no entry, or any value that is not a list (`Array.isArray` false), is
  `[]`; it never computes or writes one. The lead's ids are excluded from every loop page beside the
  official pin, lead first and each id once (`[...new Set([...leadIds, ...officialIds])]`); no pinned
  page runs on a cursor. A resolved level of 0 (Node's `!browsingLevel`) reads nothing. A failed read
  (`model-getall-personal-hot-lead-read-failed`: Node answers its own failure with `[]`, which a page
  computed here could not tell from a lead it missed) and an entry that does not decode or holds a
  non-int4 element (`model-getall-personal-hot-lead-undecodable`: Node evicts an undecodable one) fall
  back. The entry's TTL is not read: Node reads whatever entry is live, and so does this side.

- **Which pages** (`modelfeed.Input.PersonalHotLeadEligible`): sort Hot, any page, and none of
  `username`, `user`, `collectionId`, `favorites`, `archived`, a truthy `followed`, a non-empty `ids`
  (`input.ids?.length`: an empty list keeps the lead; `query` and `hidden` already fall back), for a
  signed-in viewer (a banned one has none). Node also skips a request with
  no browsing level; that is not checked here, so this side can only ask more often than Node.
- **The read.** The flag is evaluated per viewer as Node's `isFlipt` is called: entity id the user
  id, context `buildFliptContext(user)` (`fliptuser.UserContext`: `userId`, `isModerator`, `tier`,
  `isLoggedIn`, `isMember`, `isEarlyAdopter`, `appBuilderApproved`, `isInCreatorProgram`, and
  `deploymentId` when `FLIPT_DEPLOYMENT_ID` is set), against `FLIPT_URL` / `FLIPT_FETCHER_SECRET` /
  `FLIPT_ENVIRONMENT`. `internal/fliptuser` is byte-identical with beacon-go's copy, which evaluates
  the same flag for a signed-in viewer's sampled feed rows (`personalHotLead`); `vectors.json` there,
  written from the real `buildFliptContext`, pins this side's context through its own session reader
  (`TestPersonalHotLeadTargetNodeVectors`). `fliptuser.UserFlag` asks the Flipt server (`POST /evaluate/v1/boolean`; it holds
  no rules locally) on a miss, at most 250 ms, and caches each answer per viewer and context for 30 s
  (at most 10 000 entries); a failed read is not cached, and for 5 s after one every uncached viewer
  is answered unknown without a request, except after a read that failed because the caller's own
  request context ended (cancelled, or out of budget), which starts no backoff; the 250 ms per-read
  timeout does. Only a signed-in viewer's Hot feed ever reads, and a viewer's later pages within 30 s
  of their first read the cached answer, not Flipt.
- **`FLIPT_DEPLOYMENT_ID`.** Node adds `deploymentId` to the context when it is set, so a segment
  on it answers by pool: the feed-go Deployment must set it to the value the Node pool serving
  model.getAll sets (an infra-repo change, outside this tree).
- **Fail closed.** On, page 1 is `model-getall-personal-hot-lead` with its switch off (a later page
  too, with its switch off). Unknown (no `FLIPT_URL`, an
  unreachable server, a non-200, a key Flipt does not know, the backoff) is
  `model-getall-personal-hot-lead-unknown`: either is proxied to the Node app, which answers it
  correctly. Off, the page is served. The server's evaluator is not the engine Node runs; for a
  boolean flag both hash the threshold rollout the same way, but that is not parity-checked here.
- **Where.** `computeModelGetAll`, so on the public route and in the shadow alike: a flagged
  viewer's sample of a page whose switch is off is `unsupported`, never a diff against Node's led page;
  with the switch on, a later page is computed and compared like any other, and page 1 is computed
  from the entry Node cached when it answered (a shadow sample never computes or writes a lead,
  `modelfeed.Request.PersonalLeadNoCompute`: an uncached one is `unsupported`). The Go-first probe (§7.1) does not run the gate: it measures cache
  presence, which the gate does not read.


#### 15.2.3.1 Page 1's lead with no fresh candidate list or a hidden-preferences miss (behind two switches, default off)

Off, page 1 hands back when the global candidate list is missing, unreadable or stale
(`model-getall-personal-hot-lead-candidates`) or any of the eight hidden-preferences fields is missing
(`model-getall-personal-hot-lead-hidden`), so that Node's own read refreshed them. Once the Node path is
deleted, the candidate list is written only by the `model-feed-cache-writers` job, and a hand-back is a
503: one skipped job run would refuse page 1 to every flagged viewer.

- `FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS` reads the list as `getPersonalLeadCandidates`
  does: a **stale** entry is served (and kept per process for 60 s, as `candidatesL1`); a **missing**
  entry, or a read that fails (`clusterCacheGuard.readOr`'s `'unavailable'`), is `null`, which
  `computePersonalLead` answers `'no-candidates'` and `getPersonalLeadModelIds` answers with no lead and
  **no write** (plain Hot). An entry not in Node's shape still hands back. Node also starts a background
  refresh on a stale or missing read; here the job is the refresh.
- `FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS` reads only the four fields `computePersonalLead` uses
  (`hidden-models-3`, `hidden-users-5`, `blocked-users-2`, `blocked-by-users-2`), each as
  `getAllHiddenForUsersCached` does: the hash's field, or, absent or null, its source query (`HiddenModels`
  / `HiddenUsers` on the replica, `BlockedUsers` / `BlockedByUsers` on the primary); a hash that cannot be
  read reads all four from source. Nothing is written back (Node's `get` writes the field; the hash keeps
  being filled by the app's other readers). Known divergences: Node also fills the four fields the lead
  does not read inside the 150 ms budget, so where those fills are slow Node's page has no lead and this
  one has; and the no-write.

- `FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED` answers the rest of `getPersonalLeadModelIds`' failures as
  it does: a per-viewer lead read the cache guard cannot answer (`'unavailable'`) is no lead on page 1
  (nothing computed or written) and no exclusion on a later page; a page 1 compute that throws
  (`.catch(…) => 'failed'`: a database error in the stake, follows or hidden fill) is no lead with
  nothing written. Shape mismatches and a cancelled request still hand back.

All three count each case in `feed_go_personal_lead_miss_total{feed_endpoint,case}` (`candidates-stale`,
`candidates-missing`, `candidates-unavailable`, `hidden-filled`, `compute-failed`, `follows-timeout`,
`lead-unavailable`).

Every page 1 compute (a cached lead is no compute) is timed in
`feed_go_personal_lead_compute_seconds{feed_endpoint,outcome}`: `computed` (inside the budget),
`timeout` (the 150 ms budget passed: no lead, `[]` cached for 60 s), `no-candidates`, `failed` (an
error, or a read that hands the page back) and `canceled` (the request ended first). A budget exit
also counts in `feed_go_personal_lead_timeout_total{feed_endpoint}`. These are the brake reads for
widening the lead's rollout: the timeout rate is that counter over the histogram's `_count`, and the
p99 of `computed` shows how close a healthy compute runs to the budget. The later pages read the
cached lead only and compute nothing, so they are not observed.

### 15.2.4 `ids` and `followed` (each behind its own switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_IDS` and `FEED_GO_GETALL_SERVE_INPUT_FOLLOWED` (both default off) each
port one input shape. Off, the shape is the fallback it always was (`input-ids` whenever `ids` is
present, `input-followed` for a truthy `followed`), checked in the same order as before; on, it is
computed on the public route and in the shadow alike (`modelfeed.ParseWith`, `servePage`). Neither
changes anything while `FEED_GO_SERVE_MODEL_GETALL` is off, except what the shadow computes.

- **`ids`** (`commaDelimitedNumberArray`): a string is split on `,` and each part trimmed, an array
  is taken as it is, `null` is `[]`, and each element goes through JS `Number`. Only what `Number`
  reads unambiguously as an int4 integer is read (a JSON integer; a string of an optional sign and
  decimal digits, ASCII blanks around it; an empty string, 0); any other element, and any other
  value, is `model-ids`, which Node answers (its 400 included). Every present `ids`, `[]` included,
  turns `hidePrivateModels` off (Private versions are listed, as for a creator or a collection); a
  non-empty one adds `mm."modelId" = ANY($n::integer[])` (Node's `IN (…)`; the `integer[]` cast keeps
  its text apart from the pin's `int[]` filter), in the order sent. The answer is in the sort's
  order, as Node's (the profile showcase sorts it client-side). The personal Hot lead skips a
  non-empty list only (§15.2.3).
- **`followed`** (`booleanString`): a truthy value turns `hidePrivateModels` off, signed out too
  (Node's `!followed`). For a signed-in viewer every page reads the viewer's Follow rows of
  `UserEngagement` on the replica (`hydrate.Sources.FollowedUserIDs`: Node's `dbRead` read, never
  `userFollowsCache`, which image.getInfinite reads), after the creator lookup and before the
  collection check, as Node orders them, and adds `mm."userId" = ANY(…)`, or `1 = 0` for a viewer
  who follows no one. Signed out nothing is read and nothing filtered. The personal Hot lead skips
  it (§15.2.3).
- **Cache policy.** Unchanged: a signed-in `followed` sets Node's `isPrivate`, which no header reads
  on this procedure (§15.2.1); a signed-in answer is never edge-cached either way.

### 15.2.5 User-cosmetics misses (behind a switch, default off)

`FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS` (default off). Off, an owner whose `user-cosmetics`
entry is absent (or undecodable) falls back (`user-cosmetics-miss`), as it always has here. On, the
model page computes it as the image pages do (`hydrate.Sources.ModelPage` with
`ComputeUserCosmetics`, `fillUserCosmetics`): `userCosmeticCache`'s lookup on the replica, one query
for every owner the page misses, the creator-made cosmetics no holder may show dropped, each answer
packed as Node's fetch packs it (`{userId, cosmetics, cachedAt}`, or a notFound marker for an owner
with none equipped), single-flighted across concurrent requests and, when not written back, kept in
process for 10 s (§3.1), and written back (SET NX, a day) only when `FEED_GO_CACHE_WRITEBACK` lists `user-cosmetics` and only for a miss Node
would write too. It needs the miss computation (`FEED_GO_COMPUTE_MISSES`, default on); without it the
miss still falls back. Under the Go-first probe the miss is recorded as one Go computes, as for the
other computed caches. The switch decides the public route and the shadow alike.

### 15.2.6 Creator-membership misses (behind a switch, default off)

`FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS` (default off). The metric-privacy step reads, for every owner
a viewer would see a hidden count for, `getValidCreatorMembershipMap`
(`src/server/services/creator-membership.service.ts`). Off, an owner whose packed boolean
(`packed:caches:creator-membership-valid:<id>`) is absent falls back (`membership-miss`), as it
always has here. On, the page runs the whole function (`hydrate.Sources.CreatorMembershipsComputed`):

- **Misses.** An absent key, a value that is not a packed boolean, or, when the read fails, every
  owner (Node's `mGet` is one command, so a failed read answers no owner from the cache).
- **The origin** (`queryValidCreatorMembership`): one read of the owners' `CustomerSubscription` rows
  whose status is none of `canceled`, `incomplete_expired`, `past_due`, `unpaid`, joined to their
  `Product`, on the replica (Node's `dbRead`). A subscription whose metadata has a truthy
  `renewalEmailSent` is skipped. Each product metadata goes through `subscriptionProductMetadataSchema`
  and a Buzz purchase (`buzzPurchase`) is skipped. The tier is read under `TIER_METADATA_KEY` (the
  app's own variable, from the same shared config, read as its `z.string().default('tier')` reads it:
  `tier` only when unset; set empty, it is the empty key, so every tier is free), and the user's highest
  tier by `constants.memberships.tierOrder` is kept. Valid is a tier that is neither free nor founder;
  an owner with no row is not valid.
- **The schema.** The metadata must be an object with `tier` one of the product tiers. Each optional
  coerced number must be absent, a JSON number or a plain decimal string, within its bound. The
  strings must be strings, the enums in their sets, and the boolean strings a boolean, a number or a
  `z.stringbool` word. Anything else is `membership-shape`, and Node answers it. That covers what
  Node's parse throws on (its 500), and the values Node would coerce (null, a boolean, a blank
  string, an exponent), which are left to Node rather than coerced here. A `TIER_METADATA_KEY`
  naming another schema field, or a non-string value under another key, is `membership-shape` too.
- **Writes.** Each computed answer is written back with a plain `SET` (not NX) for 10 minutes
  (`MEMBERSHIP_CACHE_TTL`), as Node's best-effort `redis.packed.set`. That happens only when
  `FEED_GO_CACHE_WRITEBACK` lists `creator-memberships`. With write-back off, nothing is kept in
  process either (unlike the other caches not written back, §3.1): Node keeps no per-pod copy, so
  every miss reads the origin, and a membership busted by a subscription change is read anew.
- **Failures.** A failed origin read is `membership-miss-failed`.
- **Probe and shadow.** Under the Go-first probe a miss is recorded as computed and looked up on the
  replica, never written. The switch decides the public route and the shadow alike. It needs the
  miss computation (`FEED_GO_COMPUTE_MISSES`, default on); without it the miss still falls back. The
  v1 models routes and `model.getAssociatedResourcesCardData` keep their own membership reads,
  unchanged.

### 15.2.7 Hide Paid (behind a switch, default off)

Since civitai#9385 `getModelsRaw` keeps a gated model under Hide Paid when it has a Published version
with no live gate (`freePublishedVersionExistsSql`; that version must also be Public when private
models are hidden), drops the gated versions before it picks the card's version, and leaves the paid
chip and deadline off. The port (`PageQuery.HidePaid` / `HidePrivate`, the `versionIds` column of
`paidAccessGates`, `buildFeedItem`) is computed only with `FEED_GO_GETALL_SERVE_HIDE_PAID` on
(`Ports.HidePaid`; serve, shadow and probe alike); off, a Hide Paid request is the `input-hidePaid`
fallback (`ParseWith`, after every other input check). The gate read is getModelPaidAccessGates' one
statement with its `array_agg(pa."entityId")`, read on every page. The SQL arm runs against Postgres in
`TestIntegrationModelHidePaidFreeVersion`; the card is held to Node by the `hide-paid-*` golden
fixtures.

### 15.2.8 `newCreators` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS` (default off; `Ports.NewCreators`). Off, a truthy value is
the `input-newCreators` fallback, as before. On:

- **Input.** `booleanString().optional()`: a boolean, a `z.stringbool` word or a number (true for 1
  only); null and any other string are the schema's 400 (`input-invalid`).
- **The board.** `getNewCreatorUserIds({ entity: 'models', domain })`
  (`src/server/services/new-creators.service.ts`): `domain` is `getRequestBoardDomainColor`
  (`Request.BoardColor`, `HostColors.BoardColorOf`), the board `new_creators-red` for red and
  `new_creators` for every other color (`feed.NewCreatorModelBoardID`), read from its
  fetchThroughCache entry `packed:caches:new-creators:<board>` with the image feed's reader
  (`feed.NewCreatorBoards`): only a fresh entry is answered; a missing, expired or unreadable one
  falls back (`new-creators-miss`, `-stale`, `-read-failed`; no reader: `-unconfigured`), because
  Node would rebuild or refresh it from `LeaderboardResult`, which is not read here. Node reads it on
  every `getModelsRaw` call; here once per request, on the first page that reaches it, after the
  blocked-tag check, the creator lookup and the follows and before the collection check (Node's
  order), and every page binds it.
- **SQL.** `mm."userId" = ANY($n::integer[])` (Node's `IN (…)`, after `followed`; the `integer[]` cast
  keeps its text apart from `followed`'s), or `1 = 0` for an empty board (never the unfiltered feed).
- **Addons.** `enforceBlockedBrowsingTagsForModels` resolves the browsing-settings addons under the
  `newCreators` scope for such a request (`resolveAddons`), so a scoped entry's exclusions apply to
  the page query and the per-row tag drop. The showcase image filter resolves its own, unscoped.
- **Cache policy.** Unchanged: the board is global per domain, so Node marks nothing private.

### 15.2.9 Published range (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE` (default off; `Ports.PublishedRange`). Off, a non-empty
`publishedFrom` or `publishedTo` is `input-publishedFrom` / `input-publishedTo`, as before. On:

- **Input.** Each is `publishedDateSchema.optional()` (`src/shared/utils/published-range.ts`): a string
  `YYYY-MM-DD` (ASCII digits) naming a real UTC calendar day; anything else, null and `""` included,
  is the schema's 400 (`input-invalid`). Then `publishedRangeError`, thrown by `getModelsRaw` before
  any read: one end only, an end before the start, or more than 31 days between them is Node's 400
  (`input-published-range`, seeded: the request alone decides it). Nothing else is checked: year 0,
  year 1 and 9999-12-31 are computed. Whether a day was sent is `Input.HasPublishedFrom` / `HasPublishedTo` (and
  `PageQuery.HasPublishedGte` / `HasPublishedLt`), never the time: 0001-01-01 is `time.Time`'s zero.
- **Year 0 and year 10000.** `getModelsRaw` binds each bound as its `toISOString()`
  (`formatSqlParam`, `packages/civitai-db/src/db-helpers.ts`), an untyped parameter Postgres reads as
  `timestamp(3)` and refuses at bind: a year-0 gte `0000-…` (`22008 date/time field value out of
  range`), and the lt after publishedTo 9999-12-31, `+010000-01-01T00:00:00.000Z` (`22009 time zone
  displacement out of range`). `getModelsFeed`'s `throwDbError` makes either a 500
  INTERNAL_SERVER_ERROR, which `errorFormatter` writes client-safe (the generic message and an
  `errorRef`). pgx would send a Go year 0 as `0001 BC` and year 10000 in binary, both of which
  Postgres accepts, so the page query is not sent: where it would be, after every early return and
  after the cursor is parsed (its 400 comes first), the answer is that 500 (`nodeanswer.GetAllPublishedBoundRefused`, written by `trpc.WriteAppError`,
  outcome `fixed_answer`; no switch of its own, it is marked only with this one on). A year-1 range
  runs the page query as any other (an empty page: no model is published in year 1).
- **SQL.** `publishedRangeBounds`: `[from 00:00Z, to + 1 day 00:00Z)`, as `m."publishedAt" >= $n AND
  m."publishedAt" < $n` after the period clause and before the status one, and the `ranged` CTE that
  leads both query shapes (the single branch and the split-cursor UNION ALL):
  `WITH ranged AS MATERIALIZED (SELECT "id" FROM "Model" WHERE "status" = 'Published'::"ModelStatus"
  AND "publishedAt" >= $1 AND "publishedAt" < $2 [AND "type" = ANY(…)])`, joined after the FROM of
  every base-model path (`JOIN ranged ON ranged."id" = m."id"`). Its values are bound first, as
  Prisma numbers them; `status` is not ported, so the CTE always holds the Published condition.
- **Load.** A plain `EXPLAIN` of the CTE body on a replica uses `Model_status_publishedAt_idx` (an
  index scan; it estimated about 20k rows for a 31-day range on 2026-11-28). The text is pinned by
  `TestBuildPublishedRange*` and run against Postgres by
  `TestIntegrationModelPagePublishedRangeAndNewCreators`.

### 15.2.10 Text `query` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_QUERY` (default off; `Ports.Query`). Off, a non-empty `query` is
`input-query`, as before. On:

- **Input.** `query: z.string().optional()`: a string is the query (`""` is no search); null or any
  other type is the schema's 400 (`input-invalid`). A query holding U+FFFD falls back (`input-query`,
  detail `replacement-char`): the JSON decoder writes it for a lone surrogate Node would send as it
  came. A query with a creator (`username || user`) and no `ids` key is matched against `m."name"` in
  SQL instead of searching the index: computed only with `FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY`
  (§15.2.26), otherwise it falls back too (`input-query`, detail `creator`). A query with a
  `collectionId` (no creator) and no `ids` key is matched against `m."name"` the same way
  (civitai#11864): computed only with `FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY` (§15.2.29),
  otherwise it falls back (`input-query`, detail `collection`).
- **Search.** `getModelsRaw`, for a truthy query and no non-empty `ids` (with a creator or a collection, only when `ids` is present), calls
  `searchClient.index(MODELS_SEARCH_INDEX).search(query, { limit: take ?? 100, filter })` with one
  filter, `nsfwLevel IN [<the level's bits>]`, only for a truthy level; no offset, no sort. The same
  index and guarded client as GET /api/v1/models' text search (`v1models.MeiliClient`, SEARCH_HOST),
  with this route's own request (`modelfeed.searchRequest`). It runs on every page of the loop, after
  the blocked-tag check and before the tag and creator lookups; no hit is the empty page (no page
  query). No search host is `input-query`; a call the guard refused,
  `input-query`; any other failure, `model-query-search-failed` (Node makes its own call).
- **SQL.** The hits as the first clause, `mm."modelId" = ANY($n::int4[])`. The page keeps the sort's
  ORDER BY, not the index's order.
- **Pins.** A text search has no official-checkpoint pin (`!input.query`) and no personal lead.

### 15.2.11 `hidden` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_HIDDEN` (default off; `Ports.Hidden`). Off, a truthy `hidden` is
`input-hidden`, as before. On, it is `booleanString` (a value it refuses is `input-invalid`); with a
signed-in viewer the page is held to the models they hid, after the type filter:
`EXISTS (SELECT 1 FROM "ModelEngagement" e WHERE e."modelId" = mm."modelId" AND e."userId" = $n AND
e."type" = 'Hide'::"ModelEngagementType")`. Signed out it reads nothing (`hidden && sessionUser?.id`).
A truthy `hidden` gives no personal lead.

### 15.2.12 Recently Added beside a collection (behind a switch, default off)

`FEED_GO_GETALL_SERVE_SORT_RECENTLY_ADDED` (default off; `Ports.RecentlyAdded`). Off, Recently Added is
`model-sort-recently-added`, as before. On, beside a collection it is computed; without one it stays
`model-sort-recently-added` (Node's BAD_REQUEST, whose bytes this route does not write).

- **SQL.** The semi-join becomes `getModelsRaw`'s `collectionJoin`, after the FROM: `JOIN
  "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = $n AND <the item filter>
  [AND ci."tagId" = $n]`; ORDER BY `ci."id" DESC`, the cursor column the bare `ci."id"`, and the
  single-field cursor's inclusive predicate `((ci."id" <= $n))`.
- **Cursor.** node-postgres reads `ci."id"` (an int4) as a JS number, so `nextCursor` is a number on
  the wire, and the next request sends it back as one: a JSON number cursor (an int4 integer from 0)
  is read for this sort only (any other sort's is still `model-cursor`); `0` is no cursor. A date-like
  string token is `model-cursor` (Node binds a Date against the integer id and fails).

### 15.2.13 Gallery-settings misses (behind a switch, default off)

`FEED_GO_GETALL_SERVE_GALLERY_SETTINGS_MISS` (default off; `Config.ServeGallerySettingsMiss`). Off, a
gallery-settings key absent from the cache on the showcase hold is `gallery-settings-miss`, as
before. On, its hold is computed from the model's row (`feed.HoldComputingGallery` over
`hydrate.Sources.GalleryHolds`, as image.getInfinite's switch does), as `getShowcaseHeldLevels`'
rebuild decides it; a model with no row is no settings. It needs `FEED_GO_COMPUTE_MISSES`.

### 15.2.14 `supportsGeneration` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_SUPPORTS_GENERATION` (default off; `Ports.SupportsGeneration`). Off, a
truthy `supportsGeneration` is `input-supportsGeneration`, as before. On, it is `booleanString()
.optional()` (null, or a value it refuses, is `input-invalid`); true holds the page to the models with a
covered `GenerationCoverage` row, after the availability clause: `EXISTS (SELECT 1 FROM
"GenerationCoverage" gc WHERE gc."modelId" = m."id" AND gc."coveredNext")`, which is
`coveredForUserSql` for the audience model.getAll passes (`coverageAudience(ctx.user)`) in the state
production runs: `generation-coverage-next` and `generation-loading-open-to-all` on (§15.3), so every
viewer is a member and the one `coveredNext` column decides.

### 15.2.15 `isFeatured` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED` (default off; `Ports.IsFeatured`). Off, `isFeatured: true`
is `input-isFeatured`, as before. On, it is `z.boolean().optional()` (null or a non-boolean is
`input-invalid`); true holds the page to `getFeaturedModels()`' model ids, after
`supportsGeneration`: `mm."modelId" = ANY($n::int8[])`, the ids in the entry's order, duplicates kept
(Node's `IN (…)`). The list is the fetchThroughCache entry `packed:featured-models-2` (ttl
`CacheTTL.sm`, 3 min), read once per request (`modelfeed.PackedFeaturedModels`, read-only). Only a
fresh entry is answered: absent or undecodable is `featured-models-miss`, expired or a record without
an int4 `modelId` is `featured-models-stale`, a failed read `featured-models-read-failed` (Node
refetches from the database in each case). An empty list is `featured-models-empty`: Node's
`Prisma.join([])` throws, so it answers a 500.

### 15.2.16 `availability` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_AVAILABILITY` (default off; `Ports.Availability`). Off, a non-empty
`availability` is `input-availability`, as before. On, it is `z.enum(Availability).optional()`
(`Public`, `Unsearchable`, `Private`, `EarlyAccess`; null, `""` or another value is `input-invalid`).
Present, it replaces the non-moderator's `"availability" != 'Private'` clause with
`<p>."availability" = $n::text::"Availability"` for every viewer, moderators included. `Private` lists
only to the listed creator themself (`username || user` resolving to the viewer) and moderators; any
other viewer gets `throwAuthorizationError()` (a 401) after the creator lookup, which is handed back
(`model-availability-private`).

### 15.2.17 `page` (Node's ZodError 400, behind a switch, default off)

model.getAll's router parses `getAllModelsInputSchema`, `getAllModelsSchema.extend({ page:
z.never().optional() })`, so a present `page`, any value (null and falsy ones included), is a schema
issue. With every switch off it is `input-page`; a falsy `page` (`0`, `false`, `""`, null), which this
route used to read as absent, is `input-page` too. `FEED_GO_GETALL_SERVE_INPUT_PAGE` (default off;
`Ports.Page`) answers it here, as a fixed answer (§6.3, `getall-input-page`), when `page` is certainly
the input's only issue: every other key is one `ParseWith` reads and validates, the tRPC client's own
keys, or a key outside the schema (not an Object.prototype name), none is null, and the rest parses with
every port off. The answer is the tRPC BAD_REQUEST (`-32600`, `httpStatus` 400, `path` `model.getAll`)
whose message is the ZodError's: `JSON.stringify(issues, null, 2)` of the one `invalid_type` issue,
`Invalid input: expected never, received <number|string|boolean|null|array|object>`, in the request's
write format (`trpc.WriteAppError`). It is written only after the viewer resolved as for a served
answer (publicProcedure's origin, session and token-scope middlewares run before the input parser);
otherwise, and for any input with a second issue, it is `input-page`. The bytes are pinned by
`testdata/golden/model-getall-zod/responses.json`, the app's own answers (`gen-getall-zod.mjs`).

### 15.2.18 Keys outside the schema (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_UNKNOWN_KEY` (default off; `Ports.UnknownKeys`). Off, a key outside the
schema (and the tRPC client's `authed` / `direction`) is `input-unknown-key`, as before. On, zod's
object schema strips it, so it is read as absent; the schema itself is held to the app by
`scripts/__tests__/feed-go-input-schemas.schema-drift.test.ts` (inputschema), so a key the app adds
cannot reach this as unknown. A key named after an Object.prototype member (`feed.JSObjectPrototypeKey`)
still falls back.

### 15.2.19 `pending` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_PENDING` (default off; `Ports.Pending`). Off, `pending: true` is
`input-pending`, as before. On, it is `z.boolean().optional()` (null or a non-boolean is
`input-invalid`), and true changes two reads:

- **The page query** (`getModelsRaw`, `pending && (isModerator || userId)`): the level clause becomes
  `((<p>."nsfwLevel" & $n) != 0 OR <p>."nsfwLevel" = 0)` for a moderator and `((<p>."nsfwLevel" & $n)
  != 0 OR (<p>."nsfwLevel" = 0 AND mm."userId" = $viewer))` for a signed-in viewer; signed out it is
  the plain clause.
- **The images** (`getModelsWithImagesAndModelVersions`, `if (input.pending)`, every viewer): not the
  version-images cache but `getImagesForModelVersion({ modelVersionIds, imagesPerVersion: 20, pending,
  browsingLevel, user, include: excludedTagIds ? ['tags'] : undefined })` on the replica
  (`modelfeed.pendingImageQuery`): `publishedAt` set, no ToS violation, `imageBlockedForConditions`,
  then for a moderator at a level `((nsfwLevel & level) != 0 OR nsfwLevel = 0)`, for a signed-in
  viewer at a level `pendingOthersImageConditions` (another uploader's image must not await review,
  not be `acceptableMinor`, be reviewed if rated, and not be under an owner-hidden hold, the viewer's
  own image included unless §15.2.24's switch is on) and
  `pendingLevelImageSql` (rated within the level, or unrated and the viewer's own), otherwise
  `reviewedGalleryImageConditions(level || all)`; then `minorMatureImageVisibleSql` and
  `imageNotRestrictedSql`, 20 per version, in (post, index, id) order. Each row becomes the record a
  cached read of it holds (through the cache codec), with no appendFn: no selectable-level or
  minor-content drop beyond the SQL's. Beside excluded tags (the resolved `excludedTagIds` set) each
  image then gets `tags` last, from `tagIdsForImagesCache` (misses computed as the version-images
  read computes them), or `undefined` for an image the cache holds none for. The showcase hold, the
  covers and the per-viewer filter then run as on any page.

### 15.2.20 JSON nulls (behind a switch, default off)

`getAllModelsInputSchema` refuses a JSON null on every key but `allowCommercialUse` (preprocessed to
undefined), `limit` and `rating` (`Number(null)`, 0), `ids` and `modelVersionIds`
(commaDelimitedNumberArray, `[]`). With `FEED_GO_GETALL_NULL_PARITY` off, this route reads every null
as an absent key, as it always has: it answers 200 where the app answers 400, and `limit: null` as 100
models where the app's limit is 0. On (`Ports.NullParity`):

- `limit: null` is limit 0.
- A null on a key the schema refuses is the app's tRPC BAD_REQUEST, written here as a fixed answer
  (§6.3, `getall-input-null`, on the `input-invalid` fallback) once the viewer resolved, when that
  null is certainly the input's only issue: one such key; not `page` (§15.2.17); not `browsingLevel`
  (the app's applyDomainFeature middleware rewrites the raw level before the schema reads it, so its
  answer depends on the domain and viewer); not a key whose message names an enum's values (`sort`,
  `period`, `periodMode`, `types`, `status`, `checkpointType`, `availability`: its text follows the
  enum); every other key one `ParseWith` validates (a null the schema accepts included), the client's
  own keys or a stripped unknown key; and the rest parses with every port off. The message is the
  app's (`modelfeed.zodNullMessages`, generated with `testdata/golden/model-getall-zod/null.json` by
  `gen-getall-zod.mjs`). Anything else is the plain `input-invalid` hand-back.

### 15.2.21 `poiOnly` and `minorOnly` (behind a switch, default off)

`FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY` (default off; `Ports.PoiMinorOnly`). Off, a truthy one is
`input-poiOnly` / `input-minorOnly`, as before. On, each is `z.boolean().optional()` (a non-boolean is
`input-invalid`; a null too, unless `FEED_GO_GETALL_NULL_PARITY` answers it first with the schema's
400, §15.2.20), and getModelsRaw reads them only for a moderator (`if (isModerator)`,
`sessionUser?.isModerator`): after the excluded-tag clause it adds `<p>."poi" = true` and
`<p>."minor" = true` (`<p>` the denormalized-columns alias, `mm` or `mbm`), with no bound value. For
anyone else, signed out included, they change nothing. Neither sets `isPrivate` or touches the
personal-lead eligibility; the pinned pages (lead, official pin) are read with the same clauses.

### 15.2.22 A signed-in request with no `browsingLevel` (behind a switch, default off)

`resolveRequestBrowsingLevels` fills an absent `browsingLevel` for a signed-in caller with
`getRequestBrowsingLevel` (`getServerBrowsingLevel` over the session user and the request's
`canViewNsfw`): SFW (3) where NSFW is not viewable; elsewhere the saved `browsingLevel`, held to the
selectable levels unless a moderator's, when `showNsfw` is on and the level is set; else PG (1). The
domain cap then clamps it (`clampToDomainCap`). With `FEED_GO_GETALL_SERVE_LEVEL_ABSENT` off this is
`model-level-absent`, as before. On (`Config.ServeLevelAbsent`), the server reads it off the session
user (`browsing.RequestLevel`, the function site search's viewer level reads too) into
`Request.ViewerLevel`, and `resolveLevel` uses it, clamped to the cap and not held to the viewer a
second time. Still handed back: a saved `browsingLevel` or `showNsfw` of another kind
(`auth.SessionUser.BrowsingPrefsUnread`: its JavaScript truthiness is not reproduced), under its own
reason `model-level-prefs-unread` (`Request.ViewerLevelUnread`), and an uncapped signed-out request (a
verified crawler's) with no level, still `model-level-absent`.

### 15.2.23 The price range (behind a switch, default off)

civitai#11385 added `priceMin` / `priceMax` (`numericString(z.number().int().min(0).max(MAX_PRICE_FILTER))
.optional()`, `MAX_PRICE_FILTER = 10_000_000`). With `FEED_GO_GETALL_SERVE_PRICE` off
(`Ports.Price`), a bound getModelsRaw filters on is `input-priceMin` / `input-priceMax`, as since
that PR: any non-null `priceMax` (0, and `""`, which `Number` reads as 0, are the "free only" filter),
and a truthy `priceMin`. On, `ParseWith` reads each bound as the schema does (`priceBound`): a JSON
number, `""` or a string of decimal digits, an integer from 0 to the maximum (no refine: a maximum
below the minimum is accepted, and matches nothing). getModelsRaw's clause, after the onSale clause
(`PageQuery.PriceMin` / `PriceMax`, `priceRangeSQL`): `if (priceMin || priceMax != null)`, a live gate
(`paidAccessLiveSql`) on a Published version of the model whose list price (`paidAccessPriceSql`: the
download price, else the generation price unless the grant is free, each only where it is a JSON
number, compared as `numeric`) is `>= priceMin` when the minimum is truthy and `<= priceMax` when the
maximum is set, both bound; without a minimum, ORed after `freePublishedVersionExistsSql` (a free
version is a price of 0). Both arms hold the versions to Public when `hidePrivateModels`
(`PageQuery.HidePrivate`; model.getAll never sets `publicVersionsOnly`). Nothing else reads the price:
not the cursor, the sort, the personal-lead eligibility or the per-row transform; the pinned pages (lead,
official pin) carry the same clause. Still handed back: a value the schema certainly refuses (null
when `FEED_GO_GETALL_NULL_PARITY` does not answer it first, a non-number, a fraction, below 0, above
the maximum, not finite) as `input-price-invalid` (Node's ZodError 400, whose body is not written
here), and any other string (blanks, a sign, a hex, exponent or fractional spelling) as
`input-price-unread`. The clause runs against Postgres in `TestIntegrationModelPriceRange` (the
expectations of #11385's pglite test over the same rows); the binds and arms are held to
`gen-models.mjs`'s transcription of the clause by the `price-*` golden fixtures, and
`TestPriceNodeSourcePinned` fails if the schema's bounds, the clause's condition or
`paidAccessPriceSql`'s text change in the app.

### 15.2.24 The `pending` read's review-hold rule (behind two switches, default off)

civitai#11443 gave `getImagesForModelVersion`'s `pending` read the review-hold rule, and
getModelsWithImagesAndModelVersions passes it `ownerSeesHeld: !!heldViewer` and `asModerator:
!!heldViewer && !!user?.isModerator` (`heldViewer` is `isSessionOrFullUserKey`, so not a key user,
`modelfeed.Viewer.KeyUser`). Two things change. A signed-in viewer's read ends in
`notHeldForReviewSql(ownerSeesHeld ? userId : undefined)`, so with the owner's view the viewer's own
images under an owner-hidden hold (`csam`, `minor`) show. A moderator's read gains
`notHeldForReviewSql(ownerSeesHeld ? userId : undefined, { moderatorHoldsVisible: asModerator })`
after its level clause: images not under an owner-hidden hold, plus every hold but `csam` with the
owner's view, plus the moderator's own images. The binds follow Node's order: `csam`, `minor`, then
`csam` for a moderator, then the owner, a positive id only (`isUploaderId`).

- `FEED_GO_GETALL_SERVE_PENDING_HELD` (`Config.ServePendingHeld`, `pendingImageQuery.Held`) computes
  the read with the rule.
- `FEED_GO_GETALL_HANDBACK_PENDING_HELD` (`Config.HandBackPendingHeld`) applies while the first switch
  is off. A page whose read the rule changes is handed back as `model-getall-pending-held`, before the
  read (`pendingImageQuery.heldDiffers`: a moderator at a selectable level, or a signed-in viewer
  with the owner's view at a selectable level). A key user's read, a signed-out read and a read at no
  selectable level are the same statement either way, so they are still answered. The reason is
  seeded at 0 for mode serve on model-getall. It is in the viewer-state class
  (`viewerStateFallbackReasons`), not the request-determined one.

With both off, the read is the one §15.2.19 describes, and it answers otherwise than the app for those
viewers. The rule runs against Postgres in `TestIntegrationPendingHeldImages`.

### 15.2.25 Download Available (behind a switch, default off)

civitai#11689 added `downloadable` (`booleanString().optional()`). With
`FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE` off (`Ports.Downloadable`), a truthy one is
`input-downloadable`, as since that PR (the string `"false"` is truthy to `isEmpty`, so it falls back
too). On, `ParseWith` reads it as `booleanString` does: a boolean, a z.stringbool string (either case)
or a number, true only for 1; null (optional admits only an absent key; `FEED_GO_GETALL_NULL_PARITY`
answers it first when on), another string, an array or an object is the schema's 400, handed back as
`input-invalid`. getModelsRaw's clause, after the supportsGeneration clause and before isFeatured
(`PageQuery.Downloadable`, `downloadableSQL`): `if (downloadable)`, an `EXISTS` over the model's
Published versions whose `usageControl` is `Download` (paid versions count), held to Public versions
when `hidePrivateModels || publicVersionsOnly` (`PageQuery.HidePrivate`; model.getAll never sets
`publicVersionsOnly`). It binds nothing. The text search's index request does not read it (only the
query, the level and `take`): the hits are held by the same clause. Nothing else reads it: not the
cursor, the sort, the personal-lead eligibility or the per-row transform; the pinned pages (lead,
official pin) carry the same clause. Node's only cache on the route is the edge cache, keyed on the
request URL, which carries the input. The clause runs against Postgres in
`TestIntegrationModelDownloadable` (the expectations of #11689's pglite test over the same rows); the
clause and its Public hold are held to `gen-models.mjs`'s transcription by the `downloadable-*` golden
fixtures; and `TestDownloadableNodeSourcePinned` fails if the schema line, the block's text or the
number of reads of `downloadable` in getModelsRaw change in the app.

### 15.2.26 A creator's name query (behind a switch, default off)

civitai#11695 made getModelsRaw match a creator's own list by name in SQL: `nameQuery = query &&
(username || user) && !ids ? query : undefined`, and with it no search index call, and
`m."name" ILIKE ${ilikeContains(nameQuery)}` right after the creator filter (ilikeContains,
src/server/utils/ilike.ts: the text with `\`, `%` and `_` backslash-escaped, between two `%`).
`query` keeps its text for every other reader (the official pin's `!input.query`, the personal lead's
eligibility). With `FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY` off (`Ports.CreatorQuery`), such a query
is `input-query` with the safe detail `creator`; on (with `FEED_GO_GETALL_SERVE_INPUT_QUERY`, which reads
`query` at all), `Input.NameQuery` / `PageQuery.NameQuery` compute it. A `query` holding U+FFFD stays
`input-query`, detail `replacement-char` (a lone surrogate the JSON decoder replaced may stand behind
it). `ids` present at all, `[]` included, keeps the search (`!ids`). The clause runs against Postgres in
`TestIntegrationModelCreatorNameQuery`; the `creator-query-*` goldens hold its bind to the generator's,
built with the real ilikeContains.

### 15.2.27 A creator name only the primary has (behind a switch, default off)

getModelsRaw looks the creator up as `(await dbRead.user.findUnique(userFindArgs)) ??
(await dbWrite.user.findUnique(userFindArgs))` and throws throwNotFoundError('User not found') when
both miss; getModelsFeed rethrows the TRPCError, so the route answers 404 NOT_FOUND. With
`FEED_GO_GETALL_SERVE_USERNAME_MISS` on (`ValidateGetAllUsernameMiss` refuses it without the primary
open; eval mode forces it off), a replica miss is read on the primary (`modelfeed.Deps.Primary`): a user
there is the creator filter, none is the app's 404 (`nodeanswer.GetAllUserNotFound`, written by the
server on model.getAll only). A failed primary read is the compute's error. Off, the
`model-username-miss` fallback, as before. The `username-*` goldens hold the read and the bound creator
to the generator's transcription.

### 15.2.28 An API key with no ApiKey row (behind a switch, default off)

On tRPC, an API key the primary has no row for is getSessionFromBearerToken's null
(src/server/auth/bearer-token.ts). resolveSession keeps that null without reading a cookie;
createContext's `isBearerAuth` is false (no `apiKeyId`), so the Origin is checked as for any caller
(isAllowedOriginRequest), and the context is cacheable as a signed-out one. model.getAll is a
publicProcedure, so the app answers it as the request with no credential: the signed-out page on an
allowed Origin, isAcceptableOrigin's 401 elsewhere. With `FEED_GO_GETALL_ANSWER_UNKNOWN_KEY` on
(`ValidateGetAllUnknownKey` refuses it without `FEED_GO_BEARER_AUTH`; it acts only with
`FEED_GO_BEARER_KEY_MISS_FILL`, which reads the primary for a principal-cache miss), such a key
(`auth.UnknownKey`) is no session on model.getAll (`getAllUnknownKey`: keyScopeViewer,
viewerAheadOfInput), and on a refused Origin the origin fallback, detail `bearer-unknown-key`, carrying
the 401 where it is certain (bearerOrigin). Every other key refusal, and every other route, is
unchanged; a `?token=` stays `bearer-query-token`, unread. `createContext.unknown-key.test.ts` runs the
app's real context and session layer over the same cases.

### 15.2.29 A collection's name query (behind a switch, default off)

civitai#11864 widened getModelsRaw's `nameQuery` to `query && (username || user || collectionId) &&
!ids`: the profile folder search (FolderSearchResults, `{ collectionId, query, sort: Newest }`) skips the
search index and gets the clause §15.2.26 describes, `m."name" ILIKE ${ilikeContains(nameQuery)}`, pushed
at the same point (after the creator block, ahead of the collection's semi-join, whose read check and
item filter are §15.2.1's, unchanged; a viewer who cannot read the collection still gets the empty answer
with no page query). With `FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY` off (`Ports.CollectionQuery`), a
non-empty query beside a truthy `collectionId`, no creator and no `ids` key is `input-query`, detail
`collection`; on (with `FEED_GO_GETALL_SERVE_INPUT_QUERY`), it is `NameQuery`, as the creator's. A creator
beside the collection is the creator's shape (its own switch); U+FFFD stays `replacement-char`. The
clause runs against Postgres beside the semi-join in `TestIntegrationModelCollectionNameQuery`; the
`collection-query-*` goldens hold its bind and the collection's to the generator's.

### 15.3 Flags

Only the state each flag runs in production is ported. A `FEED_GO_*` mirror below that reads off is
the `flag-off-state` fallback for every request: the off-state code paths (the 12-image cap, the
version-table base-model filter, the live coverage column, the non-member coverage audience) are not
in this service.

| Flag | Node effect | Here |
|---|---|---|
| `base-model-feed-metrics` | the per-base-model metric tables back a base-model filter (on, no rules, as of 2026-11-15) | `FEED_GO_BASE_MODEL_FEED_METRICS` (default on; off → `flag-off-state`) |
| feature `getAllModelImagesSlim` (Flipt `get-all-model-images-slim`) | 6 images per model by the coverage slice (a 100% threshold rollout as of 2026-11-15: on for every viewer) | `FEED_GO_MODEL_IMAGES_SLIM` (default on; off → `flag-off-state`) |
| `generation-coverage-next`, `generation-loading-open-to-all` | which coverage column `canGenerate` reads, and who is a member (both on as of 2026-11-15: `coveredNext`, every viewer a member) | `FEED_GO_GENERATION_COVERAGE_NEXT`, `FEED_GO_GENERATION_LOADING_OPEN_TO_ALL` (default on; either off → `flag-off-state`) |
| feature `modelMetricPrivacyReadtime` | the read-time metric privacy (`availability: ['public']`, no Flipt key: always on) | always on |
| `model-version-images-skip-tags` | which unused per-entry tags the version cache read attaches | no decoded difference; nothing to do |
| `frame-cache-negative` | frame-cache notFound markers are honoured (on) | markers honoured, as for image frames |
| event decoration flags | as §8 | `FEED_GO_DECORATION_EVENTS`, as §8 (the one event lists Model among its entities) |

### 15.4 The Node sampler (flag `feed-go-shadow-model-getall`, default OFF)

The same mechanism as the gallery's (§7): `src/server/trpc/feed-go-shadow.ts` keeps a table of the
mirrored tRPC procedures (endpoint label, compare URL, flag); `begin` samples a GET of one of them,
unbatched (`model.getAll` is in `NEVER_BATCH_PROCEDURES`), at `FEED_GO_SHADOW_SAMPLE_RATE`; the server
transformer captures the envelope Node wrote; `finish` posts `{ input, headers, node }` to
`/internal/shadow/model.getAll` after a 200, from `setImmediate`, never awaited. It shares
`FEED_GO_SHADOW_URL`, the sample rate and the in-flight cap with the other routes and has its own
per-second bucket of the same `FEED_GO_SHADOW_MAX_PER_SECOND` size. Outcomes are counted in
`civitai_app_feed_go_shadow_samples_total{outcome,feed_endpoint="model-getall"}`, seeded at 0 for every
outcome; the encode counters carry the label too.

### 15.5 Comparison

`shadow.Compare` (§7: annotations applied, referential equalities ignored), classified by
`shadow.ClassifyFlat`, which keys the items by model `id`: `match`, `fields`, `order`, `membership`,
plus `unsupported`, `deadline`, `go_error`. Categories are `items.*.<field>`, `items.*.version.<field>`,
`items.*.images.*.<field>`, `items.*.user.<field>`, `items.*.rank.<count>`, `nextCursor`, truncated at
the same opaque keys (`metadata`, cosmetic `data`, `remixOfId`). The showcase images and the version
are cache entries, emitted in their cached key order (§5).

### 15.6 Measurement

The shadow queue and §10.1's solo-phase method are shared, so the per-endpoint figures read with
`feed_endpoint="model-getall"`. An answer that loaded no model row (`limit` 0, a blocked tag name,
pages the query answered empty) is `served_empty` / `match_empty`, kept out of the served CPU and the
match rate (§13.6):

```promql
sum(rate(feed_go_shadow_phase_cpu_seconds_total{feed_endpoint="model-getall",phase="compute",outcome="served"}[1h]))
  / sum(rate(feed_go_shadow_phase_solo_total{feed_endpoint="model-getall",phase="compute",outcome="served"}[1h]))

sum(rate(feed_go_shadow_compare_total{feed_endpoint="model-getall",result="match"}[1h]))
  / sum(rate(feed_go_shadow_compare_total{feed_endpoint="model-getall",result=~"match|fields|order|membership"}[1h]))

topk(10, sum by (reason) (rate(feed_go_fallback_total{feed_endpoint="model-getall",mode="shadow"}[1h])))
```

### 15.7 Known divergences

- with `FEED_GO_TRPC_ANSWER_MALFORMED` on, its answers carry this service's message where the app's
  differs, and a malformed envelope whose `json` is a primitive is answered 400 where the app answers
  500 (§6.3.1); none is a served answer, so no compare sees them;
- those of §9 that apply (timing: a model's counts or a version published between the two reads;
  the per-viewer event-decoration gap; response headers);
- cache staleness: a stale-while-revalidate entry (basic users, cosmetics, tags) is served here where
  Node, holding the refresh lock, would read it again (the version showcases are revalidated as Node
  does with the miss computation on, §3.1);
- the metric-privacy defaults are read for every row's owner (Node reads the shown models' owners):
  extra reads, the same answer;
- the creator lookup reads the replica only (Node reads the primary next);
- the computed model data and model tags (§3.1) read the same statements as Node's lookups, none of
  which orders the hashes or the tag ids (and the versions only by model and `index`): both sides
  get the database's order for the same plan, which SQL does not promise, so the `hashes` and `tags`
  arrays (and versions sharing an `index`) of a computed miss may be ordered differently from a
  value Node computed at another moment. With write-back on the value Go writes is what both then
  serve;
- with write-back off the model-data lookup reads the replica even for a model a recent write
  flagged (Node would read the primary): only that answer is affected, nothing is written;
- the official models with write-back off: the refresh lock is read, not taken, so two processes can
  both read the replica where Node would let one; a failed replica read falls back where Node's
  catch would answer the page without the pin;
- the blocked tag list is memoized for 30 s as Node memoizes it per pod, in the one memo image.getInfinite
  reads (`feed.BlockedTags`); the two memos refresh at different moments, so a changed list can reach
  this service and a Node pod up to 30 s apart;
- a cursor's date token is read in Postgres' own `CONCAT` form only; any other spelling dayjs accepts
  falls back;
- the collection read permission: Node's read also joins the viewer's accepted invite, which feeds
  only `isCollaborator`, not `read`; it is not read here;
- `newCreators` (§15.2.8): the board is read once per request where Node reads it on every
  `getModelsRaw` call; a board refreshed between two of Node's pages is the one difference;
- `ids` falls back whenever it is present, empty included, while its switch is off (§15.2.4); on,
  an element JS `Number` reads other than as a plain integer falls back (`model-ids`) where Node
  would bind it (a fraction or an id past int4 matches no row there);
- `canGenerate`, `isMatureRestricted` and the level constants come from `internal/modelfeed/basemodels.json`,
  generated by `scripts/feed-go-basemodels.ts` from the Node functions and held to them by
  `scripts/__tests__/feed-go-basemodels.schema-drift.test.ts`: a constants change that is not regenerated fails CI.

### 15.8 Serving (`FEED_GO_SERVE_MODEL_GETALL`, default off)

The public listener routes `GET /api/trpc/model.getAll` to `ServeModelGetAllHTTP`. With
`FEED_GO_SERVE_MODEL_GETALL` off (the default) every request there is the `model-getall-off` fallback:
nothing is computed, no serve slot is taken, and the request is proxied to the Node app as it came
(`feed_go_fallback_total{feed_endpoint="model-getall",mode="serve",reason="model-getall-off"}`). On,
the request runs the gallery route's gates in the same order (the API request policy, the origin
check, a serve slot from the shared `FEED_GO_MAX_IN_FLIGHT` pool, the request budget) and then
`computeModelGetAll`; every fallback of §15.2 is proxied, as for the gallery.

Cache policy: as `computeModelGetAll`'s doc comment states (the shadow compares the header like the
gallery's).

Two switches gate real traffic, both off by default: this one, and the web client's per-user flag that
sends a signed-in browser's `model.getAll` to `/api/trpc-go/model.getAll` (an exact-path route in front
of the app rewrites that path to `/api/trpc/model.getAll` on this service). The client flag alone, with
this switch off, moves the cohort through this service to the Node app unchanged.

Serve slots are SHARED: every public route (since §14.8, three) draws on the one `FEED_GO_MAX_IN_FLIGHT` pool (for the
gallery it stands in for Node's `heavy-image` bulkhead; Node has no bulkhead on `model.getAll`), so a
burst on one route makes the other shed. `feed_go_serve_in_flight` is labelled by the route holding
the slot, and both endpoints' series and `bulkhead` fallbacks are seeded at 0. An answer that loaded
no model row is counted `served_empty`, as in the shadow (§15.6).

Rollout step, before the switch goes on and for as long as it is on: watch the `bulkhead` fallbacks
per endpoint, `sum by (feed_endpoint) (rate(feed_go_fallback_total{mode="serve",reason="bulkhead"}[5m]))`,
with `sum by (feed_endpoint) (feed_go_serve_in_flight)`. A gallery `bulkhead` rate that rises when
model.getAll is served means the shared pool is too small for both: turn the switch off and size it
first.

## 16. `GET /api/v1/models` and `GET /api/v1/models/[id]` (REST, shadow; served only behind `FEED_GO_SERVE_V1_MODELS`, default off)

The public model API: `src/pages/api/v1/models/index.ts` (a `MixedAuthEndpoint`) → `runModelSearch`
(`src/server/services/model-search.service.ts`), and `src/pages/api/v1/models/[id].ts` (a
`PublicEndpoint` behind `withBlockScope`) → `buildPublicModelResponse`. Both build on
`getModelsWithVersions` over `getModelsRaw` (`src/server/services/model.service.ts`). Ported in
`internal/v1models`; compared at `POST /internal/shadow/api/v1/models` and
`POST /internal/shadow/api/v1/models/id`. The public routes exist but compute nothing unless
`FEED_GO_SERVE_V1_MODELS` is on (§16.8).

### 16.1 What the Node path does

1. **Query.** The list parses `modelsEndpointSchema` off `req.query` (`limit` 0–100, default 100;
   `page`; `cursor`; `query`; `types`; `sort`, default Highest Rated; `period`, default AllTime;
   `periodMode`; `baseModels`; `username` through `postgresSlugify`; `nsfw`, `primaryFileOnly` and the
   other `booleanString()`s; `ids`; …). A signed-out caller naming `favorites` or `hidden` is a 401;
   `page * limit > 1000` without a cursor a 429; `query` with `page` a 400. `[id]` parses only the path
   id (`z.coerce.number().int().gt(0).lte(INT4_MAX)`).
2. **Viewer and level.** The list reads a session or an API key; `[id]` reads neither (a block JWT
   only skips the origin cache). The level is `nsfw ? all : PG` on the list, all on `[id]`, PG/PG-13
   in a restricted region on both. No domain cap.
3. **Text search.** A truthy `query` asks Meilisearch for the page's ids (`resolveModelSearchIds`;
   ported, §16.11).
   `query` is `z.string().optional()` (no trim), so only the empty string (`?query=`, `?query`) is
   falsy: the handler then takes the database path exactly as with no `query` (cursor and skip kept,
   no `query && page` 400), and `nextPage` leaves the empty value out (QS.stringify's
   `skipEmptyString`). A repeated `query` is an array, a 400.
4. **The model statement.** `getModelsRaw` resolves the browsing-settings addons at the level
   (`enforceBlockedBrowsingTagsForModels`; `[id]` keeps only `disablePoi`; a `tagname ?? tag` whose
   lowercased name is a blocked browsing tag's answers an empty page there, before any other read),
   looks a `tag` up by its exact name on the replica (`EXISTS` on `TagsOnModels` when found, no
   clause when not), then one statement on the
   replica: `ModelMetric` × `Model` (or one of the three `ModelBaseModelMetric` forms when
   `baseModels` is set and `base-model-feed-metrics` is on), the filters, the sort's ORDER BY and the
   keyset cursor (`getCursorClauses`: a UNION ALL of the equality and the tuple branch for a
   DESC-headed sort, else the OR-chain), `LIMIT take + 1`. The lookahead row's `cursorId` is
   `nextCursor`.
5. **Per model.** Creators (`userBasicCache`, profile pictures), the model data cache (versions,
   their tags from `modelTagCache` → `tagCache`), live paid-access gates; the versions filtered
   (Published, mature versions on a mature-restricted base model, Public only without `ids` or
   `username`, the requested base models), the .com face at an SFW-only level, the addon tags.
6. **Per version.** Paid access (the paid-access cache), showcase images (the images-for-version
   cache, held to a minor/SFW-only model's gallery level, then the showcase filter: the addons' POI,
   minor and tag exclusions), files (the files-for-version cache) plus a linked VAE's primary files
   (replica), model and version metrics and version meta (replica), and the creator's metric
   privacy (cache, then replica) gated on a valid Creator Program membership (cache).
7. **Shaping.** The list (`runModelSearch`) and `[id]` (`buildPublicModelResponse`) differ: `[id]`
   applies `removeEmpty` to each version and file metadata, pins each owned file's download URL with
   `fileId`, drops image `id`s and uses `getBaseUrl()` for download URLs; the list keeps nulls and
   empty arrays, uses the request origin, and passes every image through on `nsfw=true`. Both pick the
   primary file by the default preferences (a version without one is dropped), name each file
   (`resolveModelFileName`), build edge URLs, and give a Training Data file no metadata
   (`publicFileMetadata`).
8. **Training Data listing.** A `Training Data` file is listed only where `trainingDataListing`
   (`src/server/services/training-data-restricted.service.ts`) lists it: the list runs it over every
   item's versions (all their files) inside its shaper (`file.visibility === Public && listed(file)`);
   `[id]` runs it over the body's versions AFTER the origin cache (`withListableTrainingData`), since
   that cache keys on neither the host nor a restriction placed since. Every version listing a
   Training Data file is a candidate; one replica statement reads each candidate's Training Data
   rows with `restricted` (any `CsamReport` naming the owner as subject or secondary user; a POI, minor or
   ToS-violation model; a post image of the version with `needsReview`, `blockedFor` or ingestion
   `Blocked`). A row is refused when `restricted !== false` (NULL included), its virus scan is not
   `Success`, or, off a red-capable host (`isRedCapableHost`: the Host header, lowercased, port
   kept, is SERVER_DOMAIN_RED or an alias), its `metadata.fullyRated` is `false` or its
   `metadata.nsfwLevel` is a number with a bit outside PG|PG-13. A file with no row is listed. The
   read failing leaves every Training Data file out.
9. **Body.** `res.json`: the list `{ items, metadata: { nextCursor, nextPage, currentPage?, pageSize? } }`
   (`nextPage` is the request's query with `cursor` set, on `https://<host>` in production — `page`
   never advances); `[id]` the model object, from the origin response cache
   (`packed:caches:public-model-response:v2:<id>:<level>`, 180 s) when fresh.

### 16.2 What is ported, and what falls back

| Area | Ported | Falls back (reason) |
|---|---|---|
| Query | every key above except those on the right; an empty `query` (falsy: the database path); a truthy `query`, the text search (§16.11); `tag` (ASCII); with `FEED_GO_V1_MODELS_SERVE_TAGNAME` (default off; a shadow sample always), `tagname` (ASCII, `z.string()` as given), which replaces `tag` when present, an empty one leaving no tag filter (modelFeedTagNames: `tagname !== undefined ? [tagname] : tag`, falsy names dropped; pinned by the `list-tagname-*` golden fixtures); unknown keys ignored and kept for `nextPage` (a key named after an `Object.prototype` member, `__proto__`, `constructor`, `toString`, …, is no ordinary unknown key in Node's `req.query`: it falls back as `v1-models-prototype-key`, ahead of the 401/429 answered here, with `FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK` on, default off; `/api/v1/images` does the same, §5.1) | a repeated `query`, or a truthy one with no search backend or (serving) `FEED_GO_V1_MODELS_SERVE_QUERY` off (`v1-models-query`), a text query with `page` (Node's 400), a cursor other than decimal digits or an empty `baseModels` value (each `v1-models-query` too), a text search the search guard did not make (`v1-models-query`), invalid UTF-8 (`v1-models-query-encoding`), a failed search (`v1-models-query-search-failed`), a non-ASCII `tag` or a blocked list holding a non-ASCII name (`v1-models-tag`: Go's lowercasing of such text is not always JS's `toLowerCase`), no cached blocked list (`blocked-tags-*`), every other schema key (`v1-models-<key>`: `tagname` without `FEED_GO_V1_MODELS_SERVE_TAGNAME`, `supportsGeneration`, `checkpointType`, …), a signed-out `favorites`/`hidden` (`v1-models-authed-only`), `limit=0` or over 100 (`v1-models-limit`), the 429 (`v1-models-page-limit`), a Recently Added or unknown sort (`v1-models-sort`), a value `Number()` or zod reads otherwise (`v1-models-input-*`), a cursor Node answers with a 400 or reads through JS's Date parser (`v1-models-cursor`) |
| Viewer | the list signed out, and with `FEED_GO_V1_MODELS_SERVE_CREDENTIAL` a public list request whose API key Node searches as signed out (§16.12), and with `FEED_GO_V1_MODELS_SERVE_SESSION_ANON` a public list request whose session cookie resolves to nobody (§16.13), and with `FEED_GO_V1_MODELS_SERVE_SIGNED_IN` a signed-in session's or full-scope key's user as the viewer (§16.14); `[id]` always (it reads no session), and with `FEED_GO_V1_BEARER_AUTH` an API credential on `[id]` that Node answers with the same body (§16.10) | a list session (`v1-models-session`; a banned one, with `FEED_GO_V1_MODELS_SERVE_SESSION_ANON`, `v1-models-session-banned`); API credentials (`bearer-token`; on `[id]` with `FEED_GO_V1_BEARER_AUTH`, the cases of §16.10; on the public list with `FEED_GO_V1_MODELS_SERVE_CREDENTIAL`, those of §16.12) |
| Statement | all four FROM forms, every sort but Recently Added, both cursor forms, the period bound, types, base models, username, `tag` (the blocked-name empty page, the Tag lookup, its `EXISTS`), ids, earlyAccess, archived, the addons' POI/minor/tag clauses | a username the replica does not hold (`v1-models-username-miss`) |
| Caches | every hit; the paid-access and metric-privacy misses (their lookups are plain replica reads); a tag-name miss with `FEED_GO_COMPUTE_MISSES` (tagCache's lookup, §16.7); the showcase images and their tag ids read exactly as model.getAll reads them (`hydrate.Sources.VersionImages`, §16.7); with `FEED_GO_COMPUTE_MISSES`, in a shadow sample always and on a public request (either route) each behind its own switch (§16.7): a model-data miss (`FEED_GO_V1_MODELS_SERVE_DATA_MISS`), a model-tags miss (`FEED_GO_V1_MODELS_SERVE_TAGS_MISS`), a stale tag name (`FEED_GO_V1_MODELS_SERVE_TAG_NAME_STALE`), a version-showcase miss Node's fetch looks up (`FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS`, §16.9), a version-files miss or stale entry (`FEED_GO_V1_MODELS_SERVE_FILES_MISS`) | each of those four with its switch off or the miss computation off (`v1-models-data-miss`, `v1-models-tags-miss`, `v1-models-tag-name-stale`, `v1-models-showcase-miss`), a lag-flagged model-data miss where model-data is not written back (`v1-models-data-miss`), a files miss with its switch off (`v1-models-files-miss`), a membership miss (`v1-models-membership-miss`), a tag-name miss with `FEED_GO_COMPUTE_MISSES` off, a showcase-images or image-tag-ids miss with it off (`model-images-miss`, `tag-ids-miss`; a failed lookup is `<reason>-failed`), a stale files entry with its switch off (`v1-models-files-stale`), a gallery-settings key Node would rebuild (`gallery-settings-miss`), a held model whose settings carry no level; where one of those misses is a cache GET that failed (not `redis.Nil`: a transport failure, a shard down), that cache's own read-failure reason instead (`v1-models-data-read-failed`, `v1-models-tags-read-failed`, `v1-models-tag-name-read-failed`, `v1-models-files-read-failed`, `v1-models-membership-read-failed`), so a read failure is never counted as a content miss |
| Curated showcases | an uncurated version (§16.9) | a curated version (`v1-models-curated-showcase`), a showcase entry the cache does not hold without the miss computation (`v1-models-showcase-miss`; with it, a replica lookup: a row is curated, a failed read `v1-models-showcase-miss-failed`), an uncurated entry past the cache's hour (`v1-models-showcase-stale`; with the miss computation and `FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS`, a replica lookup as for a miss, unless a recent write flagged its version); a failed showcase cache GET or a failed lag-flag read (with the computation) is `v1-models-showcase-miss-failed` too |
| Shaping | both shapers, the file naming (over a model or version name with non-ASCII text: in a shadow sample always, on a public request with `FEED_GO_V1_MODELS_SERVE_FILENAME`, §16.7), Training Data files' empty metadata | a name the scheme strips non-ASCII text from, with that switch off (`v1-models-filename`) |
| Training Data | the listing on both routes (list: in the shaper; `[id]`: after the build or the cache, a body without `modelVersions` gaining an empty one): the candidates, the statement (`internal/v1models/training_data_listing.sql`, Node's rendered text), the predicate, the red-capable host (SERVER_DOMAIN_RED and its aliases, read as Node reads them) | a sample whose Training Data statement hash is missing or is not this build's, or a public request while the Node builds' published rule sets are not exactly this build's (`v1-models-training-data-drift`, below and §16.8), the statement failing (`v1-models-training-data-unread`, see §16.7), a value of a type a jsonb read does not produce, an absolute-form request line (`v1-models-host`: its host replaces the Host header Node reads), a body or row shape the Node code would throw on (`v1-models-training-data`), non-ASCII text in the Host header or the red host list (`v1-models-host`) |
| Config | | no `NEXT_PUBLIC_IMAGE_LOCATION` or (`[id]`) `NEXTAUTH_URL` (`v1-models-unconfigured-urls`) |

### 16.3 Flags and settings

| Flag / setting | Node effect | Here |
|---|---|---|
| `generation-coverage-next` | which coverage column `supportsGeneration` reads | `FEED_GO_GENERATION_COVERAGE_NEXT`, the mirror model.getAll reads (§15.3; default on, its production value) |
| `base-model-feed-metrics` | the base-model statement forms | `FEED_GO_BASE_MODEL_FEED_METRICS`, likewise shared with §15.3 (default on) |
| `IS_DATAPACKET` | the `[id]` origin cache (180 s) | **Removed** (§20.7): the Node writer is deleted, and this service no longer reads the cache |
| `kysely-hot-reads-11`, `model-version-images-skip-tags` | the same rows by another route; an entry-level field no consumer reads | nothing to do |
| `NEXTAUTH_URL`, `NEXT_PUBLIC_IMAGE_LOCATION` | download and edge URL prefixes | the same variables |
| `FEED_GO_V1_MODELS_SERVE_ALLOW_COMMERCIAL_USE`, `_PAID_ACCESS`, `_SUPPORTS_GENERATION` (feed-go only, default off) | the list's `allowCommercialUse`, `paidAccess` and `supportsGeneration` filters (getModelsRaw's clauses; `supportsGeneration` also runModelSearch's covered-version filter and, on a text query, the search's `canGenerate`/`canGenerateNext` filter) | a shadow sample always computes them (they read no cache, write nothing); a public request only with its switch, off the key falls back with its `v1-models-<key>` reason as before |
| `FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS`, `FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS` (feed-go only, default off; need `FEED_GO_COMPUTE_MISSES`) | an absent gallery-settings key of a minor or SFW-only model (getShowcaseHeldLevels' rebuild); an owner's creator-membership miss (getValidCreatorMembershipMap) | computed as image.getInfinite and model.getAll compute them (`hydrate.Sources.GalleryHolds`, `CreatorMembershipsComputed`, written back only as `FEED_GO_CACHE_WRITEBACK` lists them), in the shadow and served alike, except that a shadow sample keeps the membership fallback while creator-memberships is written back (a sample writes nothing); off, `gallery-settings-miss` / `v1-models-membership-miss` as before |
| `FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM`, `_ANSWER_SORT`, `_ANSWER_INPUT_BOOL`, `_ANSWER_IDS`, `_ANSWER_QUERY` (feed-go only, default off) | the list's 400 to a query `modelsEndpointSchema` rejects (`{ error: ZodError }`): an enum string or `allowCommercialUse` element, a sort outside ModelSort, a booleanString, an `ids` part Number() reads as NaN, a repeated `query`; `_ANSWER_QUERY` also the handler's 400 to a text query with `page` | written here (fixed answer, `internal/v1models/issues.go`) from the schema's own issue objects projected into `schemas.json` (`modelsEndpointIssues`), only when every other key reads cleanly and only for the kinds whose switch is on; off, each keeps its old reason. Not ported, with a narrower reason while the switch is on: a repeated `types`/`status` with a bad element (`v1-models-input-enum-array`), an `ids` part that is a number but not plain digits, or non-ASCII (`v1-models-ids-number`). A non-ASCII booleanString is the `v1-models-input-bool` fallback with every switch off (JS lowercases it differently from Go, so the app answers 400 where this port served) |
| `FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED` (feed-go only, default off) | getModelsRaw's 400 to `sort=Recently Added` without a collection (`handleEndpointError`: `{"message":…}`, `no-store, max-age=0`) | written here without a text query; with one (its search runs first) `v1-models-sort-recently-added-query` |
| `FEED_GO_V1_MODELS_SERVE_QUERY_CURSOR` (feed-go only, default off) | a text query's cursor Number() reads as NaN or negative is search offset 0 | read as 0 here; any other non-digit cursor `v1-models-query-cursor` |
| `FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS` (feed-go only, default off; needs `FEED_GO_V1_MODELS_SERVE_ORIGIN`) | withBlockScope's `normalizeOrigin` (`new URL(raw)`, `${protocol}//${host}` lowercased, null when it throws) over the allow-list entries and the request's Origin | three more shapes decided as WHATWG decides them: a special scheme's host already in canonical dotted-decimal IPv4 form (four octets 0-255, no leading zeros; serialized unchanged), a `,` in a special scheme's host (not a forbidden domain code point, kept as written: two origins pasted into one allow-list entry put it there), and a port holding a non-digit before the path (`new URL()` throws: the entry is skipped, as Node skips a null). Every other numeric host (a leading zero, fewer than four parts, hex, an octet past 255) stays unknown. The allow-list warning counts unknown entries by check (`by_check`). Off, an allow-list holding one is `v1-models-origin-list`, an Origin `v1-models-origin-unparsed` |
| `FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS` (feed-go only, default off; inert without `FEED_GO_V1_MODELS_ID_SERVE_METHODS`) | PublicEndpoint has no method gate: a PUT, PATCH or DELETE runs the handler as a GET does (civitai.com 2026-12-01: each the GET's 200) | a bodyless one is computed as a GET; a request with a body stays `method` (Next's body parser reads it first) |
| `FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT` (feed-go only, default off; needs `FEED_GO_V1_MODELS_SERVE_ORIGIN`; inert without `FEED_GO_V1_MODELS_ID_SERVE_METHODS`) | a browser's CORS preflight carries an Origin: withBlockScope's setBlockCors answers it itself (204, its own CORS headers) only for an origin its originAllowed accepts, and otherwise passes it through untouched to PublicEndpoint, whose addCorsHeaders (allowCredentials off) never reads the Origin and writes the preflight's 200; production preflights from browsers are this shape | a bodyless OPTIONS with no Authorization whose Origin the GET's block-app decision (`v1models.BlockOrigins.Allowed`) does not accept gets the same 200 a preflight without an Origin gets (fixed answer `v1-models-id-method`); an accepted origin stays `method` (the 204 is not written here), an Origin that decision does not make keeps its own reason (`v1-models-origin-unparsed`, `-list`, `-session`), a bearer or a body stays `method` |
| `FEED_GO_V1_MODELS_SERVE_TAG_UNICODE` (feed-go only, default off) | enforceBlockedBrowsingTagsForModels' `isBlockedTagName(tagname ?? tag, blocked.map((t) => t.name.toLowerCase()))`: JS's toLowerCase on both sides | made with `feed.JSLower` (`feed.BlockedTags.BlockedNameMatch`): the simple case mapping, U+0130's two-code-point lowercase; a name or tag holding a code point Go's Unicode tables do not assign, or a U+03A3 whose final form JS decides by its neighbours where it could matter, is still `v1-models-tag`. Off, a non-ASCII tag or a blocked list holding a non-ASCII name is `v1-models-tag` |
| `FEED_GO_V1_MODELS_ANSWER_MALFORMED` (feed-go only, default off) | the list's 400 to a query `modelsEndpointSchema` refuses (`{ error: ZodError }`, right after the authedOnly 401): a key no query-string value passes (`browsingLevel`, `collectionId`, `collectionTagId`, the licensing booleans, `pending`, `disablePoi`, `disableMinor`, `isFeatured`, `poiOnly`, `minorOnly`, the `excluded*` lists), a repeated scalar key, `limit`/`page`/`rating` that Number() reads outside the schema, an enum value outside its enum (a repeated `types`/`status` included), a lone `fileFormats` or `collectionItemStatus` or a bad element of one, a NaN `ids`/`modelVersionIds` part, a booleanString word stringbool refuses | written here (fixed answer `v1-models-malformed`, `internal/v1models/malformed.go`) with the app's own body, byte for byte (operator decision 2026-12-01: Node's exact error body): every issue the query raises is the schema's own object projected into `schemas.json` (`modelsEndpointIssues`: `invalid`, `repeated`, `item`, `bounds`, `enumArray`), in shape order, so the request is answered only when every key it names is decided here, and only when it would otherwise be handed back (under the reason it had). An answer that already stands (the authedOnly 401, `issues.go`'s 400s) stands; a key named after an Object.prototype member, a non-ASCII number, Number()'s `Infinity` (its issue names the value) and a boolean with whitespace keep the fallback. Pinned against the app's own stack: `testdata/golden/v1-models-malformed/status.json` |
| `FEED_GO_V1_MODELS_ANSWER_CURSOR` (feed-go only, default off) | getModelsRaw's parseCursor 400 (`handleEndpointError`: `{"message":…}`, `no-store, max-age=0`) to a database-path cursor: a token count other than the sort's, a Date cursor (a scalar for a multi-field sort), a token on parseInt's branch that is NaN or outside 0 .. INT4_MAX | written here (fixed answer `v1-models-cursor-refused`) with the app's message, byte for byte, the first throwing token quoted (printable ASCII only); a cursor whose earlier date token `dayjsUTC` does not read is `v1-models-cursor` as before. Same golden |
| `FEED_GO_V1_MODELS_SERVE_FILTERS`, `_SERVE_AVAILABILITY`, `_SERVE_USER` (feed-go only, default off each) | the list's `hidePaid`, `onSale`, `checkpointType`, `fileFormats` (a repeated key; one value is the schema's 400), `modelVersionIds` and `rating` (parsed, never read by getModelsRaw); `availability` (its clause in place of `!= 'Private'`, and getModelsRaw's throwAuthorizationError 401 to a Private listing that is not the viewer's own); `user` (z.string(), not slugified: the lookup of `username \|\| user`, and hidePrivateModels' `!user`) | computed as getModelsRaw computes them (`internal/v1models/filters.go`): the clauses in Node's order and text, Hide Paid's free-version arm held to Public while hidePrivateModels, the gated versions (getModelPaidAccessGates' `versionIds`) dropped from the card and its paid chip unset, `modelVersionIds` narrowing the card's versions; the Private 401 as `handleEndpointError` writes it (fixed answer `v1-models-availability-private`, `no-store, max-age=0`, after the user lookup's 404). A shadow sample always computes them. Still handed back: `availability=Private` on a caller's own list (`v1-models-availability-own-list`: searchViewer's privateListing searches a narrower credential's own list signed out), and a value this port does not read as the app does (its `v1-models-<key>`). Pinned against the Node handler: the `list-filter-*` golden fixtures |
| `FEED_GO_V1_MODELS_SERVE_TAGNAME` (feed-go only, default off) | the list's `tagname` (`z.string()`, no trim or case change): modelFeedTagNames' `tagname !== undefined ? [tagname] : tag`, so a present `tagname` replaces `tag` in either order and an empty one leaves no tag filter; the name then goes where `tag`'s goes (the blocked-name test, getModelsRaw's lookup by name, citext-matched on the replica, and its `EXISTS` on `TagsOnModels`; one name no tag has adds no clause, so the unfiltered page is served) | computed as for `tag` (`internal/v1models/query.go`). A shadow sample always reads it. Still handed back: a repeated `tagname` (`v1-models-input-duplicate`: the schema's 400) and a non-ASCII one without `FEED_GO_V1_MODELS_SERVE_TAG_UNICODE` (`v1-models-tagname`). Pinned against the Node handler: the `list-tagname-*` golden fixtures |
| `FEED_GO_V1_MODELS_SERVE_IDS_NUMBER` (feed-go only, default off) | an `ids` part Number() reads as an integer within int4 in another spelling than plain digits (`+5`, `5.0`, `1e3`, `0x10`, `-5`, an empty part's 0): getModelsRaw binds it into `mm."modelId" IN (…)` as it is | read as that id here (`idsParam`); a fraction or an integer outside int4 (the app's 500 from the database) is handed back as `v1-models-ids-db-error`; Infinity (the schema's 400 naming it) and non-ASCII text stay `v1-models-ids-number` |
| `FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING` (feed-go only, default off) | a list query with a `%` not followed by two hex digits: Next's `req.query` (URLSearchParams) keeps the `%` | every reader of the list query decodes it so (`v1models.ParseSearch`, `feed.ParseSearchLenient`: the port, the own-list keys, the `etag` check); bytes that decode to invalid UTF-8 are handed back as `v1-models-query-utf8` (the decoders replace them differently), unless `FEED_GO_V1_MODELS_SERVE_QUERY_UTF8` |
| `FEED_GO_V1_MODELS_SERVE_QUERY_UTF8` (feed-go only, default off; needs `FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING`) | a list query whose escaped bytes decode to invalid UTF-8: Next's `req.query` (URLSearchParams) percent-decodes, then "UTF-8 decode without BOM": each maximal invalid subpart is one U+FFFD (civitai.com 2026-12-02: `zz=%E2%82x%F0%9F%98%ED%A0%80` echoed in nextPage as `%EF%BF%BDx%EF%BF%BD%EF%BF%BD%EF%BF%BD%EF%BF%BD`) | every reader of the list query decodes it so (`feed.ParseSearchReplacing`, `feed.DecodeUTF8WHATWG`: the Encoding Standard's UTF-8 decoder; Go's `utf8.DecodeRune` and `strings.ToValidUTF8` each count the replacements differently), then the value is read as any other text; a pair holding a raw byte outside ASCII (no escape) stays `v1-models-query-utf8` (what the app reads for it depends on how the request line was decoded, not decided here) |
| `FEED_GO_V1_MODELS_ID_ANSWER_ID` (feed-go only, default off; `[id]` only) | the `[id]` handler's `z.coerce.number().int().gt(0).lte(2147483647)` over the path segment and its 400 (`{ error: z.prettifyError(err) }`, before it sets `private, no-store`: PublicEndpoint's Cache-Control) | read as the schema reads it (`v1models.ParseIDAnswered`): an integer in 1 .. INT4_MAX in any spelling Number() takes is served, a refused segment is answered with zod's own text, byte for byte (fixed answer `v1-models-id-invalid`: NaN, ±Infinity, a fraction, below 1, above INT4_MAX, past Number.MAX_SAFE_INTEGER either way); a non-ASCII segment and one ParseFloat cannot read are handed back as `v1-models-id-unread` |
| `FEED_GO_V1_MODELS_ID_ANSWER_LAG_FLAGGED` (feed-go only, default off; `[id]` only; needs `FEED_GO_V1_MODELS_ANSWER_NOT_FOUND`) | the `[id]` handler's model statement reads the replica whatever the model's lag flag (`lag-helper:model:<id>`) says, so an id it finds no row for is its 404 even while the flag is set | answered with the same 404 instead of handed back (`v1-models-not-found`, logged detail `lag-flagged`; operator decision 2026-12-02, "Go answers 404 too"). Both services read a replica, so for a moment after a write they may disagree; a flag this service cannot read (`lag-unread`) is still handed back |
| `FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED` (feed-go only, default off; `[id]` only; needs `FEED_GO_V1_MODELS_ANSWER_NOT_FOUND`) | the deleted `[id]` handler answered every empty `getModelsWithVersions` with its 404 (`items.length === 0`), a statement row the transform then drops included: no model data (`if (!data) return null`), or no version left after `isCardVisibleVersion` (none Published, or only mature ones on a base model restricted for models) | answered with the same 404 instead of handed back (`v1-models-not-found`, logged detail `rows-dropped`). Node's own answer for such a row is the golden `detail-not-found-no-published-version` (body and status, recorded from the handler before its deletion; its header case was added after, from the same wrapper path). It reads nothing new: the drop is decided by the caches Node read, the data-cache miss already gated by the model's lag flag as Node's lookup is |
| `FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT` (feed-go only, default off; both model routes, a public request on a hand-back-off route only) | the Training Data listing, which feed-go answers only while the Node app's published rule set is exactly this build's (`v1-models-training-data-drift`, §16.8); on a hand-back-off route (`FEED_GO_HANDBACK_OFF`, or a request carrying `X-Feed-Go-No-Handback`) that fallback is the hand-back-off 503 (§20) | a body with a Training Data candidate while nothing vouches for this build's rules is answered with every Training Data file left out (by no rule, nothing read: Node's own fail-closed `none`, `file.type !== 'Training Data'`), counted `training_data_omitted`, never replayed for parity (`skipped_training_data_omitted`). A route that hands back to the app, a shadow sample, and the switch off keep the fallback. See §16.8, "A rules drift on a hand-back-off route" |
| `FEED_GO_V1_MODELS_SERVE_USERNAME_MISS` (feed-go only, default off; needs the primary open: `FEED_GO_COMPUTE_MISSES` and a `FEED_GO_CACHE_WRITEBACK` cache that reads it) | getModelsRaw reads the username on dbRead, then dbWrite, and throws its 404 when neither has it | the primary is read after a replica miss: a user found there is listed, none found is the 404 (fixed answer `v1-models-user-not-found`); with a text query that 404 is `v1-models-username-miss-query` |

### 16.4 The Node sampler (flag `feed-go-shadow-v1-models`, default OFF)

**Historical for `[id]`:** the Node implementation of `GET /api/v1/models/[id]` is deleted (§20.7), and
its sample with it (its credential descriptions, `FEED_GO_SHADOW_V1_MODELS_CREDENTIALS`, and its REST
corpus-only samples). What follows still holds for the list, and describes `[id]`'s sample as it ran.

One flag for both routes, sampled through the REST sampler of §13.4 (`beginFeedGoShadowV1Models`,
`captureFeedGoShadowRest`), with its own per-second bucket per route and the shared rate and
in-flight cap. A request with an API credential is counted (`skipped_credential`) and never sent,
unless the Node app runs with `FEED_GO_SHADOW_V1_MODELS_CREDENTIALS=true` (default off): then an
`[id]` request's Authorization credential is sent described, never forwarded (§16.10). The list
never samples one. With `FEED_GO_SHADOW_CORPUS_ONLY_RATE` above 0 (default off), a fraction of the
`[id]` ones still skipped is sent for the eval capture only, the credential taken out (§19.6 T4).
The list route does not sample a signed-in caller: feed-go answers every one with a fallback
(`v1-models-session`). A text `query` is sampled only with `FEED_GO_SHADOW_V1_MODELS_QUERY=true` on the
Node app (default off; the sampler decides, `beginRest`); an empty `query` is no text query, to the
sampler as to the handler, so it is always sampled. Both routes finish every sampled
request in a `finally`, so one that answers other than 200 is counted `skipped_status`. The sample
carries the response's headers of `FEED_GO_COMPARED_REST_RESPONSE_HEADERS`, marked
`responseHeaderSet: "rest"` (§16.8).
Outcomes are `civitai_app_feed_go_shadow_samples_total{feed_endpoint="v1-models"|"v1-models-id"}`.

### 16.5 Comparison and measurement

`shadow.CompareJSON` as in §13.5. The list classifies by `items[].id` (models); `[id]` has one model,
so a difference is `fields`, and a not-found answer against Node's 200 is `membership`. The response
headers compare as their own result (§7, `feed_go_shadow_response_total`), against the headers the
public route writes (§16.8).

The `[id]` origin cache: on a miss Node builds the body and awaits its write before answering, and
the sample is posted only after the answer, so reading the cache here would mostly find the entry
Node wrote for the sampled request and compare Node's answer with itself. An entry younger than
`v1models.NodeBuiltWindow` (15 s) is therefore ignored and the body built: Node's side was a build
(of this request, or of one at most 15 s earlier), so the comparison measures the port, and it is
counted as a build (`served` / `match`). The window covers the longest sample timeout
(`FEED_GO_SHADOW_TIMEOUT_MS`, at most 10 s) plus the compare queue. An older entry is one Node also
served from the cache: it is read, compute outcome `served_cached` and result `match_cached`, kept
apart from `served`/`match` like a trivial answer (§13.6) since it costs a cache read on both sides. Read
the go/no-go per endpoint with §13.6's queries and `feed_endpoint="v1-models"` or `"v1-models-id"`.

### 16.6 Parity evidence

The golden fixtures (`testdata/golden/v1-models`, written by `gen-v1-models.mjs`) hold a request and
the world it reads. `src/server/__tests__/feed-go-v1-models.golden.test.ts` runs the REAL route
handlers over each world (only I/O mocked: the model statement, the caches' fetch, the small replica
reads) and requires the fixture's `expect.body` to be the exact bytes `res.json` writes and
`expect.sql` the statement it builds; `internal/v1models/golden_test.go` requires the same bytes and
the same statement (text and bound values) from Go.

The Training Data statement is held to Node in two more ways: the golden fixtures pin its text and
candidates (`expect.trainingDataSql`), and
`src/server/services/__tests__/feed-go-training-data-listing.parity.test.ts` requires the embedded
file to be, byte for byte, the text Node's builder (`trainingDataListingSql`) renders (re-render it when the restriction legs
change) and runs both on Postgres (PGlite), one Training Data file per
refusal reason, requiring the same rows. The predicate over the rows is pinned per rule by
`internal/v1models/trainingdata_test.go`.

**Drift.** feed-go and the Node app deploy separately, so a Node change to the rules would otherwise
leave feed-go listing by the old ones. The rules are two parts: the statement (the restriction legs) and the JS decision over its rows (`trainingDataServableOnHost`, the
`restricted !== false` and virus-scan tests, the listed predicate). Every model sample carries the
Node build's rule set id, `<sha256 of the statement text>;rules=<TRAINING_DATA_LISTING_RULES_VERSION>`
(`trainingDataListingRulesId`, header `x-feed-go-training-data-sql`, added by the sampler); a body
with a Training Data candidate is answered only when it equals this build's
(`v1models.TrainingDataSQLHash`: the embedded copy's hash and `TrainingDataRulesVersion`), and falls
back (`v1-models-training-data-drift`) when it differs or is absent, before anything is read. A body
with no Training Data file needs no id. A public request carries no such id (§16.8): there the id is
the one the Node app published (`v1models.TrainingDataRules`, written by the jobs pool's build). `feed-go-training-data-listing.parity.test.ts` records, per
version, the SHA-256 of exactly: `training-data-visibility.ts`, the body of `trainingDataListing`
between its `feed-go-rules` markers (the owner/moderator return, the candidate filter, the read, its
fail-closed return and the predicate), and the values of `sfwBrowsingLevelsFlag` and
`ScanResultCode.Success`. It fails when that changes without a bump, and requires the Go constant to
equal Node's. Outside the hash: the call sites' inputs, `isRedCapableHost(req.headers.host)` in
`src/pages/api/v1/models/[id].ts` and in `model-search.service.ts` (`redCapable`), and feed-go's
`redCapable`; a change there needs the same bump by hand (the test's failure message lists them).
Known limit: a version bump that is not ported to Go passes every check; nothing compares the two
decisions' behaviour beyond the golden fixtures.

### 16.7 Known divergences

- response headers (§16.8): the sampler forwards only the `civ-token` session cookies, so a sample
  whose only session cookie is the legacy next-auth one reads as cookieless here while Node chose its
  credentialed Vary: a `header:vary` mismatch the shadow cannot avoid (the served path sees the real
  Cookie header and computes the same Vary as Node, or falls back on the list);
- the download file name of a model or version name with non-ASCII text: `resolveModelFileName`
  strips the model name out of the version name with `new RegExp(…, 'gi')`, whose case-insensitive
  match (non-Unicode mode) compares each UTF-16 unit's Canonicalize (the engine's `toUpperCase`
  through its ICU: a newer Unicode than Go's `unicode` package carries), then trims with the
  engine's whitespace set. Go reads both from `internal/v1models/jscanon.json`, written from the
  Node engine itself by `testdata/golden/gen-v1-filenames.mjs` (every entry checked there against
  the RegExp engine), so ASCII text is matched directly and other text by Node's own table.
  `src/server/services/__tests__/feed-go-js-canonicalize.parity.test.ts` recomputes the table in
  the Node the app tests run on and fails when a Node upgrade moves it (rerun the generator). Served
  with `FEED_GO_V1_MODELS_SERVE_FILENAME` (default off; a shadow sample always computes it); off,
  such a name falls back (`v1-models-filename`). The naming itself is held to the real Node
  functions by `testdata/golden/v1-filenames/cases.json` (`TestReplaceInsensitiveIsNodes`,
  `TestResolveFileNameNonASCIIIsNodes`). Known limit: between a Node upgrade that moves a case
  mapping and the regenerated table's release, a name using that code unit is named by the old
  table. The other lowercasing steps of the naming (the collision key, the generic-name test, the
  `-inpainting` check) use Go's `strings.ToLower` on the stored file names, as before: a file name
  whose JS `toLowerCase` differs from it (e.g. U+0130) can still be named differently;
- the Training Data statement failing: Node leaves every Training Data file out (fails closed);
  here it falls back (`v1-models-training-data-unread`). Whether Node's own read failed is not
  known here, so answering Node's fail-closed body would differ from Node's whenever only this read
  failed, while a fallback can neither list a file Node left out nor differ from Node's answer;
- `superjson.Plain` escapes U+2028/U+2029 where `JSON.stringify` writes them raw (same decoded
  value; the comparator decodes);
- a cursor timestamp's fraction is padded to three digits before it is read, as parseCursor's
  `normalizeCursorTimestamp` does (`.25` is 250 ms); a date-like token outside that
  `YYYY-MM-DD HH:mm:ss.f` shape keeps dayjs's own reading of the fraction as a millisecond count;
- the caches are read, and (but for the version images and their tag ids below, and the model data
  and model tags a public request writes back) never refilled or revalidated, and the answer serves
  what Node's cache held milliseconds earlier (`stats.*` and `nextCursor` noise on busy lists). A
  stale entry Node would revalidate falls back unless its switch is on (tag names, below).
  The miss switches (each default off, each refused at startup without `FEED_GO_COMPUTE_MISSES`)
  decide a public request on either route; a shadow sample computes every one of these misses
  whenever `FEED_GO_COMPUTE_MISSES` (§3.1) is on, and writes nothing, so the shadow compares the
  computed answer before it is served (`v1models.Deps.misses`). Per cache, a miss:
  - tag names (`basic-tags`): with `FEED_GO_COMPUTE_MISSES` (§3.1) named by tagCache's own lookup on
    the replica (`SELECT id, name FROM "Tag"`), nothing written back; off, it falls back. A stale
    entry (past tagCache's day; staleWhileRevalidate) is named the same way with
    `FEED_GO_V1_MODELS_SERVE_TAG_NAME_STALE`: that is the answer of the Node reader that wins the
    revalidate lock (its lookup reads dbRead), where a reader that loses it serves the stale name.
    Nothing is written or locked: Node's many other tagCache readers keep revalidating the entry.
    Off, it falls back (`v1-models-tag-name-stale`);
  - model data (`data-for-model-2`): a miss (no key, a bust's debounce marker, an undecodable value)
    is computed with `FEED_GO_V1_MODELS_SERVE_DATA_MISS` with the cache's own lookup, model.getAll's
    (`hydrate.Sources.ComputeModelData`: the versions in `(modelId, index)` order, the SHA256 model
    hashes; a model with no version left out). On a public request with model-data in
    `FEED_GO_CACHE_WRITEBACK`, each miss Node would write back (no key or an undecodable value;
    never a debounce marker or a failed GET) is written as model.getAll writes it (Node's bytes, SET
    NX, a day's EX), and a missed model whose `lag-helper:model:<id>` flag is set is read on the
    primary (`lagAwareDB`), as Node's lag-aware lookup reads it. Without that write-back (or in a
    shadow sample) the lookup reads the replica, so a flagged missed model still falls back
    (`v1-models-data-miss`). A flag read that fails (no flag found set) falls back as
    `v1-models-lag-flag-failed`, a miss that is a failed cache GET as `v1-models-data-read-failed`
    wherever it falls back, and a failed lookup is `model-data-miss-failed`: a read failure never
    reads as the content miss. `TestServeListLagFlagReadFailure` pins the read-failure reasons.
    Evidence: `list-data-miss-computed` (a cold fixture: the record is the lookup's transcription,
    the answer the real handler's), `TestServeListComputesModelDataMiss` (a computed miss gives
    the bytes a cache hit of the same record gives; off, no computation, or a lag flag without
    write-back: the fallback), `TestServeDataMissWrittenBackAndLagAware` (the written bytes are
    msgpackr's for the same record, a request reading Node's bytes answers identically, a flagged
    model is read on the primary) and `TestListDataMissShadowAndServeSwitches`;
  - model tags (`model-tags`): computed with `FEED_GO_V1_MODELS_SERVE_TAGS_MISS` with
    modelTagCache's lookup on the replica (`hydrate.Sources.ComputeModelTags`; Node's fetch reads
    dbRead), for the models the data cache answered: `{modelId, tagIds}`, or the notFound marker for
    a model with no tag. With model-tags in `FEED_GO_CACHE_WRITEBACK` a public request writes each
    miss Node would write back, as model.getAll writes it. A failed GET among the asked models
    computes nothing (`v1-models-tags-read-failed`). The lookup has no ORDER BY (Node's findMany
    sends none), so the tag order is the replica's row order, in Node's own lookup as here; once
    written, both read the written order. Off, it falls back (`v1-models-tags-miss`). Evidence:
    `list-cache-misses-computed` (model tags cold, one tag name stale), `TestServeComputesModelTagsMiss`
    (msgpackr's bytes for the record, a day's EX, Node's bytes and the computed entry answer alike, a
    debounce marker looked up and not written), `TestServeTagNameStaleNamed`,
    `TestV1ModelsMissSwitchesAreSeparate`;
  - version images (`images-for-model-version-2`) and their images' tag ids (`tag-ids-for-images`):
    read by model.getAll's own read, `hydrate.Sources.VersionImages` (getImagesForModelVersionCache:
    the appendFn's minor and selectable-level filter, then every remaining image's tag ids, read with
    the tag cache's 8 h ttl as Node's appendFn reads them). On top of it this route applies only the
    hold (holdShowcaseImages: a minor or SFW-only model's images at its gallery level) and then the
    showcase filter (getShowcaseImageFilter, the excluded tags tested against each image's `tags`; while
    any tag is excluded an image with no `tags` list is hidden, as Node's `image.tags != null`), in
    Node's order. With `FEED_GO_COMPUTE_MISSES` (§3.1) a miss of either is computed by the cache's
    own lookup and a stale entry revalidated as Node's fetch revalidates it; with write-back on for
    that cache (`version-images`, `tag-ids` in `FEED_GO_CACHE_WRITEBACK`) the computed entries are
    written back, as model.getAll's are, and a stale entry whose revalidation lock another process
    holds is served, as Node serves it. Off, a miss falls back and a stale entry is served (as on
    model.getAll), where a Node process that took the lock would answer the revalidated one: with
    the switch off, a busted showcase (an image taken down or edited) can be served until a Node
    reader refreshes the entry, up to the entry's 2-day expiry. Flip it off knowing that;
  - version files (`files-for-model-version-2`): with `FEED_GO_V1_MODELS_SERVE_FILES_MISS` a miss
    (no key, a debounce marker, an undecodable value) is computed with filesForModelVersionCache's
    lookup on the replica (`hydrate.Sources.ComputeVersionFiles`: `fetchModelFilesForCache`'s
    `modelFileSelect` columns, the enums as their names, the jsonb metadata parsed in its text's key
    order and moved last, then the `hashes` relation; no ORDER BY, as Prisma sends none), and a
    stale entry (past the cache's day; staleWhileRevalidate) is revalidated as Node's fetch
    revalidates it. With version-files in `FEED_GO_CACHE_WRITEBACK` a public request writes each
    miss Node would write back (Node's bytes, SET NX, two days' EX, the notFound marker for a
    version with no file included) and takes Node's revalidate lock (`cache-lock:<key>:<id>`, SET NX
    EX 10) for a stale entry: won, the entry is looked up and overwritten, then the lock released;
    held elsewhere, the stale entry is served, as Node's lock loser serves it. Without write-back,
    or in a shadow sample, every stale entry is looked up and nothing is written or locked. The
    answers are never kept in process (Node keeps no L1 for this cache). A failed GET in the read
    computes nothing (`v1-models-files-read-failed`), a failed lookup is
    `v1-models-files-miss-failed`. Off, both fall back (`v1-models-files-miss`,
    `v1-models-files-stale`). Evidence: `list-files-misses-computed`, `TestServeComputesVersionFilesMiss`,
    `TestServeVersionFilesStale`, `hydrate.TestComputeVersionFilesWritesNodesBytes` (msgpackr's
    bytes for the record and the marker);
  - creator membership (`creator-membership-valid`): falls back. Its origin parses subscription
    products with the app's tier key (as model.getAll's does).

### 16.8 Serving (`FEED_GO_SERVE_V1_MODELS`, default off) and the response headers

**Routes and switch.** With `FEED_GO_V1_FALLBACK_URL` set, the public listener routes
`GET /api/v1/models` to `ServeV1ModelsHTTP` and everything under `/api/v1/models/` to
`ServeV1ModelsIDHTTP` (`internal/server/v1models_serve.go`); unset, those paths are not mounted.
With `FEED_GO_SERVE_V1_MODELS` off (the default) every request there is the `v1-models-off` fallback:
nothing is computed, no serve slot is taken, and the request is proxied as it came
(`feed_go_fallback_total{feed_endpoint="v1-models"|"v1-models-id",mode="serve",reason="v1-models-off"}`).
The switch on without `FEED_GO_V1_FALLBACK_URL` fails startup.

**The fallback upstream.** The Node pool that answers `/api/v1` today is not the one behind
`FEED_GO_FALLBACK_URL` (the tRPC routes'), so the model routes proxy to their own upstream,
`FEED_GO_V1_FALLBACK_URL`, with the same proxy (`cmd/feed-go/proxy.go`: original Host and query,
forwarding headers, its own idle pool, `feed_go_fallback_proxy_errors_total`). Its value is
deployment config. Every answer carries `X-Feed-Go-Served` (`go` or `node`), as on the tRPC routes.

**The gates, in order** (the model.getAll route's, §15.8, for a REST answer):

1. The API request policy (§6.2): a blocked region is `region-blocked` and the Node app answers its
   own 451 (written here with `FEED_GO_ANSWER_REGION_BLOCKED`); a crawler's user agent is
   `crawler-user-agent`. There is no origin check: the REST routes
   answer any origin (`Access-Control-Allow-Origin: *`).
2. A serve slot from the one shared pool (`FEED_GO_MAX_IN_FLIGHT`, §6.1; `bulkhead` past it), and the
   request budget (`deadline`), as every public route; `feed_go_serve_in_flight` and the `bulkhead`
   series are seeded per model endpoint. A client that leaves is `canceled` and not proxied.
3. The checks no Node read can answer, before the port runs: not a GET (`method`) and, with
   `FEED_GO_V1_BEARER_AUTH` off (and on the list always), any API credential, an Authorization
   header of any value or a `?token=` (`bearer-token`), in the shadow too (`v1ModelsPreflight`; on
   `[id]` with it on, the credential is decided after the checks below, §16.10); then, on the public route only (`v1ModelsServeOnly`), a conditional request (`If-None-Match` or
   `If-Modified-Since`) whose `If-None-Match`, `If-Modified-Since` or `Cache-Control` is sent on
   more than one line or holds a byte outside ASCII (`v1-models-conditional`: Node joins repeated
   lines, and JS reads non-ASCII text by rules not ported; every other conditional request is
   answered here, below); on the list, a cookie under
   any session cookie name, the legacy next-auth one included, valid or not
   (`v1-models-session-cookie`: the list serves signed-out callers only; read instead, on a request
   carrying no API credential, with `FEED_GO_V1_MODELS_SERVE_SESSION_ANON`, §16.13) and an `etag` query value
   (`v1-models-etag`: MixedAuthEndpoint checks it against the database and may add X-Expires); on
   `[id]`, an `Origin` header (`v1-models-origin`: withBlockScope adds its CORS headers for an origin
   on the block-app allow-list, which lives in the database; decided here instead with
   `FEED_GO_V1_MODELS_SERVE_ORIGIN`, below, "An Origin"). Of these the sampler forwards only
   the session cookie and the query, so in the shadow a list sample with a session cookie or an `etag`
   query is still computed and its body compared; its headers too, except an `etag` query's (Node may
   add X-Expires from its database): `uncompared` (`v1ModelsHeadersUnknown`).
4. The port, with every fallback of §16.2 (unsupported inputs, cache misses, a list session); serving,
   `[id]` reads every origin cache entry within its TTL as Node's handler does (the shadow alone skips
   one younger than `NodeBuiltWindow`, §16.5), and a not-found `[id]` falls back
   (`v1-models-not-found`) unless it is answered with Node's 404 (below, "Not found"). The Training Data
   listing runs exactly as in the shadow (§16.2, the same compute), with one difference by design: the
   statement-hash header that vouches for this build's rules (`x-feed-go-training-data-sql`) is read
   only off a Node sample, never off a public request (there it would be the client's). On a public
   request the vouch is what the Node app publishes instead: the `training-data-rules-live-writer` job
   (`src/server/jobs/training-data-rules-live-writer.ts`, every minute, on the pool that runs the app's
   jobs) writes its build's rule set id (`trainingDataListingRulesId`) as a field of the cache-cluster
   hash `feed-go:training-data-rules-live` (`REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE`,
   `src/server/services/feed-go-training-data-rules.ts`), each field expiring 5 minutes after its last
   write (HPEXPIRE). It is the key's only writer: the model route handlers write nothing, so the live
   fields are the builds whose job has run in the last 5 minutes, not the builds answering the routes.
   A served body with a Training Data candidate is listed only while those fields are
   exactly `v1models.TrainingDataSQLHash` (`v1models.TrainingDataRules`: one HGETALL, bounded at
   2 s, per served request whose body has a Training Data candidate, read once its versions are known
   and nothing kept in memory; a body without one reads nothing); none (the job has not written for
   5 minutes, or is not deployed), two builds' (the jobs pool rolling out, and for 5 minutes after its
   last old process stops), another build's (a release that changed the rules, while the jobs pool or
   feed-go is behind), or a failed or timed-out read falls back (`v1-models-training-data-drift`),
   and Node answers by its own rules. The window left is the gap between the jobs pool and the pools
   answering the routes. They take the same image, but the web pools roll gradually behind a canary
   and the jobs pool rolls at once, so on any release that changes the listing rules the jobs pool
   runs ahead for the whole canary. That is the default order, not a corner case: the job writes the
   new build's id, a feed-go with the matching rules vouches, and Go lists by rules most answering
   Node processes do not list by yet (the rules the release they are rolling to lists by). If that
   canary fails, the jobs pool keeps the new build and the window stays open until the next release.
   Rolling the jobs pool after the answering pools cannot be done: one image moves them all. The
   control is feed-go's own release: release feed-go's matching rules only after the web rollout
   completes, and roll feed-go back if that rollout fails. The other order (answering pools ahead of
   the jobs pool, Go on the old rules) does not fall back: the job still writes the old build's id,
   so Go vouches and lists by the old rules for as long as the jobs pool lags. Nor is that the
   exposure the route handlers' writes left: while they wrote, that case ended within seconds, once
   the first answering process of the new build published its id and the hash held two. Either way
   the exposure is bounded: the serving Node build re-checks every download under its own rules
   (`src/server/services/file.service.ts`, the Training Data checks before a file is served), so a
   mismatch exposes at most listing entries (name, size, hashes, and a link that returns not-found)
   under rules one release apart. No deployment setting: the hash is read on the
   cache cluster feed-go already reads, under its `CACHE_KEY_NAMESPACE` prefix.

   **A rules drift on a hand-back-off route** (`FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT`, default
   off). On a route in `FEED_GO_HANDBACK_OFF` (`v1-models-id` since §20.7), or a request carrying
   `X-Feed-Go-No-Handback`, the drift fallback above is not Node's answer but this service's 503: every
   model with a Training Data file 503s for as long as the published rules are not exactly this build's,
   which a release that changes the rules makes the default whenever the app ships before feed-go. With the
   switch on, such a request is answered instead with every Training Data file left out
   (`v1models.omitTrainingData`): no Training Data row is read and no rule decides it, so no file is
   listed by rules the Node app no longer has, under any published state (another build's, none, two,
   an unreadable read, no reader configured). The predicate is Node's own fail-closed one
   (`trainingDataListings`, `none = (file) => file.type !== 'Training Data'`, the answer Node gives
   when its read fails), applied exactly where the rules' predicate is (the list's shaper, `[id]`'s
   `withListableTrainingData`), and it tests the same `type === 'Training Data'` the candidates are
   found by, so every file that made its version a candidate is left out, its id read or not.
   Everything else is the body Go writes with those files absent, which is Node's body when its listing
   refuses every Training Data file: the other files and their names (named over every file, before the
   listing), each version's primary file and type-less `downloadUrl` (picked before the listing, as
   Node picks it), and `files: []` when nothing is left. The golden
   `testdata/golden/v1-models-training-data-omit.json` holds the five Training Data fixtures' omitted
   answers to Node's recorded bodies with the Training Data entries cut out. It is a short, more
   restrictive divergence from Node (a Training Data download missing from the listing until the
   rules agree again; the download route still decides every download), so it is counted apart:
   `feed_go_requests_total{outcome="training_data_omitted"}` (neither `served` nor a fallback), and the
   serve-side parity sampler never replays it (`feed_go_serve_parity_total{outcome="skipped_training_data_omitted"}`).
   A route that still hands back to the app keeps the fallback (Node answers by its own rules), and so
   does a shadow sample. Turn it on before any release that changes the listing rules.
5. The body as `JSON.stringify` writes it (`v1models.NodeBody`: the plain writer's `\u2028` /
   `\u2029` escapes written raw); a body holding an escaped U+FFFD (an invalid UTF-8 byte) has no
   known `JSON.stringify` text and falls back (`v1-models-invalid-utf8`).

An answer is that body with the headers below, Next's `Content-Type: application/json;
charset=utf-8`, and `X-Feed-Go-Served: go`, counted `served`, `served_empty` (an empty page) or
`served_cached` (`[id]` from the origin cache).

**An Origin (`FEED_GO_V1_MODELS_SERVE_ORIGIN`, default off).** `[id]` is
`withBlockScope(PublicEndpoint(...))`. withBlockScope's `setBlockCors` runs first and, for an Origin
its `originAllowed` accepts, sets `Access-Control-Allow-Origin` (the origin), `Vary: Origin`,
`Access-Control-Allow-Headers`, `-Allow-Methods` and `-Expose-Headers`; a request with no block bearer
then reaches PublicEndpoint, which sets `Vary`, `Access-Control-Allow-Origin: *`, `-Allow-Headers` and
`-Allow-Methods` again over them. So the one Origin-dependent difference in the answer is
`Access-Control-Expose-Headers: Retry-After, Deprecation, Link` for an accepted origin; any other
origin (`Origin: null` included: the route does not opt in to opaque origins) gets exactly the answer
without an Origin, and the body never changes. `originAllowed` is: the Origin, normalized as
`normalizeOrigin` does (WHATWG `new URL()`, then `protocol//host` lowercased), is in the union of
`BLOCK_ALLOWED_ORIGINS` and every OauthClient `allowedOrigins` entry (each normalized; cached 60 s per
process, one read at a time), or it is an https origin with no port whose host is a live dev-tunnel or
direct-preview session. With the switch on, `v1models.BlockOrigins` decides it the same way (the
OauthClient entries read on the replica, as the app reads them, with the same 60 s cache) and the
answer carries that one header for an accepted origin, on the 200, the 404 and the 304 alike. Not
decided here, each its own fallback: several `Origin` lines or a value this service may normalize
differently from WHATWG (`v1-models-origin-unparsed`: a userinfo, a percent-escape, an IPv4 or
`xn--` host, a missing `//`, a non-ASCII byte); an allow-list not known (`v1-models-origin-list`: the
OauthClient read failed, held 5 s before the next read, where the app would use
`BLOCK_ALLOWED_ORIGINS` alone for a minute; or an entry of either source this service may normalize
differently); and an origin not on the list whose host has a session host's shape
(`v1-models-origin-session`: the live session lookup, a Redis read, is not ported; the direct-preview
shape is read loosely, any host under the preview domain). The switch reads the app's own
`BLOCK_ALLOWED_ORIGINS`, `APPS_DOMAIN` (the app's default `civit.ai` when unset) and
`APP_ASSISTANT_PREVIEW_DOMAIN`, and startup refuses it unless each is set (to `""` where the app has
none): a value the app has and this service lacks would answer an accepted origin as a plain one.
Off, every such request is `v1-models-origin`, as before. An OPTIONS preflight with an Origin still
falls back (`method`). These reasons are not seeded at 0 (§10): they cannot fire while the switch is
off.

**Not found (`FEED_GO_V1_MODELS_ANSWER_NOT_FOUND`, default off).** The `[id]` handler answers a
model `getModelsWithVersions` returns nothing for with
``res.status(404).json({ error: `No model with id ${id}` })``, after PublicEndpoint and the
handler have set the same headers a 200 gets (the `Cache-Control: private, no-store` included), and Next's `res.json` sets that body's ETag (and
answers a request naming it with a 304, whatever the status). Node never caches a 404 in the origin
cache. With the switch on, a public `[id]` request is answered with that 404 here
(`v1models.Answer.Absent`: the body `{"error":"No model with id <id>"}`, the headers of the table
below over that body, Next's JSON `Content-Type`, `X-Feed-Go-Served: go`; a 304 as below for a
request naming its ETag), counted under outcome `not_found` (`OutcomeNotFound`: neither `served`
nor a fallback), only when both hold:

- the model statement returned no row: the statement the golden fixtures hold equal to Node's
  `getModelsRaw` for the same input, which Node runs on the replica. `[id]` passes Node no viewer,
  so no owner or moderator carve-out reaches it: an unpublished, deleted or private model the
  statement leaves out is Node's 404 for every caller. A malformed id never gets here
  (`v1-models-id`), and an origin cache hit is answered from the cache as before;
- the model's lag flag (`lag-helper:model:<id>`) reads clean. Node does not consult it for this
  statement; reading it is stricter than Node, so a model a recent write flagged, or one whose flag
  cannot be read, is handed to Node.

Every other not-found answer still falls back (`v1-models-not-found`): a statement row that
`getModelsWithVersions` then drops (no model data, no Published version left, an excluded tag),
whose decision rests on caches rather than the statement, unless
`FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED` answers it (detail `rows-dropped`); a set lag flag unless
`FEED_GO_V1_MODELS_ID_ANSWER_LAG_FLAGGED` answers it; an unreadable lag flag; the switch off. The shadow cannot observe the parity of a 404: the Node sampler posts only a 200 (a 404 is
`skipped_status`), so a Go not-found against a Node 200 is the only disagreement it counts
(`membership`, ClassifyV1ModelID). The 404's bytes and headers are pinned instead by the goldens
(`detail-not-found` in `v1-models/` and `v1-models-headers/`, each held to the real Node handler and
wrappers by `src/server/__tests__/feed-go-v1-models.golden.test.ts`, which also requires the
status) and by `TestServeV1ModelsAnswersNotFound` in `internal/server`.

**Conditional requests (304).** Next's `res.json` (`sendData`, then `sendEtagResponse` in
`next/dist/server/send-payload.js`) sets the ETag and answers 304 with no body when
`fresh(req.headers, { etag })` holds, after the handler has built the answer. That `fresh` is the
package Next bundles (`next/dist/compiled/fresh/index.js`, Next 16.4.5), ported as `v1models.Fresh`
and applied to the computed answer's ETag:

- neither `If-None-Match` nor `If-Modified-Since` (an empty value is absent): 200;
- a request `Cache-Control` matching `/(?:^|,)\s*?no-cache\s*?(?:,|$)/` (case-sensitive): 200;
- an `If-None-Match` other than `*`: 304 only if one of its comma-separated tokens (spaces around
  each dropped) is the ETag, `W/` + the ETag, or the ETag with its `W/` dropped; else 200;
- any `If-Modified-Since`: 200. Node passes no Last-Modified, so `fresh` never treats one as
  satisfied, whatever `If-None-Match` says (both headers: 200);
- otherwise (a matching or `*` `If-None-Match` alone): 304.

The 304 carries every header of the 200 above (the ETag included) and `X-Feed-Go-Served: go`, with
no body, and is counted under the outcome of the answer it was computed from (`served`,
`served_empty` or `served_cached`). A request that falls back for any other reason is handed to the
app as before, which decides its own 304. **The one known divergence:** Node's 304 also carries the
`Content-Type: application/json; charset=utf-8` that `res.json` set before `sendData`, while Go's
`net/http` removes `Content-Type`, `Content-Length` and `Transfer-Encoding` from every 304 it
writes, so Go's 304 has no `Content-Type`. A 304 has no body for that header to describe.

The shadow cannot observe a 304. The sampler forwards no `If-None-Match`, `If-Modified-Since` or
`Cache-Control` request header (only the headers of §16.4 and the session cookies), so every sample
is computed as an unconditional 200. A Node answer that is a 304 is never posted: it finishes with
status 304, so it is counted `skipped_status`. `Content-Type` is also not in the compared REST
header list. The 304 path is therefore verified by the unit tests
(`internal/v1models/fresh_test.go`; `TestServeV1ModelsConditionalRequests` and
`TestServeV1ModelsNotModifiedHeaderSet` in `internal/server`) and by a direct probe of the served
route, not by the shadow.

**The response headers** (`v1models.ResponseHeaders`, the one function the public route writes and the
shadow compares). They drive Cloudflare's caching of the public API, so each is Node's, from the place
Node sets it:

| Header | Value | Set by (Node) |
|---|---|---|
| `X-Frame-Options` | `DENY` | next.config.mjs `headers()` (`/((?!gift-cards).*)`), applied by the router before the route; `internal/v1models/configheaders.json`, held to the real config by `src/server/__tests__/feed-go-v1-models-config-headers.test.ts` |
| `Vary` | `Authorization`; `Authorization, Cookie` when the request presented a credential (`requestCarriesCallerCredentials`: Authorization, a session cookie name, `?token=`) | `MixedAuthEndpoint` / `PublicEndpoint`, `src/server/utils/endpoint-helpers.ts` (`ANONYMOUS_VARY` / `CREDENTIALED_VARY`) |
| `Access-Control-Allow-Origin` | `*` | `addCorsHeaders` (no `allowCredentials`), same file |
| `Access-Control-Allow-Headers` | `Authorization, Content-Type, *` | `addCorsHeaders` (`CORS_ALLOW_HEADERS`) |
| `Access-Control-Allow-Methods` | `GET` | `addCorsHeaders` |
| `Cache-Control` (list) | `public, s-maxage=300, stale-while-revalidate=150` with no credential and no verified crawler, else `max-age=0, private, no-cache`; `private, no-store` with `nsfw` | `MixedAuthEndpoint` (`addPublicCacheHeaders`, `PRIVATE_CACHE_CONTROL`), then `src/pages/api/v1/models/index.ts` (`nsfw`) |
| `Cache-Control` (`[id]`) | `private, no-store` | `src/pages/api/v1/models/[id].ts`, on every request that parsed, over `PublicEndpoint`'s |
| `ETag` | Next's `generateETag` over the body string (FNV-1a 52 over its UTF-16 code units, then its length, base 36) | Next's `res.json` → `sendData` (`next/dist/server/api-utils/node/api-resolver.js`) |

The proxy's own default `Cache-Control` (`apiCacheMiddleware`) is always overwritten by the wrapper;
its `X-Handled-By` (the pod) is not reproduced. A verified crawler is read only on a shadow sample
(the app's own decision, §6.2); a public request from a crawler's user agent is handed to the app.

**Parity evidence.** `testdata/golden/v1-models-headers` (written by `gen-v1-models-headers.mjs`)
holds one case per header arm over a §16.6 body fixture, with extra request headers. The Node golden
test runs each case through the REAL endpoint wrappers (MixedAuthEndpoint, PublicEndpoint,
withBlockScope) and handlers and requires exactly the headers the route set, plus the ETag Next's own
function gives the body; `internal/v1models/headers_golden_test.go` requires the same from Go over the
same world. The ETag is also pinned on literal strings Next's function hashed
(`TestETagIsNextsGenerateETag`).

**The shadow.** The sampler forwards a REST sample's headers of
`FEED_GO_COMPARED_REST_RESPONSE_HEADERS` (`shadow.RESTComparedHeaders`: §7's list plus `etag`, the
three `access-control-allow-*` headers, `access-control-expose-headers`, `x-frame-options` and
`x-expires`), marked `responseHeaderSet: "rest"`; a sample without the mark (a sampler that predates
it) is compared over §7's list only. The allow-headers, allow-methods and expose-headers lists compare
as sets, `x-frame-options` case-insensitively, the ETag exactly. A sample is marked as one, so its
verified-crawler header is read (above).

**Kill and routing.** The kill is the switch: `FEED_GO_SERVE_V1_MODELS` off proxies every request
again, with nothing computed. Routing public traffic to these paths (a weighted ingress route in the
infrastructure repo) is a separate step from this switch; with the switch on and no route, nothing
is served. Before the switch goes on and while it is on, read the `bulkhead` fallbacks per endpoint
as §15.8 says (the pool is shared with the tRPC routes), and `feed_go_shadow_response_total` for both
model endpoints alongside the body match rate.

### 16.9 Curated showcases: guarded by a fallback, not ported

A creator can curate a version's showcase per site (`src/server/services/version-showcase.service.ts`).
`getModelsWithVersions` passes the images-for-version entries it read through `withCuratedShowcases`,
which puts a curated version's showcase (its order, its exclusions, the community images it features)
in place of the version's own images. image.getInfinite does the same for the model page's carousel:
a `prioritizedUserIds` request with a `modelVersionId` reads the version's showcase
(`getCarouselShowcaseIds`) and, curated, answers that list. Neither is ported. Both paths instead read
the cache Node reads, `packed:caches:version-showcase:<versionId>` (getVersionShowcaseCache: one
`{ modelVersionId, rows, community }` record per version, `rows` the version's ModelVersionShowcaseItem
rows that are not removed, `rows: []` uncurated; `ttl: CacheTTL.hour`, stale-while-revalidate), and
hand the request to Node when they cannot answer it as `curatedSiteFor` would (the decision both
paths take: a version is curated when its `rows` is non-empty, on either site).

A stale entry is not one Node answers from. `createCachedArray`'s fetch serves a stale entry as it is
only to a reader that misses the revalidate lock (`cache-lock:<key>:<id>`, `SET NX`, 10 s); the reader
that takes it looks the version up in the request and serves what it read. A curation whose cache
refresh fails falls back to `invalidate` (`afterShowcaseWrite`: "marks it stale instead, so a read
rebuilds it"), which leaves the pre-curation `rows: []` in place with a `cachedAt` that goes stale once
the invalidate window passes: Node's next reader serves the curated list from the database, so the
cache's `rows: []` says nothing. Inside the window the entry reads fresh to Node too, and both answer
from it. The fallback's own Node read takes the lock and rebuilds the entry, so it heals itself.

| Entry | Here | Reason (model routes / image.getInfinite) |
|---|---|---|
| `rows` empty and inside the hour, no `cachedAt` (`undefined < ttlExpiry` is false in Node), or a notFound marker (served before its `cachedAt` is looked at) | answered as before | |
| `rows` non-empty (either site), or no `rows` array | falls back | `v1-models-curated-showcase` / `prioritized-curated-showcase` |
| the read failed (a GET error other than `redis.Nil`) | falls back: a read failure, never reported as a curation | `v1-models-showcase-miss-failed` / `prioritized-showcase-miss-failed` |
| no key or an undecodable value, with `FEED_GO_COMPUTE_MISSES` on | looked up on the replica, the decision Node's lookup computes: no `ModelVersionShowcaseItem` row that is not removed is uncurated and answered as before; a row (any site, source or `excluded`) falls back as curated; a failed read falls back | `v1-models-curated-showcase` / `prioritized-curated-showcase` for a row; `v1-models-showcase-miss-failed` / `prioritized-showcase-miss-failed` for a failed read |
| the same with `FEED_GO_COMPUTE_MISSES` off, or with a missed version's lag flag set, or a bust's debounce marker either way | falls back: Node computes the entry from the database (a lag-aware read), so an absence says nothing about the curation | `v1-models-showcase-miss` / `prioritized-showcase-miss` |
| the model routes, with `FEED_GO_COMPUTE_MISSES` on and (a public request) `FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS`, or a shadow sample; image.getInfinite's carousel, with `FEED_GO_COMPUTE_MISSES` on and `FEED_GO_INFINITE_SERVE_SHOWCASE_MISS` (default off; shadow and public alike): a bust's debounce marker, or a missed version's lag flag set | decided as Node's fetch decides it (`hydrate.Sources.ShowcaseStateReadThrough`; `VersionShowcaseReadThrough` on image.getInfinite, whose `getCarouselShowcaseIds` reads the same `getVersionShowcaseCache().fetch`): a debounce marker is a miss Node looks up (without writing), so it is looked up on the replica like any other; with a lag flag set the versions are looked up on the primary (`MissCompute.Primary`, as `getDbWithoutLagBatch` reads them). A flagged version with no primary configured still falls back | as the computed rows above; `v1-models-showcase-miss` / `prioritized-showcase-miss` for a flagged version with no primary |
| the same with `FEED_GO_COMPUTE_MISSES` on and a missed version's lag flag unreadable (none found set) | falls back, nothing looked up: a read failure | `v1-models-showcase-miss-failed` / `prioritized-showcase-miss-failed` |
| `rows` empty, `cachedAt` older than the hour | falls back: the reader that wins the revalidate lock rebuilds it from the database | `v1-models-showcase-stale` / `prioritized-showcase-stale` |
| the same on the model routes, with `FEED_GO_COMPUTE_MISSES` and `FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS` on (a public request or a shadow sample) | revalidated as the reader that wins Node's revalidate lock does (`hydrate.Sources.ShowcaseStateRevalidating`; `packages/civitai-redis/src/cached-array.ts`: the stale id joins the lookup's misses): looked up with the missed versions in the one query above, no row answered as before, a row falling back as curated; nothing is written. A stale version whose lag flag is set is not looked up, primary or not, and still falls back; a cached row still wins over the age. image.getInfinite's carousel does not do this under its own switch | `v1-models-curated-showcase` for a row; `v1-models-showcase-stale` for a flagged version; `v1-models-showcase-miss-failed` for a failed query or flag read |

On the model routes the versions read are the ones whose images entry is not a notFound marker (the
keys of the answer `withCuratedShowcases` receives); on image.getInfinite, the request's version.
The reads join the request's existing cache pipeline on the model routes; image.getInfinite adds one
read. The shadow and the public route run the same check.

**A missing entry is computed** (`hydrate.Sources.ShowcaseState`). Node writes a version's entry only
when Node itself reads it, so once these reads are Go's most versions have none and never get one.
With the miss computation on, the versions of a request that have no usable entry are answered by one
query on the replica, `SELECT 1 FROM "ModelVersionShowcaseItem" WHERE "modelVersionId" = ANY($1) AND
NOT "removed" LIMIT 1`: the first query of getVersionShowcaseCache's lookup, narrowed to what
`curatedSiteFor` decides on (whether `rows` is non-empty; every row that is not removed counts, on
either site). Nothing is written to the cache and no answer is kept in process, so each such request
pays one primary-key lookup; each computed decision counts its missed versions in
`feed_go_cache_miss_total{cache="version-showcase"}` (`computed`, or `error` for a failed query). A
stale entry is not computed (it still falls back, as the reader that wins Node's revalidate lock
rebuilds it), except on the model routes with `FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS` on: there the
stale versions join that one query, as the lock winner's lookup reads them, unless a recent write
flagged one (the flag is read for them as for the missed versions). Nor is a bust's debounce marker: a bust usually follows a curation write, the window the
replica is most likely not to show yet, so it falls back as a miss.

Node's lookup reads the primary for a version a recent write flagged (`getDbWithoutLagBatch`), where
this read is the replica's. That gap is closed by the same flag: before the query the missed
versions' `lag-helper:modelVersion:<id>` flags are read (one pipeline, the keys and non-empty-value
test the version-images lookup's `lagAwareDB` reads), and any flag set, or a flag read that fails,
leaves the request a miss (`*-showcase-miss`): Node reads the primary. `refreshVersionShowcases`, which
the curation writes run once they commit (`afterShowcaseWrite`, version-showcase-curation.service.ts),
sets exactly these flags (`preventReplicationLagBatch('modelVersion', ids)`) before it rebuilds the
entries, each for `REPLICATION_LAG_DELAY` seconds (`markFresh`'s `EX`, packages/civitai-db/src/lag.ts).
What remains is what Node's own lag-aware read shares: a curation whose flag expired before the
replica caught up (a lag longer than `REPLICATION_LAG_DELAY`), or read between its commit and the flag
being set, can be read as uncurated; with `REPLICATION_LAG_DELAY` 0 Node sets no flag and reads the
replica itself.

The flag `model-version-showcase-serve` (`modelVersionShowcaseServe`, on when the key is absent) is not
read: on, Node curates and the check is needed; off, Node serves the uncurated list and a fallback here
loses an answer but can never give a different one. The port itself is later work; until then every
curated version is Node's.

**Community covers (model.getAll).** A model's `coverImageId` / `sfwCoverImageId` may be a community
image the creator featured in one of its version showcases (`assertCoverImagesValid` accepts it), and
`getCoverImages` serves it: every chosen cover its owner lookup (the shown version's images, else the
owner's image located on another version) does not find goes to `withCommunityCovers` →
`getShowcaseCommunityCovers` (`src/server/services/model-cover.service.ts`,
`version-showcase.service.ts`), which starts from the `ModelVersionShowcaseItem` rows of that image on a
version of that model, Community-sourced, not removed, joined to `Image`, and with none answers nothing.
Not ported. model.getAll instead runs that first query (on the replica, as Node's `dbRead`) over the
covers its own owner lookup did not find, and falls back (`model-community-cover`) when a row matches
a cover's model and image. Node's answer for a model can differ from the owner lookup's only through
`withCommunityCovers`, which only ever sets a cover the owner lookup left missing, and only when that
query has a row for it: so the fallback set holds every case where it could differ, whatever the
version-showcase cache, the gallery rules or `model-version-showcase-serve` then say (a fallback there
loses an answer at worst). A failed read is an error, never the default cover. Under a base-model
filter or Hide Paid (`sameVersionOnly`) the owner lookup is the shown version alone, and the guard
still runs, as `withCommunityCovers` does. `model.getAssociatedResourcesCardData` (§17) reads no cover
(`associatedCardImages` serves the versions' own images), so it has no such path to guard.

### 16.10 API credentials on `[id]` (`FEED_GO_V1_BEARER_AUTH`, default off)

Off, every API credential on either route is the `bearer-token` fallback (§16.8 gate 3), as before
the switch existed. On (it needs `FEED_GO_BEARER_AUTH`: startup refuses it otherwise), `[id]` decides
a credential as its Node wrappers do, after §16.8's gates 1-3, with §4.2's principal-cache read; the
list is unchanged (every API credential is still `bearer-token`; its own switch is §16.12). A request Node answers with the body any caller gets is computed exactly as one without
a credential, with the headers its credential's presence selects; every other case falls back.
Nothing is written: no principal-cache fill, no `lastUsedAt`, no claim.

**What a credential changes on Node's `[id]`** (`src/pages/api/v1/models/[id].ts`,
`src/server/utils/endpoint-helpers.ts`, `src/server/middleware/block-scope.middleware.ts`):

| # | Where | What the credential changes | Here |
|---|---|---|---|
| 1 | `PublicEndpoint` (`requestCarriesCallerCredentials`) | an Authorization header of any value, a session cookie or any `?token=` value selects `Vary: Authorization, Cookie`; the handler writes `Cache-Control: private, no-store` either way | the same, from the request's headers (`v1models.ResponseHeaders`, unchanged) |
| 2 | `PublicEndpoint` | reads no session: the body is the same for any caller, cookie, key or none | computed |
| 3 | `withBlockScope` | only an `Authorization` value starting `bearer ` (any case) is read, as `slice(7).trim()`; any other value, an empty bearer and a `?token=` are left to `PublicEndpoint` | the same reading (`auth.blockBearer`); those are computed without a read |
| 4 | `withBlockScope`, a block JWT | verified: the origin cache is skipped, the response is the block-scoped one, an invalid token is a 401 | any bearer holding `.` falls back (`v1-models-block-token`) |
| 5 | `withBlockScope`, any other bearer (the hub-token path) | `getSessionFromBearerToken`: the principal cache or the primary, the hourly `lastUsedAt` write; a hub OAuth token (a row with a clientId) of an app block becomes block claims, a suspended app's a 401; anything else goes on to `PublicEndpoint` | answered only when the principal-cache entry is read with no write due (§4.2 rules 7-13); a miss, a due write, a revoked, expired or uncacheable entry falls back with its §4.2 reason. A provider or service token is answered without a read (no lookup in Node either) |
| 6 | several Authorization lines | Node keeps the first | `bearer-multiple-headers` |
| 7 | an `Origin` | `withBlockScope`'s CORS for the block-app allow-list | `v1-models-origin`, before any credential read; with `FEED_GO_V1_MODELS_SERVE_ORIGIN` decided first (§16.8, "An Origin"), then the credential as here |
| 8 | rate limits | none on this route depend on the credential | nothing to do |

**Hub OAuth tokens never reach the port.** Row 5's OAuth branch is the one way a bearer changes the
answer. Node gives such a token an `oauth` subject exactly when its ApiKey row has a clientId, and the
principal cache never holds one (`isCacheableApiKey`); `readPrincipal` independently answers only an
entry whose `clientId` is present and null and whose type is User or System. So an OAuth token is a
miss, or `bearer-key-uncacheable` for an entry that somehow held one (`TestDetailCredentialRefusesOAuthTokens`).

Not reproduced, and not observable to the caller: Node's principal-cache hit counter and the session
cache fill `getBearerTokenUser` may trigger (its answer is discarded on this route).

**Fallback reasons this adds** (reached only with the switch on, on `[id]`): `v1-models-block-token`,
`bearer-sample-credential` (shadow only: a description this service does not read), and on this route
§4.2's `bearer-multiple-headers`, `bearer-malformed`, `bearer-unconfigured`, `bearer-key-*` and
`bearer-last-used`. They are not seeded at 0 (§10): they cannot fire while the switch is off.

**Serve-parity.** The Node sampler never mirrors a `?token=` request, so the serve-side parity sampler
(§7.2) is what measures that form: an `[id]` answer computed with the credential decided (viewer class
`api-key`) for a request with a non-empty `token` query value (`auth.AnyQueryToken`) and no
`Authorization` line is replayed with the token, to the `/api/v1` Node app a hand-back reaches
(`parityReplaysQueryToken`). Node's route reads the token nowhere but `requestCarriesCallerCredentials`
(`src/server/utils/endpoint-helpers.ts`, via `requestCarriesQueryToken`): `PublicEndpoint` resolves no
session and `withBlockScope` reads only the `Authorization` header, so the replay causes no key lookup
and no `lastUsedAt` write, its body is the anonymous one (built from the `id` path parameter only; the
400 and 404 bodies name the id, never the token), and its headers are the credentialed arm, which the
replay compares. Any `Authorization` line, an empty one included, keeps the answer `skipped_credential`.

**The shadow.** A sample never carries a key. With `FEED_GO_SHADOW_V1_MODELS_CREDENTIALS=true` on the
Node app (default off), an `[id]` request whose credential is an Authorization header (a `?token=` is
not sampled: the query string carries it) is sampled with `authorization: present` and
`x-feed-go-credential` in place of the key (`src/server/trpc/feed-go-shadow-credential.ts`): the bearer
as `withBlockScope` reads it, described as `none`, `provider` / `service`, `dotted` or
`key:<generateSecretHash of the bearer>` (the principal cache key, never the key). The list samples
none. `SyntheticV1ModelsRequest` moves the description onto the rebuilt request's context and off its
headers (a public request's header of that name is never read), and the decision above runs from the
principal read by hash. No log line carries it: the fallback line logs the reason and an error class
only, the diff line paths only (`TestV1ModelsShadowNeverLogsTheSampleCredential`). Computed samples
are also counted under `feed_go_shadow_compare_viewer_total{viewer="api-key"}`. Known optimism:
Node's own read has just filled the principal cache and claimed a due `lastUsedAt`, so a sample hits
the cache more often, and falls back on `bearer-last-used` less often, than a public request would
(coverage, not correctness); and the header reading itself (rows 3 and 6) is held to Node by the unit
tests, not by the shadow.

**Serving it.** Credentialed requests reach this service only through the deployment's routing: a
bypass that sends credentialed model requests to the Node app is narrowed to the list path (not
removed) once the `[id]` shadow is clean, so credentialed `[id]` requests come here and credentialed
list requests keep going to Node.

**Tests.** `internal/auth/rest_test.go` (every credential form of rows 3-6, the sample descriptions,
the OAuth refusal), `internal/server/v1models_bearer_test.go` (the switch off keeps every form on both
routes the `bearer-token` fallback, the list keeps it with the switch on, an uncredentialed request is
answered with the same bytes either way; on, each `[id]` case's served or fallback answer with the
credentialed headers; the shadow's description, viewer class and logs), `internal/config/v1models_test.go`
(the switch and its startup check), and on the Node side
`src/server/trpc/__tests__/feed-go-shadow-credential.test.ts` and the credential cases of
`src/server/trpc/__tests__/feed-go-shadow.test.ts`.

### 16.11 The text search (`query`; served only behind `FEED_GO_V1_MODELS_SERVE_QUERY`, default off)

A truthy `query` (`src/pages/api/v1/models/index.ts` → `resolveModelSearchIds`,
`src/server/services/model-search.service.ts`) is answered by calling the search index the Node app
calls, with the same request, then reading the hits' ids through the model statement
(`internal/v1models/search.go`, `serve.go`):

1. **The call.** `index("models_v9").search(query, options)`, as meilisearch-js sends it: `POST
   <SEARCH_HOST>/indexes/models_v9/search` (`http://` added to a host without a protocol, a trailing
   slash added, the host's own path kept), `Authorization: Bearer <SEARCH_API_KEY>` when a key is set,
   body `{ q, offset?, limit, filter, attributesToRetrieve: ["id"], sort? }`. `offset` is the cursor
   read as a number (`queryOffset || undefined`: 0 is left out); `limit` is `limit + 1`; `filter` is
   `nsfwLevel IN [<the level's bits, lowest first>]`, then `type IN [<types>]` when given, then
   `versions.baseModel IN ["<base model>", …]` (meili-filter's quoting) when given; `sort` is
   `meiliSortForModelSort` of the sort only when the request names `sort` (`'sort' in req.query`: the
   schema default is never sent), absent for a sort with no search attribute. `supportsGeneration`
   (the other filter Node may add) is an unported key and falls back before this.
2. **The page.** A lookahead hit (more than `limit` hits) makes `nextCursor` the next offset
   (`String(offset + limit)`) and is dropped; `nextPage` is the request's query with that cursor. No
   hit is an empty page (`runModelSearch`'s `noTextMatches`): Node still sends its statement with no
   id clause and discards the rows, so none is sent here. A blocked `tag` empties the page after the
   search, so every refill round (4.) finds it empty too.
3. **The statement.** `ids: searchIds`, no cursor, no skip, the request's sort, period and filters;
   `hidePrivateModels` is off (the ids are an array). The answer keeps the search's order: each hit the
   statement returned, in hit order (`searchIds.map(… items.find …)`); the Training Data listing runs
   over the items in that order.
4. **The refill.** A page the statement left short while the search had a lookahead hit is refilled:
   the search runs again from that cursor for the missing count (`limit - items`), and its hits go
   through 3. and are appended. At most three searches make one page (`TEXT_SEARCH_ROUNDS`); the
   cursor is the last search's.

**Switches.** `FEED_GO_V1_MODELS_SERVE_QUERY` (default off) decides the public route; off, every text
query there is `v1-models-query`, with no search made. A shadow sample is computed whenever
`SEARCH_HOST` is set, but the Node sampler sends one only with `FEED_GO_SHADOW_V1_MODELS_QUERY=true`
(default off), so neither switch changes anything alone. The switch on without `SEARCH_HOST` fails
startup.

**Failure.** Any failed search (a transport error, a status other than 2xx, a body without integer
hit ids, the bound passed) falls back (`v1-models-query-search-failed`): the Node app then makes its
own call and decides its own answer (its 503 on a brownout). The bound is `MEILI_CALL_TIMEOUT_MS`
capped at 2.5 s (`v1models.MaxSearchTimeout`): a search holds a serve slot while it waits, and one
that runs out its bound is handed to Node, which searches again under its own bound, so a longer one
(raised for Node's other searches) would hold the slot longer and leave less of the 6 s request
budget to the statements and that second call.

**Search guard.** The calls run under the Node app's guard for its `search` backend
(`runWithLimiter`, `src/server/meilisearch/client.ts`), so a search brownout cannot hold this pod's
serve slots and push its other routes into `bulkhead` fallbacks: a circuit breaker with Node's
settings and defaults (`MEILI_CIRCUIT_TRIP_THRESHOLD` 10 calls that ran out their bound within
`MEILI_CIRCUIT_WINDOW_SECONDS` 30 open it; open, every call is rejected for
`MEILI_CIRCUIT_COOLDOWN_SECONDS` 30, then one trial call closes or reopens it; a call its caller cut
short, or a fast error, is not counted), and a cap of 4 calls in flight per process
(`v1models.SearchConcurrency`, half the default serve slots; past it a call is rejected, not queued
as Node's limiter queues). A rejected call is never made: the request is handed back at once as
`v1-models-query` (request-determined, so a canary's fallback comparison is unchanged by a search
brownout) and counted on its own, `feed_go_search_rejected_total{why=open|busy}`.

**Known divergences.** The two calls run milliseconds apart, so an index update between them can
change the hits (shadow `membership` / `order` noise on busy queries). A cursor Node reads through
`Number()` other than as decimal digits (a fraction the search refuses, an exponent, a sign, a
blank, a date the cursor schema turns into a Date) falls back (`v1-models-query`), as does a lone
empty `baseModels` value, which the schema drops and the statement here would not.

**Parity evidence.** The `list-query-search-*` golden fixtures carry `world.search.hits`; the Node
golden test answers the search with them and pins Node's call as `expect.search` (index, text,
params), which `internal/v1models/golden_test.go` requires Go's call to equal, besides the body and
the statement. `TestSearchRequestIsNodesCall` pins the request body per option,
`TestMeiliClientSearch` the HTTP call and the hit reading, `TestServeListTextQueryGate` and
`TestServeV1ModelsTextQuerySwitch` the switches, `TestMeiliClientCircuitOpensAndHandsBack`,
`TestMeiliClientConcurrencyCapHandsBack`, `TestMeiliClientCallerCancelIsNotAFailure` and
`TestSearchCircuitStates` the guard.

### 16.12 API credentials on the list (`FEED_GO_V1_MODELS_SERVE_CREDENTIAL`, default off)

Off, every API credential on the list is the `bearer-token` fallback, as before the switch existed.
On (it needs `FEED_GO_BEARER_AUTH` and `FEED_GO_SERVE_V1_MODELS`: startup refuses it otherwise), the
PUBLIC list decides a request carrying an Authorization line or a non-empty `?token=` value as
`MixedAuthEndpoint` does (`auth.Resolver.ListCredential`), after the method, the API policy and the
serve-only checks (a session cookie, an `etag` query and an undecided conditional request still fall
back first), and before the port. The shadow is unchanged (its list samples stay `bearer-token`).
Nothing is written: no principal-cache fill, no `lastUsedAt`, no claim; no log line carries a key.

**What a credential changes on Node's list** (`src/pages/api/v1/models/index.ts`,
`src/server/utils/endpoint-helpers.ts`, `src/server/auth/{get-server-auth-session,request-bearer-token,bearer-token,api-auth-session,session-scope,full-user-credential}.ts`):

| # | Where | What the credential changes | Here |
|---|---|---|---|
| 1 | `MixedAuthEndpoint` (`requestCarriesCallerCredentials`) | an Authorization line of any value, a session cookie or any non-empty `?token=` value selects `Vary: Authorization, Cookie` and `Cache-Control: max-age=0, private, no-cache`; above SFW the handler's `private, no-store` wins | the same, from the request (`v1models.ResponseHeaders`, unchanged) |
| 2 | `readRequestBearerToken` | the header when set and non-empty, as `header.split(' ')[1]` whatever the scheme (no second part: no token, and the query is NOT read); else the first `?token=` value (`URLSearchParams.get`) unless it is the webhook token | the same reading (`auth.listBearer`); no token: `v1-models-key-none` (Node reads the cookies). The webhook token is a secret not held here: a principal-cache hit proves the value is an API key, and a non-full key's answer is the signed-out body either way |
| 3 | `getSessionFromBearerToken` | a token holding `:` and the orchestrator service token: no session, no lookup; otherwise the principal cache, else the primary, the hourly `lastUsedAt` write; a client-credentials or runner key: no session (before the write) | `:`: `v1-models-key-provider`; the service token: `v1-models-key-service` (both signed out in Node; handed back by choice). A hit with no write due is decided below; a miss, a due write, a revoked, expired, uncacheable or misshapen entry falls back with its §4.2 reason (`bearer-key-cache-miss`, `bearer-last-used`, `bearer-key-*`) |
| 4 | `getBearerTokenUser` | a banned or memorialized user, or the moderation account: no session (a bearer session never reaches `getApiAuthSession`'s banned 403); a system account's write key reads the primary | not read: for a non-full key the body is the signed-out one whatever the user (row 6). A full key is handed back before this |
| 5 | `getApiAuthSession(MODEL_VIEW_SCOPE)` | a key short of `ModelsRead`/`AIServicesRead`: no session under `REST_SCOPE_ENFORCE=enforce`, the user otherwise (as a non-full credential) | answered: the body is the signed-out one in both |
| 6 | `searchViewer` | the search's viewer: the user for a session or a full-scope personal key (`isSessionOrFullUserKey`); for any other key, the user only if it kept moderator rights (`withholdsModerator`: only the system user, id -1, on its own keys) or the query names `hidden`, `followed` or `favorites` (and the listing is not Private); else none | a full-scope personal key: `v1-models-key-full`; the system user's keys never get here (`readPrincipal` refuses a userId below 1: `bearer-key-cache-shape`); a query naming `hidden`, `followed` or `favorites`, whatever its value: `v1-models-key-own-list`; any other cached key: the signed-out search, no session read |
| 7 | the handler's 401 (`authedOnlyOptions`) | `favorites`/`hidden` with no user or a key without `CollectionsRead` | handed back by row 6 first |
| 8 | the handler's 400s and 429 | written after the session was resolved | decided after the credential (a fixed answer to a decided key carries row 1's headers) |
| 9 | `getNextPage` | `{...req.query}`: the `token` value is repeated in `nextPage` | the same: `token` is an unknown key kept for `nextPage` (`TestNextPageKeepsTheQueryToken`) |
| 10 | several Authorization lines | Node keeps the first | `bearer-multiple-headers`; a byte outside printable ASCII, or a space, in the token: `bearer-malformed` |
| 11 | rate limits, shadow | none on this route depend on the credential; a signed-in caller is not sampled | nothing to do |

**Measurement.** `feed_go_v1_models_list_key_total{feed_endpoint="v1-models", class}` counts every
request decided here by key class: `full` (a cached full-scope personal key), `scoped` (any other
cached key with no write due: served, unless an own list), `miss` (no principal-cache entry), `other`
(every other shape). Seeded at 0 for each class. Every hand-back also counts under its reason on
`feed_go_fallback_total`. The reasons this adds are not seeded (they cannot fire with the switch
off), as §16.10's are not. The serve-side parity sampler (§7.2) replays an answered key's list
answer with its credential, to the same Node app a hand-back reaches (`parityReplaysCredential`,
viewer class `api-key-signed-out`): Node's own reading of the key is what the signed-out body is held
to, so a key Node starts searching as its user shows as a body difference. An answered key had no
`lastUsedAt` write due, so the replay's own read writes nothing new. `[id]` replays only its
`?token=` answers (§16.10, "Serve-parity").

**Serving it.** Credentialed list requests reach this service only once the deployment's credential
bypass stops sending them to the Node app; until then the switch changes nothing observable.

**Tokens that stand for no session (`FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER`, default off; needs
`FEED_GO_V1_MODELS_SERVE_CREDENTIAL`).** `getSessionFromBearerToken` answers a token holding `:` (a
per-provider download token) and the orchestrator service token with no session, without a lookup, and
`resolveSession` reads no cookie once there is a bearer: Node's body is the signed-out one (measured on
civitai.com, 2026-12-01: `Bearer prov:secret` and `?token=a:b`, 200, the signed-out items under the
credentialed headers). On, `auth.ListOptions.NoSessionToken` decides them so (class `other`) instead of
`v1-models-key-provider` / `v1-models-key-service`; an own list is still `v1-models-key-own-list`.

**No token (`FEED_GO_V1_MODELS_SERVE_KEY_NONE`, default off).** `readRequestBearerToken` reads no token
from an Authorization header with no token part (`header.split(' ')[1]` empty or absent; the `?token=`
is then not read) or, with no header, from an empty first `?token=` value; `resolveSession` then reads
the cookies (measured: `Bearer`, `Bearer `, `Token`, `?token=`, each 200 signed out with the
credentialed headers). On, such a request (`auth.ListKeyNone`, listBearer's own `v1-models-key-none`) is
decided by its cookies: none is the signed-out body; a session cookie goes the session cookie's way
(`FEED_GO_V1_MODELS_SERVE_SESSION_ANON`, the session read without the Authorization header or `token`
values), and is `v1-models-key-none` without that switch. The headers stay the credentialed arm.

**A token beside a session cookie (`FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE`, default off; needs
`FEED_GO_V1_MODELS_SERVE_CREDENTIAL`).** When the Authorization header gives `readRequestBearerToken` a
token (one non-empty line whose `split(' ')[1]` is non-empty, whatever the scheme; the `?token=` is then
not read), `resolveSession` takes the session from `getSessionFromBearerToken` alone and returns: neither
the hub cookie nor the preview cookie is read (a null bearer session is falsy, so a later resolve runs
the bearer lookup again, and still never reaches the cookies). `requestCarriesCallerCredentials` is already true on the
header, so `Vary` and `Cache-Control` are the credentialed arm with or without the cookie, and nothing
else the route runs reads it (`addCorsHeaders` without `allowCredentials`, the banned check, which a
bearer session never trips, `getRegion`, the handler's `getRequestCredential`). On, such a request
(`auth.ListHeaderBearer`) skips the serve-only `v1-models-session-cookie` check and is decided by
`v1ListCredential` exactly as without the cookie; the cookie is never read. Every shape where Node does
read the cookie despite an Authorization line stays `v1-models-session-cookie`: a header with no token
part (`Bearer`, `Bearer `, `Bearer  key`, `Token`; `v1-models-key-none` with `FEED_GO_V1_MODELS_SERVE_KEY_NONE`),
an empty header or no header with a `?token=` (a webhook token there is no bearer, and this service does
not hold that secret), and several header lines.

**OAuth keys (`FEED_GO_V1_MODELS_SERVE_OAUTH_KEY`, default off).** The principal cache never holds a
key whose ApiKey row has a `clientId` or is an `Access` token (`isCacheableApiKey`,
`src/server/auth/api-key-principal-cache.ts`): `getSessionFromBearerToken`
(`src/server/auth/bearer-token.ts`) reads that row from the primary on every request, caches nothing,
applies the same scope, `lastUsedAt` and `getBearerTokenUser` steps as for any key, and then reads the
user's `OauthConsent` row for the spend limit alone (`buzzLimit`, which the list never reads). Such a
key is never `isFullScopeUserKey` (an OAuth client's key has an `oauth` subject; an `Access` token is
no `User` key), and `withholdsModerator` withholds a moderator's rights from it (only the system
user's `apiKey` subject keeps them), so `searchViewer` gives the search no viewer: Node's body is the
signed-out one, whatever its user and scope, exactly as for a cached scoped key (rows 4 to 6). Off,
every such key is `bearer-key-uncacheable` (class `other`), as before. On (it needs
`FEED_GO_V1_MODELS_SERVE_CREDENTIAL`, and `FEED_GO_BEARER_KEY_MISS_FILL` for the primary read: startup
refuses it without either), the miss fill's row (`auth.APIKeys.readPrincipalWith`; the same
`sqlAPIKeyByHash` read on the same login, no new column) is decided as a cached entry is decided
(expiry with the clock margin, the client-credentials and runner refusals, the due `lastUsedAt` write
or `bearer-last-used`, the system user's `bearer-key-cache-shape`), written to no cache, and answered
signed out under class `uncacheable`; a query naming an own list is still `v1-models-key-own-list`. The
option is the public list's alone: the tRPC resolver, the images route and `[id]` (whose
`withBlockScope` turns a hub OAuth token into block claims) still hand such a key back
(`TestUncacheableKeyStaysHandedBackOffTheList`). An answer is replayed with its credential by the
serve-side parity sampler, as any key answered signed out (viewer class `api-key-signed-out`).

### 16.13 Session cookies on the list that resolve to nobody (`FEED_GO_V1_MODELS_SERVE_SESSION_ANON`, default off)

`GET /api/v1/models` is a `MixedAuthEndpoint` (`src/server/utils/endpoint-helpers.ts`): it sets the
credentialed `Vary` and `Cache-Control` for any request naming a session cookie, valid or not
(`requestCarriesCallerCredentials`), then reads the session with `getApiAuthSession({ whenBanned:
'refuse' })` (`src/server/auth/api-auth-session.ts`) and hands the handler its user, or none. With no
API credential, `resolveSession` (`src/server/auth/get-server-auth-session.ts`) reads the hub cookie
(`getHubSession`, whose failure is caught as no session); a cookie that does not resolve writes no
`Set-Cookie` (only a resolved hub session may roll its cookie). So a cookie that resolves to nobody
gets exactly the signed-out body, on the credentialed headers.

Off, every session cookie on the public list is handed back before anything is computed
(`v1-models-session-cookie`, §16.8). On (needs `FEED_GO_SERVE_V1_MODELS`; refused at startup
otherwise), a public list request that names a session cookie and carries no API credential
(`carriesListCredential`: any Authorization line, or a non-empty `token` query value) is read after the
serve-only checks (an `etag` query and an undecided conditional request still fall back first) and
before the port, with the resolver the tRPC routes use (`v1ListSession`, `auth.Resolver.Resolve`):

| The cookie resolves to | Node | Here |
|---|---|---|
| nobody: a token that does not verify here (see below on keys), a revoked one, the moderation account's, a memorialized account's (not impersonated), or no cookie under the names the host reads | the signed-out body, credentialed headers | answered: the signed-out body (the port reads the recorded resolution, `auth.WithResolved`, not the cookie again), the credentialed headers |
| a user | searches as the user (own-content carve-outs, file preferences, metric privacy) | `v1-models-session`; with `FEED_GO_V1_MODELS_SERVE_SIGNED_IN`, answered as that viewer or handed back under a narrower reason (§16.14) |
| a banned user | 403 (`whenBanned: 'refuse'`) | `v1-models-session-banned` |
| a resolve this service does not decide (`session-cache-miss`, `revocation-unconfirmed`, ...) | either | that reason |

Known divergence, shared with the tRPC routes: tokens verify against this service's own JWKS copy. During a
signing-key rotation, or a JWKS fetch failure on this pod only, a token Node still verifies reads as nobody
here, so a signed-in caller gets the signed-out list (private headers, never another viewer's data) where Node
answers as the user; the serve-side parity replay shows it as a body difference.

A request carrying an API credential is decided as before (§16.12 with `FEED_GO_V1_MODELS_SERVE_CREDENTIAL`
on; otherwise `bearer-token`): Node reads the key and never the cookie. The shadow is unaffected.

**Measurement.** `feed_go_v1_models_list_session_total{feed_endpoint="v1-models", class}` counts every
request read here, by what its cookie resolved to: `unresolved` (served), `resolved`, `banned`, `error`
(each handed back). Seeded at 0 for each class; it stays 0 with the switch off (nothing is read then).
`resolved` plus `banned` size a signed-in list port. A served answer is replayed by the serve-side
parity sampler (§7.2) like any other, with the request's own cookies, so a cookie Node reads as a user
shows as a body difference. `v1-models-session-banned` is not seeded (§10): it cannot fire with the
switch off.

**Serving it.** Session-cookie list requests reach this service only where the deployment routes them
here; until then the switch changes nothing observable.

### 16.14 Signed-in callers on the list (`FEED_GO_V1_MODELS_SERVE_SIGNED_IN`, default off)

Off, a session cookie that resolves to a user is `v1-models-session` (§16.13) and a full-scope personal
key is `v1-models-key-full` (§16.12), as before the switch existed. On (it needs
`FEED_GO_SERVE_V1_MODELS` and at least one of `FEED_GO_V1_MODELS_SERVE_SESSION_ANON` and
`FEED_GO_V1_MODELS_SERVE_CREDENTIAL`, the two reads whose signed-in callers it answers: startup refuses
it otherwise), the PUBLIC list answers such a caller for that user as the viewer Node's handler
searches as (`searchViewer`: the session's user, or a full-scope personal key's). It reuses the tRPC
routes' viewer machinery: the session resolver (`auth.Resolver.Resolve`) for the cookie, and for the
key `getBearerTokenUser`'s read of the key's user (`auth.Resolver.keyUser`, the same `session:data2`
entry), through `auth.Resolver.ListCredentialViewer`, which reads the principal exactly once, as
`ListCredential` does (the `lastUsedAt` behaviour is unchanged). The shadow is unchanged.

**What a signed-in viewer changes on Node's list** (non-moderator; a moderator is handed back):

| # | Node (file:line) | What the viewer changes | Here |
|---|---|---|---|
| 1 | `src/pages/api/v1/models/index.ts:84-85` | the browsing level is `nsfw`'s and the region's, **not** the user's saved level or `showNsfw` | the same level as signed out (nothing to port) |
| 2 | `index.ts:57`, `:73-76`, `:104-108`, `:251-262` (`searchViewer`) | `favorites`/`hidden`/`followed`: the handler's `CollectionsRead` 401, the favourites collection, the user's own lists | handed back: `v1-models-signed-in-own-list` (session), `v1-models-key-own-list` (key); answered with `FEED_GO_V1_MODELS_SERVE_OWN_LIST` (§16.16) |
| 3 | `index.ts:257-260`, `src/server/services/model.service.ts:1035`, `:1154-1161`, `:1275`, `src/server/services/blocked-browsing-tags.service.ts` (`resolveBrowsingSettingsAddons` moderator bypass) | a moderator searches with statuses, Private models, unrated models and no addon exclusions | handed back: `v1-models-signed-in-moderator` |
| 4 | `model.service.ts:859-860` | `(poi = false OR mm."userId" = <viewer>)`: the viewer's own POI models | `v1models.RawQuery` binds the viewer |
| 5 | `model.service.ts:862-867` | `(minor = false OR mm."userId" = <viewer>)` where the addons set `disableMinor` | the same clause |
| 6 | `model.service.ts:869-876`, `:1590-1596` | `(NOT EXISTS (<excluded tag>) OR m."userId" = <viewer>)`; the transform still drops an excluded-tag model, the viewer's own included | the same clause, the same transform |
| 7 | `blocked-browsing-tags.service.ts:55-63` (`isOwnScoped`) | a `username` filter naming the viewer keeps the addon tag exclusions off | handed back: `v1-models-signed-in-own-username` (also for a viewer whose username is not ASCII, with any `username` filter). With `FEED_GO_V1_MODELS_SERVE_OWN_USERNAME` (default off; needs `FEED_GO_V1_MODELS_SERVE_SIGNED_IN`): answered, a non-ASCII viewer username compared as JS `toLowerCase` reads it (only U+212A lowers to ASCII, `k`; nothing is handed back), the addons' excluded tags left out of the input (`withVersionsInput.ownScoped`). `getModelsRaw` mutates its input in place, so they then reach neither the statement's tag clause, nor the transform's excluded-tag drop (`model.service.ts:1599`), nor `getShowcaseImageFilter`'s input tags (`model.service.ts:7489`). The showcase filter's own resolution names no owner and is unchanged. A non-ASCII viewer username is compared exactly as JS `toLowerCase` reads it: only U+212A (the Kelvin sign) lowers to ASCII (`k`), U+0130 lowers to `i` plus a combining dot and every other non-ASCII character stays non-ASCII, so such a viewer is either the filter or not, and nothing is handed back. `feed_go_v1_models_list_own_username_total{outcome=answered\|off}` counts the outcomes |
| 8 | `model.service.ts:7436-7440`, `blocked-browsing-tags.service.ts:178` | the showcase filter passes the viewer's own images | `v1models.viewerShowcaseFilter` |
| 9 | `model.service.ts:7470-7480`, `:7526-7546` | metric privacy: the viewer's own models show their hidden downloads and tips, and their owner is no membership candidate | `versionParts.isOwner` |
| 10 | `src/server/services/model-search.service.ts:356`, `:379`; `src/server/utils/model-helpers.ts:68-75` | each version's primary file is picked with `{ ...defaults, ...user.filePreferences }` | `v1models.FilePreferences` over the session entry's `filePreferences` (`auth.SessionUser.FilePreferences`); a value whose spread or `===` is not reproduced exactly (not an object; a scored key not a string): `v1-models-signed-in-file-preferences` |
| 11 | `model.service.ts:847-857` (`modelNotWithheldSql`), `:7413` | none: the list passes `includeWithheld` | nothing to port |
| 12 | `src/server/utils/endpoint-helpers.ts:856-864` | the credentialed headers (as for any cookie or key); a banned session is Node's 403 | unchanged (`v1-models-session-banned`); a banned or memorialized user's full key stands for no session: the signed-out body, as Node answers it |
| 13 | `index.ts:126` | a signed-in caller is not shadow-sampled | the serve-side parity replay covers it (below) |
| 14 | hidden preferences | none: this route reads no hidden-preferences cache; hidden tags, users and models reach it only as query keys (`excludedTagIds`, `excludedUserIds`, `excludedModelIds`), unported for every caller | unchanged (`v1-models-excluded*`) |

A session-entry read that misses or fails keeps its own reason (`session-cache-miss`,
`session-cache-cleared`, `session-id-mismatch`, `bearer-user-shape`, `bearer-system-account`). Known
divergence, shared with the tRPC routes (§9): Node may roll a resolved session's cookie (a `Set-Cookie`
on the answer); this service never sets one, so the caller's next Node request rolls it, and a
serve-parity replay that Node rolled reads as a `set-cookie` header difference (the body is compared
apart).

**Measurement.** `feed_go_v1_models_list_session_total` gains `signed-in` (a non-banned user with the
switch on: answered, or handed back under a `v1-models-signed-in-*` reason; `resolved` is then never
counted). `feed_go_v1_models_list_key_total` gains `full-viewer` (a full key whose user was read) and
`full-no-session` (a banned or memorialized user's full key: answered signed out); with the switch on,
`full` is a full key whose user was not read here. All seeded at 0. The new reasons are not seeded:
they cannot fire with the switch off.

**Parity.** Every signed-in answer is replayed by the serve-side parity sampler (§7.2,
`FEED_GO_SERVE_PARITY_SAMPLE_RATE`) to the Node app a hand-back reaches: a session's answer with the
request's own cookies (a cookie is no API credential, so it was never `skipped_credential`), a full
key's answer with its key (`parityReplaysCredential`, viewer class `full-key-user`; the served read had
no `lastUsedAt` write due, so the replay writes nothing new). Node then searches as the same user, so
any viewer-dependent difference reads as a `serve-parity` mismatch on `feed_go_shadow_compare_total`
before any ramp.

**Serving it.** Signed-in list requests reach this service only where the deployment routes them here;
until then the switch changes nothing observable.

### 16.15 API keys with no ApiKey row, on all three v1 routes (`FEED_GO_V1_ANSWER_UNKNOWN_KEY`, default off)

With `FEED_GO_BEARER_KEY_MISS_FILL` a principal-cache miss is read from the primary exactly as
`getSessionFromBearerToken` reads it (`sqlAPIKeyByHash`). When that read finds no row (an unknown key,
one revoked by deleting its row, an expired one, a type outside the allow-list) the app returns `null`
for the key (`src/server/auth/bearer-token.ts`, `if (!apiKey) return null`), writes nothing and caches
nothing. What each route then answers, read from the Node source:

| Route | Wrapper and session read | Node's answer to a null bearer session |
|---|---|---|
| `GET /api/v1/images` | `PublicEndpoint`; the handler's `getApiAuthSession({ whenBanned: 'anonymous', scope })`. `resolveSession` returns the bearer's result without reading a cookie. | The signed-out page (no viewer), 200. |
| `GET /api/v1/models` | `MixedAuthEndpoint`'s `getApiAuthSession({ whenBanned: 'refuse', scope: MODEL_VIEW_SCOPE })`; `applySessionScope` passes a null session through. | The signed-out body (`user` undefined), 200. An own list (`favorites`, `hidden`, `followed`) depends on the user and stays handed back. |
| `GET /api/v1/models/[id]` | `withBlockScope`: an opaque bearer goes to `resolveHubTokenClaims`, whose null (no session) hands the request to `PublicEndpoint`; with the app-blocks runtime flag off it goes there directly. `PublicEndpoint` reads no session. | The body any caller gets, 200. |

No route answers 401: the 401s in `endpoint-helpers.ts` belong to `AuthedEndpoint` and the partner and
admin wrappers, none of which these routes use, and `withBlockScope`'s `invalid block token` 401 is only
for a token shaped as a block JWT (handed back here as `v1-models-block-token`) or a suspended app's
OAuth token (which has a row). Both wrappers pick `Vary: Authorization, Cookie` and the private
`Cache-Control` from `requestCarriesCallerCredentials`, a header read that does not ask whether the key
resolved. So Node's answer is the one each route already gives a key it decides as signed out, and with
the switch on (`Server.V1AnswerUnknownKey`, `answerUnknownKey`) this service answers it on that path:
the images page with no viewer, the list marked signed out, `[id]` marked decided. Each route still
needs its own key switch (`FEED_GO_V1_IMAGES_SERVE_BEARER`, and `FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN` for
a `?token=`; `FEED_GO_V1_MODELS_SERVE_CREDENTIAL`; `FEED_GO_V1_BEARER_AUTH`).

The decision is a mark, not a reason: `fillPrincipal` wraps its `bearer-key-unknown` fallback in a type
`auth.UnknownKey` reads, and `imagesQueryToken` keeps the mark on its `v1-images-query-token-miss`.
The reasons are unchanged, so with the switch off every request is handed back exactly as before.
Nothing else is marked: a miss that was not read (`bearer-key-cache-miss`: no primary, a shadow sample, a
full fill bulkhead), a failed read (`bearer-key-miss-failed`) and a revocation tombstone
(`bearer-key-revoked`: the app re-reads the primary there, which this service does not; the row may
still exist, e.g. after a scope change) all stay handed back.

**The webhook token.** `readRequestBearerToken` drops a `?token=` equal to `WEBHOOK_TOKEN` (or the
previous one), and `resolveSession` then reads the cookies. Such a value has no ApiKey row, so it is
indistinguishable here from an unknown key, and this service does not hold the secret. With no session
cookie the cookie read finds nobody (`getHubSession` reads only the session cookie; the preview cookie
exists only on PR previews), so the answer is the same signed-out body, and the headers are the
credentialed ones either way (`requestCarriesQueryToken` does not compare with the webhook token). With
a session cookie it may find a user, so such a request is handed back (`v1-unknown-key-cookie`). On the
list that case never gets here: `v1ModelsServeOnly` hands back every credentialed request naming a
session cookie first. An Authorization header is never the webhook token, so a header key with no row is
answered with a session cookie too, as Node reads no cookie once it has a bearer.

**Window.** A key created between this service's primary read and the moment Node would have read it is
answered signed out here and signed in by Node; the same window exists, the other way round, for every
filled key. Only the list's answers are replayed by the serve-parity sampler with their credential (class
`api-key-signed-out`); the images answers class as `api-key-anon` and the `[id]` answers carry an Authorization
header, so both are skipped (`skipped_credential`): nothing compares them against Node.

**Metrics.** `feed_go_v1_unknown_key_total{feed_endpoint, outcome}` counts every such key on the three
routes, on or off: `signed-out` (answered, or then handed back as any signed-out key would be, e.g. an own
list), `cookie` (handed back `v1-unknown-key-cookie`), `off` (the switch off: handed back
`bearer-key-unknown` or `v1-images-query-token-miss`). The list's key class stays `miss` and the images
`?token=` class stays `miss` either way.

**Site search too (`FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY`, default off).** `POST /api/search/[...path]` is
`MixedAuthEndpoint(handler, ['POST'])` with no `scope`. Its `getApiAuthSession({ whenBanned: 'refuse' })`
returns the bearer's `null` as is (`resolveSession` reads no cookie once it has a bearer; nothing is
banned), so the handler searches as a signed-out visitor: rate window by IP, the signed-out viewer and
browsing level, then its own `Cache-Control: private, no-store`, after the wrapper's credentialed
`Vary: Authorization, Cookie`. A blocked region's request gets the handler's 451 with the wrapper's
`Cache-Control: max-age=0, private, no-cache`. With the switch on (`Server.SearchAnswerUnknownKey`,
`searchUnknownKey`) feed-go gives both answers; the 451 also needs `FEED_GO_SEARCH_ANSWER_REGION_BLOCKED`.
It needs `FEED_GO_BEARER_AUTH` and `FEED_GO_SEARCH_SERVE_CREDENTIAL` (startup refuses it without them:
`SiteSearch.ValidateUnknownKey`), and does anything only with `FEED_GO_BEARER_KEY_MISS_FILL`. A `?token=`
never reaches it: site search hands every `?token=` back unread (`bearer-query-token`), with or without a
session cookie, so the v1 routes' webhook-token case (`v1-unknown-key-cookie`) has no site-search
counterpart. A blocked region's request with a verified-crawler header stays the `region-blocked`
(`crawler`) hand-back, as for any credential. The golden
(`testdata/golden/site-search-unknown-key/answers.json`) was checked against the real Node wrapper and
session layer by `src/server/__tests__/feed-go-site-search.golden.test.ts` until the route's Node
implementation was deleted (§20.3); it is now a frozen record of Node's answers. Counted in
`feed_go_v1_unknown_key_total{feed_endpoint="site-search"}` (`signed-out`, `off`).

**The key's hash prefix in the log.** A fallback log line on a `bearer-*` reason, for a key that reached
the principal read, carries `key_hash8`: the first 8 hex characters of the key's `SecretHash`, the hash the
principal cache and the primary are read by (`auth.KeyHash8`). This tells repeated hand-backs apart by
key. It is never the key and never the whole hash (32 bits of a SHA-512 over the key and the app's
secret). It applies on every route, the v1 routes included.

### 16.16 Own lists on the list: `hidden`, `followed`, `favorites` (`FEED_GO_V1_MODELS_SERVE_OWN_LIST`, default off)

Off, a query naming one of the caller's own lists is handed back whatever its value
(`v1-models-signed-in-own-list` for a session, `v1-models-key-own-list` for a key), and a signed-out
caller naming `favorites` or `hidden` is the authed-only 401's fallback (§16.8), as before the switch
existed. On (it needs `FEED_GO_V1_MODELS_SERVE_SIGNED_IN` and `REST_SCOPE_ENFORCE` set: startup refuses
it otherwise), the PUBLIC list decides the caller as the Node handler does and reads the lists for it.
The shadow is unchanged (a sample is never signed in).

**Node, read from the source.**

| # | Node (file:line) | Behaviour |
|---|---|---|
| 1 | `src/pages/api/v1/models/index.ts:57`, `:71-77` | `favorites` or `hidden` NAMED (`Object.keys(req.query)`, any value, `false` included) with no session user, or with a credential `requestHoldsScope(req, { scope: CollectionsRead })` refuses: `401 {"error":"Unauthorized"}`, before the schema's 400 and the paging 429. `followed` is not checked. |
| 2 | `src/server/auth/session-scope.ts` `requestHoldsScope` | true for a request with no token scope (a browser session); true unless `REST_SCOPE_ENFORCE=enforce`; under enforce, the key's scope must hold CollectionsRead (1 << 17). |
| 3 | `MixedAuthEndpoint(..., { scope: MODEL_VIEW_SCOPE })` → `applySessionScope` | under enforce a key holding neither ModelsRead (1 << 2) nor AIServicesRead (1 << 14) has no session (so row 1's 401 for favorites / hidden); a client-credentials or runner token, a banned or memorialized user's key and the moderation account have none in any mode (`getSessionFromBearerToken`, `getBearerTokenUser`). |
| 4 | `index.ts:104-109` → `src/server/services/user.service.ts` `getUserBookmarkCollections` | a truthy `favorites` reads the user's `mode = Bookmark` collections on the replica and CREATES the Article and the Model one when either is missing (`dbWrite.collection.create`); the Model one's id is `collectionId`. Before the `query && page` 400 and the search. |
| 5 | `index.ts:186-189`, `:251-262` `searchViewer` | a session or full-scope key searches as its user; any other key as its user with moderator rights withheld (`withModeratorRightsFor`) only when `hidden`, `followed` or `favorites` reads true and `availability` is not Private, else signed out. |
| 6 | `src/server/services/model.service.ts:849` | `hidePrivateModels = !ids && !username && !user && !followed && !collectionId`: a followed or favorites list lists non-Public versions. |
| 7 | `model.service.ts:956-963` | `hidden && sessionUser?.id`: `EXISTS (SELECT 1 FROM "ModelEngagement" e WHERE e."modelId" = mm."modelId" AND e."userId" = <viewer> AND e."type" = 'Hide'::"ModelEngagementType")`, after the `types` clause. |
| 8 | `model.service.ts:965-985` | `followed && sessionUser?.id`: the user's `UserEngagement` rows of type Follow; `mm."userId" IN (<targets>)`, or `1 = 0` for none. |
| 9 | `model.service.ts:657-659`, `:1194-1230`; `src/server/services/collection.service.ts` `getUserCollectionPermissionsById`, `getAvailableCollectionItemsFilterForUser` | a `collectionId` skips the Recently Added 400; the owner reads; `EXISTS (SELECT 1 FROM "CollectionItem" ci WHERE ci."modelId" = mm."modelId" AND ci."collectionId" = <id> AND (ci."status" = 'ACCEPTED' OR (ci."status" = 'REVIEW' AND ci."addedById" = <viewer>)))` after the `supportsGeneration` clause; Recently Added joins the item and orders by `ci."id"` instead. |

**Here.** Each caller, as the route decides it (`signedInViewer`, `scopedOwnList` in
`internal/server/v1models.go`):

- a session or a full-scope personal key (`FEED_GO_V1_MODELS_SERVE_SIGNED_IN` decides them; a
  moderator is still handed back first): no token scope / every bit, so row 1 never refuses it and
  `REST_SCOPE_ENFORCE` changes nothing; answered as the viewer, own lists read
  (`v1models.ListRequest.OwnList`);
- a scoped key: its user and scope are read with the principal (`auth.ListOptions.ScopedUser`, the
  principal still read once). Rows 3 and 1 decide the 401 with `REST_SCOPE_ENFORCE` exactly as the app
  reads it (`off`, `report`, `enforce`; anything else `off`): `v1-models-own-list-key-no-session` or
  `v1-models-own-list-key-scope`, written as Node's 401 (fixed answer kind
  `v1-models-own-list-unauthorized`, on with this switch). Otherwise row 5: the user (never a moderator
  here) when an own list reads true, else the signed-out body with the own-list keys read false.
  `followed` with no session (Node's signed-out search with `hidePrivateModels` off) is handed back
  (`v1-models-own-list-signed-out`).

The port (`internal/v1models/ownlist.go`, `raw.go`) reads rows 4, 7, 8 and 9 on the replica, as Node's
`dbRead`, and binds the clauses at Node's place in the AND list with Node's text.

**Still handed back**, each under its own reason: a favorites request whose Article or Model bookmark
collection is missing (`v1-models-own-list-favorites-missing`: Node writes first; counted
`favorites-missing`, to measure before deciding whether to accept the case or give this service a write
path); several Model bookmark collections (`-favorites-multiple`: `collections.find` picks from an
unordered read); the collection gone between the two reads (`-favorites-gone`) or not the viewer's
(`-favorites-permission`); Recently Added favorites without `FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT`
(`-favorites-recently-added`; with it, answered: below); a favorites text query with `page` (`-favorites-query-page`: row 4 runs before
that 400); a value the schema rejects (`v1-models-own-list-input`); and, unchanged, `availability` (an
unported key), a moderator's session or full key, an OAuth client's key or Access token, a banned user's
full key and an unknown key (`v1-models-key-own-list`).

**REST_SCOPE_ENFORCE.** Read from the app's own variable name (no feed-go name). It is not in this
service's pod environment today: the release owner adds it, with the same value the Node pools run,
before the switch is turned on. Startup refuses the switch without it, so an unset value can never read
as `off` here while the app enforces.

**Recently Added favorites (`FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT`, default off).** With
`FEED_GO_V1_MODELS_SERVE_OWN_LIST` and `FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED` on (startup refuses
it without either), a favorites list sorted `Recently Added` is answered instead of handed back. Node,
read from the source:

| # | Node (file:line) | Behaviour |
|---|---|---|
| 1 | `index.ts:104-109`, `model.service.ts:657-659` | the favorites read gives the list its `collectionId`, so getModelsRaw's `Recently Added sort requires a collectionId` 400 does not fire (without favorites it still does: §16.8's answer). |
| 2 | `model.service.ts:1211-1215`, `:802`, `:1420-1422` | `JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = <id> AND <the item filter of row 9>` in the FROM (`${fromClause}\n      ${rangedJoin}\n      ${collectionJoin}`), in place of the EXISTS: its values bind before the WHERE's. CollectionItem is unique on (`collectionId`, `modelId`), so no row repeats. |
| 3 | `model.service.ts:1254` | `ORDER BY ci."id" DESC`: the item id alone (not its `createdAt`), CollectionItem's primary key, so no two rows tie and no tie-breaker is needed. |
| 4 | `model.service.ts:1262-1268`; `src/server/utils/pagination-helpers.ts` `getCursorClauses`, `parseCursor` | one sort field: never split; a truthy cursor is `((ci."id" <= <cursor>))` pushed into the AND list after the collection's place, before the browsing level. The REST cursor is a string: parseInt of its leading digits, in `[0, 2147483647]` (`CURSOR_MIN` is 0), else a 400; a token with a `-` that is not an integer takes the date branch and binds a Date against the int column (Postgres refuses it: a 500), as does a strict ISO string (`keysetCursorSchema`'s Date). |
| 5 | `model.service.ts:1418`, `:1424`, `:1524-1530` | `ci."id" as "cursorId"`; `LIMIT take + 1`; the popped lookahead row's `cursorId \|\| undefined` is `nextCursor`. node-postgres reads the int4 as a number, so `metadata.nextCursor` is a bare number and `nextPage` carries `cursor=<id>` (`index.ts:217-218`, `getNextPage`). `getModelsWithVersions` keeps the statement's order. |

Here (`internal/v1models/raw.go` `RawQuery`, `orderBy`; `rows.go` `cursorIDOf`; `serve.go`
`nextCursorValue`): the same join text, bound values and order; the cursor as §16.8 reads it, a date
or ISO token falling back `v1-models-cursor`; the int cursor column kept as its decimal text and written
back as a number on this sort only. Every other sort over the favorites collection keeps the EXISTS. A
favorites text query sorted Recently Added is still `v1-models-sort-recently-added-query` (the search
runs first).

**Measurement.** `feed_go_v1_models_own_list_total{feed_endpoint, caller, outcome, reason}`: caller
`session`, `full-key`, `scoped-key`; outcome `answered`, `unauthorized`, `fixed` (another answer the
request alone decides: a 400, a 429), `favorites-missing`, `handed-back`; `reason` is `""` on every
outcome but `handed-back`, where it is the request's fallback reason (the `reason` of
`feed_go_fallback_total`) when `OwnListHandBackReasons` holds it (the list route's request-determined
reasons, the compute's `deadline`, `canceled` and `panic`, and the own-list, signed-in, cache and store
reasons the list compute can end in), `error` for a failure that is no fallback, and `other` for anything
else, so the label stays bounded. Seeded at 0: every caller's other outcomes under `""`, `handed-back`
under every reason of the set. A ledger test fails when the code grows an own-list or signed-in reason
the set lacks.

**Parity.** A session's own list is replayed by the serve-side parity sampler with the request's cookie, a
full key's with its key (`full-key-user`), and a scoped key's own list answered for its user with its key
(viewer class `scoped-key-own-list`, `parityReplaysCredential`); a scoped key answered signed out keeps
`api-key-signed-out`. A favorites replay to Node can itself create a missing bookmark collection; it is
only replayed when this service answered, which it does only when both collections already exist.

## 17. `model.getAssociatedResourcesCardData` (tRPC, shadow only)

A model page's Suggested Resources cards: `src/server/routers/model.router.ts` (`publicProcedure`,
input `getAssociatedResourcesSchema`, the `associationSourceVisible` middleware) →
`getAssociatedResourcesCardDataHandler` (`src/server/controllers/model.controller.ts`). Ported in
`internal/modelfeed/assoc*.go`, wired in `internal/server/associated.go`, compared at
`POST /internal/shadow/model.getAssociatedResourcesCardData` (`feed_endpoint="model-associated"`).
No public route and no Go-first probe: a probe needs a case in the server's golden probe harness
(`internal/server/probe_test.go`), which these fixtures are not in yet.

### 17.1 What the Node path does

1. **Levels.** `applyDomainFeature` on the raw input (`stripBlockedForNonModerator`, the domain
   clamp); then the schema's `browsingLevel` default (`allBrowsingLevelsFlag`). No saved level is
   read. The schema keeps `fromId`, `type` (`Suggested`) and `browsingLevel`; zod strips the rest.
2. **Source visibility.** Not for a moderator or `fromId` 0: the source model's `poi` and owner; a POI
   model is its owner's and moderators' (`canViewPoiModel`), anyone else gets NOT_FOUND.
3. **Targets.** The `ModelAssociations` rows of the source and type, by `index`; a falsy `toModelId`
   is an article card (`getArticles`). With `type` Suggested, `getSponsoredModel` may put a paid run
   in the second slot (`creator-promotions`).
4. **Models.** `getModelsRaw` with `ids` (so Private versions are listed), the default sort, no
   `take` (at most 101 rows, none popped), no `include` (no frames or event hats). Its addon
   resolution mutates the handler's `modelInput`, so the image read sees the same exclusions.
5. **Images.** `getImagesForModelVersion` over every item's shown version: one image per version,
   viewer-specific (`blockedFor`, the minor content rule, `modelRestricted`, the excluded tags, the
   level), no tags, no meta, rows untrimmed. Then `associatedCardImages`: the showcase hold
   (`holdShowcaseImages`, owner exempt, moderators skip it) and `filterImagesForViewer` at every level.
6. **Cards.** Per item: dropped with no image; `canGenerate` from `resolveCanGenerateForVersions`
   (`getResourceCanGenerate` with the hidden gate rules, `isGenerationEligible`, a Wildcards
   version's own gate); metric privacy as model.getAll's; a taken-down model keeps its card with
   `images: []`.
7. **Answer.** The association order (a repeated id repeats the card), without models the page query
   did not return and without owners in the viewer's `HiddenUsers` / `BlockedByUsers` /
   `BlockedUsers` caches (user `-1` signed out); each card `{ resourceType: 'model', ...model, tags,
   hashes, hiddenMetrics, rank, images, canGenerate, version, sponsored }`.

### 17.2 What is ported, and what falls back

| Area | Ported | Falls back (reason) |
|---|---|---|
| Input | `fromId` (int4), `type`, `browsingLevel`; the client keys `authed` / `direction` | any other key (`input-unknown-key`); a value the schema refuses, a fractional or out-of-int4 `fromId`, a non-numeric or negative `browsingLevel` (`input-invalid`) |
| Viewer | as §4 | a banned session (`model-assoc-banned-session`); a POI source for a viewer who may not see it (`model-assoc-source-hidden`: Node's 404, never sampled) |
| Targets | model associations | an article among them (`model-assoc-articles`); more than 100 distinct models (`model-assoc-many`); with `creator-promotions` not known off for the viewer (`FEED_GO_CREATOR_PROMOTIONS`, as §8), any approved model-card run on the source resolved within 7 days, live or not (`model-assoc-sponsored`: Node picks one at random) |
| Caches | model.getAll's (§15.2), including the misses it computes; the hidden-preferences hash | a missing hidden-preferences field (`model-assoc-hidden-prefs-miss`: Node reads the database and writes it); the gallery-settings and held-level fallbacks of §15.2 |
| canGenerate | coverage (`generation-coverage-next` mirrored by `FEED_GO_GENERATION_COVERAGE_NEXT`, both states), the explicit-coverage versions, Private versions, `hidden` gate rules on version ids or ecosystems for moderators / nobody / signed out testers (an ecosystem reaches a version through its base model's own ecosystem key, `gateEcosystems` in basemodels.json: isTargetedBy's answers, regenerated by `scripts/feed-go-basemodels.ts` and held to Node by its drift test) | a shown Wildcards card (`model-assoc-wildcards`); the gate rules unmigrated or unreadable (`gate-rules-unmigrated`, `gate-rules-unreadable`); a `hidden` testers rule naming a version that would generate, by id or ecosystem, for a signed-in non-moderator (`gate-rules-testers`: testing access is a per-user Flipt answer) |

### 17.3 Sampler, comparison, measurement

The Node sampler (`src/server/trpc/feed-go-shadow.ts`) mirrors the procedure under its own flag,
`feed-go-shadow-model-associated` (default off), with the shared URL, sample rate and in-flight cap
and its own per-second bucket. The comparison is §7's over an array: `shadow.ClassifyArray` keys the
cards by `id`; categories are `*.<field>`. An answer that loaded no model row is `served_empty` /
`match_empty`.

**Signed-in coverage.** A signed-in browser batches the procedure when `trpcBatching` is on for it,
and the sampler never samples a batched call, so the shadow sees anonymous sessions and signed-in
sessions with batching off only. Each compared sample is therefore also counted by its viewer class,
`feed_go_shadow_compare_viewer_total{feed_endpoint="model-associated",viewer,result}`, with `viewer`
one of `anon`, `user`, `owner` (the source model's owner) and `moderator` (`modelfeed.ViewerClasses`,
a fixed set, each seeded at 0 for `match`). The serve gate requires a minimum number of compared
samples in every class, not only an overall match rate.

🔴 **Serving this procedure is blocked** until one of these holds: signed-in calls are sampled (a
per-call capture inside a batch, or a signed-in cohort with batching off), or the serving transport
takes unbatched calls only, so every call Go would serve is a shape the shadow measured.

```promql
sum by (viewer) (increase(feed_go_shadow_compare_viewer_total{feed_endpoint="model-associated"}[7d]))

sum(rate(feed_go_shadow_compare_total{feed_endpoint="model-associated",result="match"}[1h]))
  / sum(rate(feed_go_shadow_compare_total{feed_endpoint="model-associated",result=~"match|fields|order|membership"}[1h]))

topk(10, sum by (reason) (rate(feed_go_fallback_total{feed_endpoint="model-associated",mode="shadow"}[1h])))
```

### 17.4 Parity evidence and known divergences

`testdata/golden/model-assoc` (written by `gen-assoc.mjs`, README "model-assoc"), run by
`internal/modelfeed/assoc_golden_test.go`. Divergences:

- those of §15.7 that apply (timing, cache staleness, the replica-only reads);
- `isBaseModelGenerationDisabled` is its own list in `basemodels.json` (`generationDisabled`, from the
  Node function), read with `.some` semantics: a base model with a later disabled generation override
  does not generate, as in Node;
- the two explicitly covered version ids are constants transcribed from
  `src/shared/constants/generation.constants.ts`;
- the gate rules are read live on every call; Node answers its last good read when the read fails,
  which falls back here.

## 18. `POST /api/search/[...path]` (site search; shadow; served only behind `FEED_GO_SERVE_SEARCH`, default off)

> **Node's implementation is deleted (§20.3).** What follows describes the Node path this port was
> held to (18.1), the shadow (18.4) and the serve-side parity replay (18.6) as they ran while it
> existed; both comparisons are off now. The port, its switches and its fallbacks are unchanged.

The site's search UI speaks the Meilisearch protocol to `/api/search/*` instead of to the search
backend: `multi-search`, `indexes/:uid/search` and `indexes/:uid/facet-search`
(`src/pages/api/search/[...path].ts` → `src/server/services/site-search.service.ts`). A production CPU
profile showed it the top allocator of the Node pool that serves it, about 8 ms of CPU per request:
nearly all of it parsing the backend's answer (about 0.8 MB on a multi-search) and writing it again
with `JSON.stringify`, for every request whose hits need reshaping (every models query does). Ported in
`internal/sitesearch` (the pure part) and `internal/server/sitesearch.go` (the session, the host, the
rate limit, the routes); compared at `POST /internal/shadow/api/search`.

### 18.1 What the Node path does

1. **Wrapper** (`MixedAuthEndpoint`, `POST` only): `Vary` (`Authorization`, or `Authorization, Cookie`
   with a credential), CORS (`*`, `POST`), the session (cookie or API key; a banned session is a 403).
2. **Policy**: `applyApiRequestPolicy` (the path is outside the proxy matcher): a blocked region's 451;
   the default `Cache-Control`; the verified-crawler header is REMOVED (the path is not bot-aware), so no
   crawler ever reaches the answer. Then the handler's own `Cache-Control: private, no-store`.
3. **Rate limit** (`checkSiteSearchRateLimit`): a fixed 60 s window on the cache cluster,
   `site-search:rate-limit:user:<id>` (300) or `…:ip:<address>` (600), fail open; past it a 429.
4. **Profanity** (civitai.com only, `features.isGreen`): any `q` the managed (or shipped) profanity
   list matches is a 422.
5. **Viewer** (all of it from the session and the host, never from the body): `userId`, `isModerator`
   (a session keeps moderator rights), the domain cap (`requestDomainBrowsingLevelCap`: signed out PG,
   signed in on the SFW site PG|PG-13, else none), `collectionImageLevel` (signed in, no cap, not a
   moderator: the viewer's own level unless it is every level), `showSfwFace` (the viewer's level has
   no mature bit).
6. **Body**: the zod schema of the route (unknown keys stripped, so vector search, ranking details and
   federation are unreachable); a retired or unknown index is a 403.
7. **Call** (`withViewer`): the viewer's clauses ANDed on as separate filter-list elements after the
   client's (so a client string cannot close a parenthesis around them): on models, unless a moderator,
   `poi != true` and `availability != Private`, each `OR user.id = <viewer>` for a signed-in viewer;
   under a cap, the index's browsing-level clause (comics by subset). A models query that lists its
   attributes also fetches `sfwName`.
8. **Answer**: a backend 4xx is answered as it came; 5xx / unreachable a 503; a refused key a 502.
   A 200's hits are reshaped per index for the viewer (`shapeHits`): `sfwName` never sent and the
   civitai.com face swapped in; under a cap images, covers and highlight copies above it dropped and
   avatars without a rated-inside picture removed; collections at the viewer's own level. With
   `site-search-passthrough` on and nothing to reshape, the backend's bytes are sent unparsed.

### 18.2 Where it lives, and why here

In feed-go, as one more endpoint: everything the answer depends on is already ported here and held to
Node by its own tests — the session resolver (§4), the host colours, region rules and domain cap
(`internal/browsing`), the API-policy region block (§6.2), the shared serve bulkhead and fallback
proxy (§6.1), the shadow queue, comparator and metric families (§7), the CPU-per-phase measurement
(§10). A separate service would have to re-port the session and policy rules and their tests, which
is where a viewer-scoping mistake would come from. The search backend client is the route's own
(`sitesearch.Client`): Node puts no circuit or limiter on this backend (unlike the model search,
§16.11), and the serve slots bound the calls in flight.

**The reshaping does not decode the answer.** The answer is scanned into raw members, and only the
members a rule changes are rebuilt; every other byte is copied as the backend wrote it. That is where
the CPU goes in Node, and it is the reason for the port.

### 18.3 What is ported, and what falls back

| Area | Ported | Falls back (reason) |
|---|---|---|
| Route | the three paths, `POST`; with `FEED_GO_SEARCH_ANSWER_METHOD` on, any other method gets MixedAuthEndpoint's own answer, written before anything else is read (a blocked region included: the handler applies the API policy after the wrapper): OPTIONS the CORS preflight's 200 (no body, `Access-Control-Max-Age: 7200`), any other method the 405 `{"error":"Method not allowed"}` with Next's ETag (a conditional request that ETag satisfies gets Next's 304), each with next.config's header, the wrapper's Vary and CORS headers (`Access-Control-Allow-Methods: POST`) and no Cache-Control (the route is outside the proxy matcher); outcome `fixed_answer` | another path, `/api/search/token` included (`search-path`), an escaped segment (`search-path`), another method (`method`; with `FEED_GO_SEARCH_ANSWER_METHOD` on, only a request Next could answer otherwise: a method other than GET, HEAD, PUT, DELETE, PATCH or OPTIONS, which Node's HTTP parser may refuse before the app (`search-method-method`), a declared body or a charset other than UTF-8, which Next's body parser reads before the wrapper (`search-method-body`), a path Next does not route to the handler: an empty or trailing-slash path, an empty, `.` or `..` segment, an escaped segment, `token` in any case (`search-method-path`), a conditional 405 `v1models.Fresh` does not decide as Next does (`search-method-conditional`)) |
| Body | the three zod schemas, key by key (generated into `inputschema/schemas.json`, held by `TestInputKeyLedger`), the windows clamped to 1000 | a value zod refuses or one not proven accepted (`search-input-invalid`), a key the schema lacks (`input-unknown-key`, after the refusals; except on `facet-search` the search schema's keys the facet schema lacks, which the site's search client sends and zod strips: dropped unread as Node drops them, `facetStrippedKeys`), a duplicate key (`search-input-duplicate`), not JSON or not UTF-8 (`search-input`), not `application/json` UTF-8 (`search-content-type`), past 1 MiB (`search-body-size`) |
| Viewer | signed out; session cookies (§4) with the session user's saved `browsingLevel` / `showNsfw`; moderators; with `FEED_GO_SEARCH_SERVE_CREDENTIAL` on (public route only), an `Authorization` API key as MixedAuthEndpoint resolves it (§4.2 rows 1-18): a full-scope personal key as its user (a cookie session's views: `rest-viewer.ts`), a key that is no session (a banned or memorialized user's, a provider or orchestrator token, a client-credentials or runner key) signed out, a header with no token by its cookies | any API credential, header or `?token=` (`bearer-token`); with the switch on, a `?token=` (`bearer-query-token`), several `Authorization` lines (`bearer-multiple-headers`), a key short of a cookie session's views (`bearer-scoped-key`: with no `scope`, its answer depends on `REST_SCOPE_ENFORCE`; decided with `FEED_GO_SEARCH_SERVE_SCOPED_KEY` for a cached key, `FEED_GO_SEARCH_SERVE_OAUTH_KEY` for one never cached), and every key §4.2 does not decide under its own reason; a banned session, Node's 403 (`search-banned`); preferences of a kind not read as JavaScript reads them (`search-session-shape`) |
| Host | the colours, the domain cap, region restriction; on the SFW site the profanity check (`internal/profanity`, below), ASCII text only, and with `FEED_GO_SEARCH_PROFANITY_UNICODE` on any text it proves; with `FEED_GO_SEARCH_SERVE_PROFANITY` on, a query the check refuses is answered with Node's 422 refusal (`nodeanswer.SearchRefusedBody`, the route's headers and Next's ETag; a conditional request that ETag satisfies gets Next's 304, `v1models.Fresh`; outcome `fixed_answer`), after the rate limit counted it as Node does | public route only, SFW site: any query the check cannot prove clean, and with the switch off (the default) or on a conditional request `v1models.Fresh` does not decide as Next does (`ConditionalUnsupported`) a query it refuses (`search-profanity`; the conservative rules below). A refused query past the rate limit is `search-rate-limited`, as Node answers the 429 first. A shadow sample is checked and counted, never handed back nor answered: Node samples only after its own check passed |
| Indexes | the seven searchable ones | a retired or unknown index (`search-index`) |
| Answer | a 200 reshaped exactly as `shapeHits` does, per index | a non-200 (`search-upstream-status`; Node answers it), no answer (`search-upstream-unavailable`), invalid JSON, invalid UTF-8, a hit that is not an object on an index that reshapes, a duplicate key, a rating or id that is not a plain number (`search-upstream-shape`: each a case where JavaScript's coercion is not reproduced) |
| Public route only | the rate limit, counted first and refunded on a hand-back (18.6) | a window at its ceiling (`search-rate-limited`: Node answers the 429 and counts it), a signed-out caller without a usable `cf-connecting-ip` (`search-rate-limit-ip`: Node keys it by another derivation), an `etag` query (`search-etag`: the wrapper may add `X-Expires`); a blocked region is ALWAYS handed back (`region-blocked`), whatever `FEED_GO_ANSWER_REGION_BLOCKED` says, because Node's 451 here carries the wrapper's headers |

**Security-relevant parity risks, and what holds each.** The answer is per viewer; a wrong viewer or
a wrong clause leaks hidden, private or mature results.

- *The viewer is only ever the session's.* The body and the headers cannot name a user, a level or a
  moderator; the resolver is §4's. `ViewerOf` is pinned case by case against the handler's rules
  (`TestViewerOf`), and the golden fixtures run the same viewers through both runtimes.
- *Every clause Node adds, Go adds, and as separate list elements.* `TestClauses` pins the strings;
  `TestCallKeepsClauseElementsApart` that a client string stays one element. In the shadow, the call
  itself is compared, so a missing or extra clause on live traffic is a `membership` result (18.5).
- *Every reshaping rule.* `TestShapeHits` pins one case per rule and index; the golden fixtures pin a
  multi-search across every index under the PG cap, the SFW-site face, a moderator, the viewer's own
  collection level. Anything coerced in a way JavaScript does not mirror here falls back rather than
  guess (`TestShapeHitsRefusesUnreadShapes`).
- *What Go does not port, it hands back.* API keys, banned sessions, the rate-limit edge cases, a
  blocked region, and every profanity answer the port has not proven: each is a fallback the public
  route proxies to Node with the body intact.

**The profanity check** (`internal/profanity`; Node: `profaneSearchCheck` in
`src/server/services/profanity-list.service.ts`, over `src/libs/profanity-simple` and obscenity 0.4.5).
The invariant: Go never serves a query Node refuses. A hand-back is always safe; a false refusal only
costs serving share. What is ported:

- *The lists, from Node's sources, read as Node reads them.* The flag `profanity-managed-list`
  (boolean, no context; a `flipt.Switch`) picks the lists. Off: the shipped block list plus obscenity's
  English dataset, allowing the `ProfanityBenignWord` row's words (its `data` when the row has an
  `id`, else the shipped allow list; an emptied row is honoured). On: the `ProfanityWord` row's usable
  entries (`managedProfanityEntries`, the floor of `MIN_MANAGED_PROFANITY_ENTRIES` distinct ones) or,
  below the floor or with no row, the shipped block list; allowing the benign row likewise. Each row is
  read from the cache-cluster key Node reads, `system:blocklist:<type>` with Node's cache prefix (the
  Node app, the moderator spoke and the auth hub write it for 5 minutes and delete it on every write),
  shared for 5 s as Node shares its read (`READ_SHARE_MS`). The shipped lists, the English dataset,
  `LIBRARY_OVERMATCH_TOKENS` and the word-rules constants are a copy (`internal/profanity/data.json`)
  that the Node test holds to the live values.
- *The matcher, exactly, on ASCII text.* obscenity's pattern grammar (literal, `[optional]`, `?`,
  boundary `|` at either end) compiled as `compilePatternToRegExp` does; the blacklist chain
  (confusables, which on ASCII map only `|` to `l`; the custom leetspeak; ASCII lower-case; collapse
  with the custom thresholds) and the whitelist chain (lower-case; collapse spaces) with obscenity's
  index mapping; whitelisted terms as non-overlapping `indexOf` intervals that must contain a match;
  `createWhitelistMappings`, the allow set with `LIBRARY_OVERMATCH_TOKENS` minus the block words, and
  `extractFullWord`. Go's regexp agrees with that JavaScript regexp on ASCII: `\b` is the ASCII word
  boundary in both, `(?s).` one character, and leftmost-first matching picks what a backtracking engine
  picks. The any-term prefilter changes no answer by construction and is not ported.
- *Past ASCII, with `FEED_GO_SEARCH_PROFANITY_UNICODE` (`Filter.ProfaneUnicode`, `internal/profanity/unicode.go`).*
  The same algorithm over the text's code points and UTF-16 code units: each chain's per-character
  map on every non-ASCII code point (the confusables, `internal/profanity/unicode.json`), collapse by
  output code point, the transformed text as one byte per UTF-16 unit (a non-ASCII unit as 0x80, which
  Go's regexp reads as one non-word character no ASCII literal matches: what a JavaScript regexp
  without `u` sees, so a wildcard takes half a surrogate pair as obscenity's does), match and interval
  ends widened over a pair, `extractFullWord` over ASCII word units only (every other unit is `\W`),
  the allow set compared after `toLowerCase` (only the Kelvin sign reaches ASCII) and JavaScript's
  `trim`, which also decides a whitespace-only query. Held to the real matcher by
  `testdata/golden/profanity-unicode/cases.json` (about 15,000 non-ASCII spellings under three list
  configurations, and 34 whole requests), whose tables and verdicts the Node test recomputes.

The conservative rules, each `unproven` (handed back on the public route, counted in the shadow):

| Rule | Why |
|---|---|
| a query with any byte outside ASCII, with `FEED_GO_SEARCH_PROFANITY_UNICODE` off (`text`) | obscenity iterates code points, maps Unicode confusables and indexes UTF-16; JavaScript's `trim`, `toLowerCase` and `\s` are Unicode-aware. The switch ports that (below); off, none of it runs |
| switch on: a query with invalid UTF-8 or U+FFFD (`text-invalid`) | the request reader keeps invalid bytes Node's decoder replaces, and encoding/json replaces a lone-surrogate escape JavaScript keeps: a U+FFFD may be any of them |
| switch on: non-ASCII text while the allow row holds an entry outside ASCII (`list-unicode`) | JavaScript lower-cases and searches for such an entry in ways not reproduced past ASCII; ASCII text is still answered, with the entries `toLowerCase` takes to ASCII (the Kelvin sign) on the allow set as Node has them |
| a query past 4096 bytes (`text-length`) | one regexp scan per term; Node scans it, this hands it back |
| the flag's state not known (`flag`): never read, or unread for 15 s (three missed refreshes, not `flipt.DefaultMaxStale`); no `FLIPT_URL` (`unconfigured`) | the flag picks the lists: a value held through failed reads could be one Node has already left |
| a row's key absent or empty (`list-miss`), the cache read failing (`list-read`) | Node then reads the database row, which this service does not read |
| a cached value that is not a plain `BlocklistDTO` of strings (`list-shape`) | not read the way `JSON.parse` and the list service read it |
| a block list that does not build, or a managed entry outside ASCII (`list-build`) | Node's pattern parser and floor count are not proven on it |
| switch off: an ALLOW entry outside ASCII is dropped, not handed back | an allow entry only excuses a match, so dropping one only refuses more (JavaScript lower-cases the Kelvin sign to `k`, so such an entry can excuse an ASCII word in Node; with the switch on it does here too) |

Not reproduced, by design: Node's own failure paths (its last good list while its read fails, the
shipped list when its check throws), which follow Node's reads, not this service's. After a moderator's
edit the lists can differ from a Node pod's for up to the 5 s share on either side; after a flag flip,
for this service's 5 s flag refresh plus its 5 s share plus Node's own Flipt poll. Node pods differ
from each other the same way.

Parity: `testdata/profanity/parity.json`, shared by `internal/profanity/parity_test.go` and
`src/server/__tests__/feed-go-site-search-profanity.test.ts`. Its literal cases (clean, profane,
leetspeak, repeats, separators, case, the `|` confusable, boundaries, whitelisted terms, the benign row
missing / emptied / replacing, the `fu` overmatch token, whitespace-only and multi-query requests, the
managed list at and below the floor, non-ASCII text, and the Go-only unread-list cases) carry Node's
verdict, which the Node test gets from the real `profaneSearchCheck`, and Go's, which may be a
hand-back but never clean where Node's is profane. A generated corpus (each list word, dataset word and
whitelisted term in ten spellings, about 9,400 inputs, built alike in both runtimes and pinned by its
sha256) records the real filter's verdict under three list configurations, and Go must match each
exactly.
- *A schema key the app adds.* Generated allow-list plus ledger test (§5.1): a Go build never answers
  as though a key it does not know were absent.

### 18.4 The shadow: the call and the answer, from Node's own backend answer

The Node sampler (flag `feed-go-shadow-site-search`, default OFF; `src/server/trpc/feed-go-shadow.ts`
`beginSiteSearch`) decides after the rate limit and the profanity refusal, and only for a request with
no API credential. For a sampled request the site-search service is handed an `onUpstream` hook: it
reads the backend's 200 body as bytes (parsed exactly as `res.json()` parses it, so the answer is
unchanged) and keeps them with the call it made. After the response it POSTs

```json
{ "input": "<the parsed body, JSON>", "path": "/api/search/...",
  "headers": { "host": "…", "cookie": "<session cookies only>", "cf-ipcountry": "…", … },
  "upstream": <the backend's 200 body>,
  "node": { "upstream": { "path": "/indexes/…/search", "body": <the call Node made> },
            "body": <the answer Node wrote> },
  "responseHeaders": { … }, "responseHeaderSet": "rest" }
```

spliced from the bytes Node already holds (the two large members are not parsed or written again).

feed-go rebuilds the request, derives its own viewer from the forwarded session cookie, builds its own
call, and reshapes the RECORDED backend answer instead of calling the backend: the comparison is
deterministic (no index churn between the two calls) and costs the backend nothing. It compares the
document `{upstream: {path, body}, body}` with Node's (`shadow.CompareJSON`) and classifies with
`ClassifySearch`: `match`; `membership` when any difference is under `upstream` (Go would have sent a
different query, so the hits could differ: the result that would show a missing clause); `fields`
when the call is the same and the answer differs (the reshaping). There is no `order` or trivial
result. Headers compare as the REST routes' do (§16.8) without `etag` (Node's reshaped answer carries
`res.json`'s ETag, its passthrough answer none, and the route is `no-store`) and `x-expires`.

What the shadow does not exercise: this service's own backend call (host, key, timeouts) and the rate
limit, both public-route only. Once Go serves the route the Node sampler sees only its hand-backs; the
serve-side parity replay (§7.2, §18.6) then keeps a comparison of what Go served, of the answers only
(it cannot see the call). **No Go-first probe**: the probe measures serve-time misses on per-entity caches Node fills while
it answers (§7.1); this route reads none (the session cache is the one read, and its miss rate is
already what the other endpoints' probes measure).

### 18.5 Measurement

```promql
# Go CPU per computed answer (the shadow's compute phase: reshaping a recorded answer).
sum(rate(feed_go_shadow_phase_cpu_seconds_total{feed_endpoint="site-search",phase="compute",outcome="served"}[1h]))
  / sum(rate(feed_go_shadow_phase_solo_total{feed_endpoint="site-search",phase="compute",outcome="served"}[1h]))

# Match rate, and the security result kept apart: membership = Go's call differs from Node's.
sum by (result) (rate(feed_go_shadow_compare_total{feed_endpoint="site-search"}[1h]))

# What blocks serving: fallback reasons. search-profanity is public-route only (mode="serve").
topk(10, sum by (reason) (rate(feed_go_fallback_total{feed_endpoint="site-search",mode="shadow"}[1h])))

# The servable share S of the sampled traffic: what the public route would do with each sample.
sum(rate(feed_go_shadow_servable_total{feed_endpoint="site-search",reason="servable"}[1h]))
  / sum(rate(feed_go_shadow_servable_total{feed_endpoint="site-search"}[1h]))
sum by (reason) (rate(feed_go_shadow_servable_total{feed_endpoint="site-search"}[1h]))

# The profanity check on shadow samples (every one Node's own check passed): verdict="profane" is a
# disagreement (Go would refuse what Node served), "unproven" by reason the share it hands back.
sum by (verdict, reason) (rate(feed_go_search_profanity_total{mode="shadow"}[1h]))
```

**The servable probe** (`feed_go_shadow_servable_total{reason}`, `observeSearchServable`, counted after the compute's budget has ended it). Each sample is
counted once: `servable`, else the first hand-back serving would reach, in serving's order — the region
block before the compute (`searchPreCompute`, which serving runs too), then the compute's own fallback
reason, with the checks only the public route makes (`search-etag`, `search-profanity`:
`searchServeOnly`) noted where serving would stop at them while the shadow computes on.
`region-blocked` is a drift signal here: Node answers a blocked region's 451 before it samples, so a
sample shows it only when the two runtimes' region rules disagree. A shadow-only failure
(`search-no-upstream`, the shadow budget's `deadline`) is counted under its own reason. The probe
cannot see the rate-limit ceiling (Node samples after its own limit passed the request, and each
request is counted once by whichever side answers), a signed-out caller without a usable
`cf-connecting-ip` (the sampler does not forward it), the body size (Next's 413 comes before the
handler), or a full pod's `bulkhead` (load, not the request); nor what Node never samples: API credentials, and every answer but a 200 (its own 451, 429
and 422, a backend 4xx or 5xx). S is therefore the share of the SAMPLED traffic; those classes are
read from Node's side.

Node's side: the route's CPU in the same profile window. The shadow compares SFW-site typed queries
too (that is where the PG cap applies, so where a missed clause would leak). The public route serves
the ones the profanity check proves clean; the shadow's `feed_go_search_profanity_total` says what
share that is before serving is turned on: `clean` over all shadow checks is the SFW-site share the
check lets through, and any `profane` there is a parity defect to fix before trusting the check.

### 18.6 Serving (`FEED_GO_SERVE_SEARCH`, default off)

With `FEED_GO_SEARCH_FALLBACK_URL` set, the public listener routes `/api/search/` (the subtree) to
`ServeSearchHTTP`; unset, the path is not mounted. That URL is the route's one upstream. Off, every
request is the `search-off` fallback: nothing read or computed, no serve slot, proxied as it came. On
(which also needs `NEXT_PUBLIC_SEARCH_HOST`, startup refuses otherwise), the body is buffered (up to
1 MiB, and replayed whole to a fallback), a blocked region is handed back, then a serve slot and the
request budget (§6.1), then the compute with the public-route checks of 18.3.

**The rate limit.** Node counts a request when it arrives (`INCR`, then compares); a request handed to
Node is counted there. So this route counts it the same way, `INCR` first (the 60 s expiry set on the
first or re-asserted when lost, as `checkFixedWindowWith`), so concurrent requests each read their own
count and cannot all pass the last slot; and a request it then hands back for any reason (the ceiling
included: Node answers the 429) has that charge refunded (`DECR`) before the proxy, so Node's own count
is the only one. Each request is counted once, by whichever side answers it. The keys are Node's
(`CACHE_KEY_NAMESPACE` prefix included); a store error fails open, as in Node, and then nothing is
charged or refunded.

**The answer**: the reshaped body with next.config's `X-Frame-Options`, the wrapper's `Vary` and CORS
headers, `Cache-Control: private, no-store`, Next's JSON `Content-Type`, and `X-Feed-Go-Served: go`.
No ETag (Node writes one only on its reshaped path; the answer is not stored).

**Serve-side parity** (`FEED_GO_SERVE_PARITY_SAMPLE_RATE`, §7.2; no setting of its own). A sampled
served search is replayed to the Node app at `FEED_GO_SEARCH_FALLBACK_URL` (`ServeParity.SearchUpstream`):
POST, the same path and body (the buffered copy the compute read), and the request's headers (the
session cookie, `host`, `cf-connecting-ip`, `cf-ipcountry`, `cf-region-code`, `content-type`: what the
viewer, the host's cap and the rate-limit bucket depend on), with `X-Feed-Go-Parity-Replay` so Node's
sampler does not post it back (`beginRest`). A served search never carries an API credential (it is
handed back, `bearer-token`), so `skipped_credential` does not occur in practice.

- **What is compared: the two answers, not the call.** Node's response has no `upstream`; the replay
  compares Go's served body with Node's body (`CompareSearch`: `shadow.CompareJSON`; two shadow
  documents are still compared whole, as before) and the REST headers of 18.4. The two answers come
  from **two backend calls at different instants**, so `CompareSearch` leaves out what only the
  backend's own instant decides: `processingTimeMs` (top level, and per multi-search result; both
  ports pass it through untouched) is not compared, and a `facetDistribution` difference is counted
  under the category `facetDistribution` itself, its path cut there (below it the keys are facet
  values: an unbounded label, and index values in the log).
- **Classification** (`ClassifySearch` on two bodies, `classifySearchBodies`): `match`;
  `membership` when the hits differ as a set (by `id`; a facet search's `facetHits` by `value`; per
  multi-search result) or the hits are the same and every difference is in a count over the matched
  set (`estimatedTotalHits`, `totalHits`, `totalPages`, `facetDistribution`, `facetStats`,
  `facetHits.*.count`: `searchSetCategories`); `order` when the same hits come in another order;
  `fields` when the same hits in the same order differ in a hit or another member.
- **The churn check** (`FEED_GO_SEARCH_PARITY_FACET_COUNTS`, default off; `ServeParity.SearchFacetCounts`,
  `SearchDeps.IndexStamps`, `searchChurnClassifier`). The second `membership` case, the same hits in
  the same order with every difference in a count over the matched set, is `facet_counts` only when
  the index itself shows churn between the two calls: every index the request read
  (`Request.IndexUIDs`) has another `updatedAt` (the backend's `GET /indexes/<uid>`, with the search
  calls' own client, host and key) in a read taken once Node has answered than in a read taken just
  before Go's backend call. Everything else stays `membership` and keeps gating: a read not taken, a
  failed one (each phase bounded at 100 ms), an index that did not move, and a request over two indexes
  of which one moved (a count over the other has no churn to explain it, and the difference is not
  pinned to a result's index); so do the counts churn cannot explain with the same page of hits
  (`searchChurnable`): a zero-hit query's (top level, or a multi-search result with no hits, such as a
  facet-only `limit: 0` query), a facet search's, and a facet value, count or stat present on one side
  only (any difference that is not a `value` one). A hit-set difference is still `membership` whatever
  else differs, and `order` and `fields` are unchanged.
  - **Reads.** The first read must come before the served call, before the replay's result is known,
    so a served search is drawn for the sample before its compute while the check is on
    (`withSearchParityDraw`; `sampleSearchParity` does not draw again), and only a drawn request is
    read: one read per index (at most the route's `sitesearch.Indexes`), on the served request's
    path, at the sample rate. The second read is taken only for a replay whose only difference is a
    churnable count, after the comparison (so the window it closes ends the comparison's time after
    Node's answer). `feed_go_search_parity_index_reads_total{feed_endpoint="site-search",phase=before|after,result=ok|error|forbidden}` (forbidden: a 401/403, the key may not read index metadata, so the switch reads nothing)
    counts each read, and `feed_go_search_parity_churn_total{feed_endpoint="site-search",verdict=moved|unmoved|unread}` each
    churnable counts-only replay (`moved` is the `facet_counts` count); both are seeded. A read the
    key may not make (the backend refuses `GET /indexes/<uid>` to a key without that action) is an
    `error` read: the switch then counts nothing as `facet_counts`.
- **Index churn lands in the results.** The members the backend echoes from the call
  (`query`, `limit`, `offset`, `page`, `hitsPerPage`, `indexUid`, `facetQuery`) are `fields`, never
  `membership`: no churn moves them, so a difference there is the two ports sending different calls. **Index churn is expected and
  lands in these results**: a document indexed or removed between the two calls is `membership`, a
  count over the same hits `membership` (`facet_counts` with the switch on, when the indexes moved), a re-rank `order`, a document updated between them (its stats) `fields` under that hit field's
  category. Read the replay's `membership` / `order` and its `hits.*.stats.*`-style categories as the
  churn floor; a `fields` diff on a field that does not change with time (`hits.*.nsfwLevel`, a field
  present on one side only) is a shaping difference to explain. The shadow (on what Node still
  answers) stays the churn-free check of the shaping and of the call.
- **The rate limit stays counted once.** Go counted the request when it served it; Node's handler
  counts the replay again in the same window (`checkSiteSearchRateLimit` `INCR`s
  `site-search:rate-limit:<bucket>` before it answers, a 429 included). So when Node answered the
  replay itself (a status of its own: not the proxy's empty 502 for a Node it could not reach),
  Go refunds one count (`DECR`, `refundReplayCharge`), as it refunds a hand-back. Nothing on the
  replay makes Node skip its rate limit: the replay header only opts out of the sampler. The edges,
  each one count in that viewer's current window: Node failed open or refused before its rate limit
  (the API request policy, the method check: answers Go would not have served) and the refund
  under-counts by one; a replay that timed out or broke after Node counted it is not refunded and
  over-counts by one. A request served at the window's last slot is Node's 429 on the replay
  (`upstream_status`, refunded): the count Node saw included Go's own. While a replay is in flight
  (until Node answers, at most the 10 s replay deadline) the window holds one extra count, so a real
  request of that viewer at the last slot in that interval can be refused one slot early. A session
  that changes between the serve and the replay (signed out in between) is counted by Node in the
  other bucket while Go refunds the served one.
- **Costs.** Each replay is Node CPU for the whole request (session, the search call, reshaping) and a
  second search-backend query, at the serve-parity rate of the route's served volume. The rate and
  the 4 replay slots per pod are shared with the other replayed routes (no per-route rate): site
  search answers a request per keystroke, so it is likely the busiest replayed route, and once it is
  served its replays take slots the other routes' replays then find busy (`dropped_queue`). Before
  serving search, read the other routes' `compared` per hour against the parity alert's 100-per-hour
  guard and the backend's headroom at the current rate; a per-route rate is the follow-up if they
  conflict. The replays also show in Node's own `/api/search` request metrics and error logs (only
  the tRPC path leaves a replay out of its metrics).

**Byte-level divergence**: values the rules do not touch are the backend's bytes; Node writes them with
`JSON.stringify`. A JSON reader sees the same values, but an integral float the backend writes `5.0` is
`5` in Node's text, and an escape the backend writes is a raw character in Node's. The fixtures are
written in `JSON.stringify`'s form, so there the bytes are equal.

### 18.7 Settings

| Setting | Effect |
|---|---|
| `FEED_GO_SERVE_SEARCH` | the public route computes (default off) |
| `FEED_GO_SEARCH_FALLBACK_URL` | the Node app answering `/api/search`; mounts the route |
| `NEXT_PUBLIC_SEARCH_HOST`, `SEARCH_TOKEN_API_KEY` (else `SEARCH_API_KEY`) | the backend and key, the Node app's own values; public route only |
| `CACHE_KEY_NAMESPACE` | the rate-limit and blocklist keys' prefix (already read, §3) |
| `FLIPT_URL`, `FLIPT_FETCHER_SECRET`, `FLIPT_ENVIRONMENT` | the profanity check's flag (already read, §3); without `FLIPT_URL` every SFW-site query with text is handed back |
| Node: `FEED_GO_SHADOW_URL`, `FEED_GO_SHADOW_SAMPLE_RATE`, flag `feed-go-shadow-site-search` | the sampler (default off); shares the rate, in-flight cap and per-second bucket size with the other routes |
| `FEED_GO_SEARCH_FAST_DECODE`, `FEED_GO_SEARCH_ACCEPT_BR`, `FEED_GO_SEARCH_HTTP1` | the backend call's transport (18.9; each default off) |
| `FEED_GO_SEARCH_LEAN_PASSTHROUGH` | follow the Node app's `site-search-passthrough` flag (18.9; default off) |
| `FEED_GO_SEARCH_SERVE_PROFANITY` | on the SFW site, answer a search the profanity check refuses with Node's 422 refusal instead of the `search-profanity` hand-back (18.3, the Host row; default off). Unproven verdicts are handed back either way. Held to the real handler by `testdata/golden/site-search-refusal/refused.json` |
| `FEED_GO_SEARCH_PROFANITY_UNICODE` | the SFW site's profanity check decides text past ASCII (18.3, the profanity check) instead of calling every such query unproven (`text`); what it cannot prove is unproven as `text-invalid` or `list-unicode`. Read by the shadow and the public route alike (default off). Held to the real matcher by `testdata/golden/profanity-unicode/cases.json` |
| `FEED_GO_SEARCH_ANSWER_METHOD` | answer a public `/api/search/*` request whose method is not POST with the Node route's wrapper answer (the preflight's 200, the 405; 18.3, the Route row) instead of the `method` hand-back (default off). A request Next could answer otherwise is handed back as `search-method-method`, `search-method-body`, `search-method-path` or `search-method-conditional` |
| `FEED_GO_SEARCH_ANSWER_REGION_BLOCKED` | answer a public `/api/search/*` request from a blocked region with the handler's 451 (the API policy's status, Content-Type and body, `res.end`: no ETag) after MixedAuthEndpoint's headers (next.config's, `Vary: Authorization`, the CORS headers, the public `Cache-Control: public, s-maxage=300, stale-while-revalidate=150`), outcome `region_blocked`, instead of the `region-blocked` hand-back (default off). Only where the wrapper passes the request to the handler unchanged: a routed POST with no caller credential, no verified-crawler header, no `etag` query, a JSON Content-Type and a non-empty body that parses; any other is still handed back, its safe detail naming why (`method`, `path`, `credential`, `crawler`, `etag`, `content-type`, `body`). With `FEED_GO_SEARCH_SERVE_CREDENTIAL` on too, a request whose one `Authorization` line carries a bearer (no `?token=`) and that passes every other check is answered too, once the key's session resolves here to a user who is not banned, to nobody, or to a key short of a cookie session's views (`getApiAuthSession` never refuses a bearer session), with the wrapper's credentialed headers (`Vary: Authorization, Cookie`, `Cache-Control: max-age=0, private, no-cache`) |
| `FEED_GO_SEARCH_SERVE_CREDENTIAL` | decide a public `/api/search/*` request's `Authorization` API key as MixedAuthEndpoint does (18.3, the Viewer row; `internal/server/sitesearch_credential.go`) instead of the `bearer-token` hand-back (default off). Inert without `FEED_GO_BEARER_AUTH` (every key stays `bearer-token`). A credentialed answer is not replayed by the serve-side parity sampler (`skipped_credential`) |
| `FEED_GO_SEARCH_SERVE_OAUTH_KEY` | with `FEED_GO_SEARCH_SERVE_CREDENTIAL`, decide a public `/api/search/*` request's API key that the principal cache never holds (an OAuth client's key, an `Access` token: `isCacheableApiKey` false) instead of the `bearer-key-uncacheable` hand-back (default off; `internal/server/sitesearch_credential.go` `searchResolve`). Its row is read from the primary by the key-miss fill, as `getSessionFromBearerToken` reads it on every request, and cached nowhere. The route passes no `scope`, so `applySessionScope` holds it to `TokenScope.Full` under the app's `REST_SCOPE_ENFORCE`: under `enforce` a key short of Full is answered signed out (never refused: `insufficient` defaults to anonymous), one holding Full as its user; under `off` / `report` as its user. In every mode the user's moderator flag is withheld, and either user reads with neither the owner's nor the moderator's view (`rest-viewer.ts`: `sitesearch.Session.KeyUser`) while the features, browsing level and rate window read the user. No OAuth scope-usage audit row is written on this route in Node (that is tRPC's `enforceTokenScope` only); the hourly `lastUsedAt` write is made as for any key (`FEED_GO_BEARER_LAST_USED_WRITE`, else `bearer-last-used`). With `FEED_GO_SEARCH_ANSWER_REGION_BLOCKED` a blocked region's request with such a key gets the 451. Startup refuses it without `REST_SCOPE_ENFORCE` set or `FEED_GO_BEARER_KEY_MISS_FILL`; eval mode forces it off |
| `FEED_GO_SEARCH_SERVE_SCOPED_KEY` | with `FEED_GO_SEARCH_SERVE_CREDENTIAL`, decide a public `/api/search/*` request's API key that the principal cache holds but that is not a full-scope personal key (a scoped key, a `System` key, a `User` key holding Full plus another bit) instead of the `bearer-scoped-key` hand-back (default off; `internal/server/sitesearch_credential.go` `searchResolve`). Decided as `FEED_GO_SEARCH_SERVE_OAUTH_KEY` decides a key never cached: under `REST_SCOPE_ENFORCE=enforce` a key short of `TokenScope.Full` is answered signed out (never refused), one holding Full as its user; under `off` / `report` as its user. In every mode the user's moderator flag is withheld, so the features and browsing level read a non-moderator too, and either user reads with neither the owner's nor the moderator's view (`sitesearch.Session.KeyUser`), and the rate window reads the user. `withholdsModerator`'s exception (the system user's own keys) never reaches this: the principal read refuses a user id below 1. The switch adds no primary read (a key missing from the principal cache is the existing miss fill's, as for any key); the hourly `lastUsedAt` write is made as for any key. Disjoint from `FEED_GO_SEARCH_SERVE_OAUTH_KEY`'s keys: flip both together. Startup refuses it without `REST_SCOPE_ENFORCE` set |
| `FEED_GO_SEARCH_ANSWER_METHOD_ESCAPED_PATH` | with `FEED_GO_SEARCH_ANSWER_METHOD` on, also answer a non-POST `/api/search/*` request whose path Go keeps escaped (`url.URL.RawPath`: a media file name with spaces and parentheses, `GET /api/search/My%20Video%20(1).mp4`, the production shape of `search-method-path`) with the wrapper's 405 / preflight, where Next still routes it to the handler: every raw segment non-empty and decoding cleanly with decodeURIComponent (valid escapes, valid UTF-8), no decoded `.` or `..`, no `%2F`, not the sibling `token` route (default off: the `search-method-path` hand-back) |
| `FEED_GO_SEARCH_ANSWER_INVALID` | answer a public `/api/search/*` POST that the handler's `route()` refuses, at Node's status and `SiteSearchError` code with this service's message, after the rate limit counted it and civitai.com's profanity check passed it (the 422 wins, over `siteSearchQueries` of the body as JSON.parse reads it; a body whose texts are not read as JSON.parse reads them is handed back): a body the zod schema certainly refuses (`sitesearch.Refused`: a kind, a bound, an option or a required key; 400 `invalid_search_request`), a path the catch-all receives as it came but does not route (`searchRouted`; 404 `not_found`, Node's own message; with a JSON body Next's parser accepts, or a body it reads as a UTF-8 string, `searchTextBody`, which route() never reads), an index the route does not search (403 `index_not_accessible`). An empty JSON body is read as `{}`, as Next's parser reads it (so the index route searches with no parameters). The charge is kept, as Node counts the request (default off: the `search-input-invalid`, `search-path` and `search-index` hand-backs) |
| `FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION` | pass the search backend's 4xx (but 401 and 403) through at its status, as `postToSearch` does, when its body is a flat JSON object with name keys (each value compacted, as the 200's reshaping keeps a value's spelling); any other body, and every other non-200, stays `search-upstream-status` (default off) |
| `FEED_GO_SEARCH_ANSWER_RATE_LIMITED` | answer a public `/api/search/*` request past its window with Node's 429 (`too_many_requests`) and `Retry-After` as `checkFixedWindowWith` computes it (the key's TTL in whole seconds when positive, else 60); the request stays counted. A TTL that cannot be read, where Node fails open, stays `search-rate-limited` (default off: the `search-rate-limited` hand-back, refunded) |
| `FEED_GO_SEARCH_ANSWER_BODY_PARSER` | answer a public `/api/search/*` POST whose body Next's API body parser refuses before the route runs (`parseBody`, `sendError`): past the 1 MB limit its 413 `Body exceeded 1mb limit`, a non-empty JSON body JSON.parse refuses its 400 `Invalid JSON` (text, no Content-Type, next.config's headers only, no ETag; Next's reason phrase is not written). Only on a path Next routes to the handler as it came (`searchRouted`) and a charset raw-body decodes as UTF-8; a body with a byte-order mark, invalid UTF-8 or more than 1000 brackets stays handed back (default off: the `search-body-size` and `search-input` hand-backs) |
| `FEED_GO_SEARCH_STRIP_UNKNOWN_KEYS` | drop a site-search body key outside the route's schema unread, as zod strips it, at every level (`sitesearch.ParseBodyWith`); a schema key this reader does not read, and a `queries` list on the index or facet route (siteSearchQueries reads it for civitai.com's profanity check), stay `input-unknown-key` (default off) |
| `FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY` | with `FEED_GO_SEARCH_SERVE_CREDENTIAL`, search a public `/api/search/*` request whose API key has no ApiKey row (the key-miss fill's primary read found none: `bearer-key-unknown`) signed out, with the wrapper's credentialed `Vary: Authorization, Cookie` and the handler's `Cache-Control: private, no-store`, as Node answers it; with `FEED_GO_SEARCH_ANSWER_REGION_BLOCKED` a blocked region's such request gets the 451 with `Cache-Control: max-age=0, private, no-cache` (default off: the `bearer-key-unknown` / `region-blocked` hand-back). Startup refuses it without `FEED_GO_BEARER_AUTH` or `FEED_GO_SEARCH_SERVE_CREDENTIAL`; inert without `FEED_GO_BEARER_KEY_MISS_FILL`. §16.15 |
| `FEED_GO_SEARCH_ANSWER_BANNED` | answer a banned session's `/api/search/*` request with MixedAuthEndpoint's 403 (`getApiAuthSession`, whenBanned 'refuse': `{"error": BANNED_ACCOUNT_MESSAGE}`), with the wrapper's credentialed headers and PRIVATE_CACHE_CONTROL and Next's ETag, before the handler (nothing charged); a conditional request Next's fresh may read otherwise stays handed back (default off: the `search-banned` hand-back) |
| `FEED_GO_SEARCH_PARITY_FACET_COUNTS` | **Removed** with site search's serve-side parity replay (§20.3): read by nothing. |

### 18.8 Parity evidence

`testdata/golden/site-search` (README "site-search"): each fixture is a request, a viewer, a host and the
backend's answer, with Node's call and bytes or the fallback Go must take (and the status Node answers
it with). `src/server/__tests__/feed-go-site-search.golden.test.ts` ran the real Node handler over them
until Node's implementation was deleted (§20.3); they are now a frozen record of Node's answers.
`internal/server/sitesearch_golden_test.go` runs this service's compute over the same files.

### 18.9 Latency: the phases, and the switches on the per-byte work

A sampled request (§10.3) records the route's work as child spans of its server span, each also the
pprof label `phase` while it runs (`tracing.StartPhase`):

| Span | What it times | Attributes |
|---|---|---|
| `search profanity` | the SFW site's profanity check (its cache reads included) | |
| `search upstream` | the backend call, from the request to the body's last byte | `http.response.status_code`, `feed_go.upstream.protocol`, `feed_go.upstream.encoding`, `feed_go.upstream.decoded_here`, `feed_go.upstream.conn_reused`, `feed_go.upstream.ttfb_ms` (to the first response byte), `feed_go.upstream.tls_handshake_ms` (a new connection), `feed_go.response.bytes` |
| `search read body` (child of `search upstream`) | the body's transfer and decode, from the headers on | `feed_go.response.bytes`, `feed_go.upstream.wire_bytes` (when decoded here) |
| `search validate` | the body's check: UTF-8 and JSON, or Node's passthrough check | `feed_go.response.bytes`, `feed_go.search.passthrough` |
| `search shape` | the reshaping (`shapeSearch`, `shapeMulti`) | `feed_go.response.bytes` (the answer's) |
| `search write` | the answer's write to the client | `feed_go.response.bytes` |

The switches below are each off by default; off, the route behaves as before them. None changes an
answer's bytes.

- `FEED_GO_SEARCH_FAST_DECODE`: the client asks `gzip` itself and decodes it with
  `github.com/klauspost/compress/gzip` (already in the module graph through the Prometheus client)
  instead of net/http's `compress/gzip`. Either decodes to the bytes the backend sent.
- `FEED_GO_SEARCH_ACCEPT_BR`: the client asks `br, gzip` (the Node app's fetch asks
  `br, gzip, deflate`) and decodes either itself. A response in any other encoding, or in several,
  fails the call (`search-upstream-unavailable`).
- `FEED_GO_SEARCH_HTTP1`: HTTP/1.1 only, a connection per call in flight, as the Node app's fetch
  calls the backend; off, the calls share one HTTP/2 connection where the backend offers it.
- `FEED_GO_SEARCH_LEAN_PASSTHROUGH`: the route reads the Node app's `site-search-passthrough` flag
  (Flipt, in the background, as the other switches); while it reads on, a request Node passes through
  (`Request.Passthrough`: a multi-search none of whose indexes needs shaping for the viewer, an index
  search whose index does not, every facet search) is answered with the backend's bytes as they came,
  after Node's own check only (`jsonObjectBytes`, readJsonObjectBytes: `{` … `}` past the JSON
  whitespace). Node sends exactly those bytes whatever they hold, so the full check and the scans could
  only hand the body back to Node for Node to send the same bytes. With the flag off, unread or stale
  past `flipt.DefaultMaxStale`, every answer is checked and scanned in full, as before: a body that is
  not valid JSON in valid UTF-8 is then handed back, and Node, parsing it, answers its own way (an
  error for invalid JSON, U+FFFD for an invalid byte). The two processes read the flag on their own
  5 s refresh, so for a few seconds after a flip one may pass through while the other does not; their
  answers can then differ only for such a body.

## 19. Production-derived evals

The golden fixtures (`testdata/golden`) pin the shapes someone thought to write down; shadow diffs
compare whatever production happens to send, but only while the Node implementation is alive to
answer it. Production-derived evals close both gaps: a corpus of real request shapes, every way an
endpoint is actually called, replayed against both implementations. The Node implementation must
answer every case as recorded (a case it fails is a defect of the corpus or of the replay, not of
Node); the Go implementation is expected to differ exactly where it hands a request back. Once a
Node endpoint is deleted, the frozen corpus with Node's recorded answers is what tells a later change
to the Go endpoint whether it broke a caller.

This section is what a case is, how cases are grouped, and what is never stored (§19.1–19.4), the
capture that writes them (§19.6), the eval mode Go is replayed in (§19.7), the harness that
replays and reports them (§19.8), the reconcile that holds the eval against production (§19.9) and
the Tempo import that seeds the corpus (§19.10). Code: `internal/evalcorpus` (pure, no I/O), `cmd/feed-eval`
(`signatures`, offline; `run`, `publish`, `reconcile` and `import-tempo`, the harness), the capture `internal/evalcapture` with
its taps in `internal/server` (behind `FEED_GO_EVAL_CAPTURE`, default off), and the harness
`internal/evalharness` (nothing runs unless invoked). The corpus itself lives in private storage,
never in this repository: this repository holds the code and synthetic tests only.

First wave, the endpoints closest to having their Node implementation deleted: `as-posts`,
`infinite`, `model-getall` and `v1-models-id` (`evalcorpus.Endpoints`).

### 19.1 Shape signature

A case's **shape** is a canonical JSON object (keys sorted at every level, no HTML escaping, no
trailing newline) of:

| key | what |
|---|---|
| `v` | `ShapeVersion`; bumped with any rule change, so changed rules start a new signature space |
| `endpoint` | the endpoint label |
| `input` | one entry per key the request sends, its **value class** (§19.2), plus the endpoint's derived `$`-keys |
| `viewer` | the viewer descriptor: `class` (anon / crawler / banned / user / moderator), `browsingLevel`, `showNsfw`, `hiddenPrefs` (any hidden preference non-empty), `self` (the input named the viewer's own user or collection) |
| `host` | the domain color of the `Host` (green / blue / red), `other`, or `unmapped` (no host colors configured) |
| `region` | `none` (no country header), `open`, `restricted` (REGION_RESTRICTION_CONFIG), `blocked` (REGION_BLOCK_CONFIG); the country read as the server reads it (`x-isuk`, then `cf-ipcountry`, `cf-region-code` for a US state) |
| `credential` | REST: `none`, or `header` / `query` / `session` joined with `+` (`Authorization` or the sampler's credential header; a non-empty `token` query value; a session cookie name). tRPC: only when the class holds `header` or `query` (an API credential), so a signed-out or session-cookie request's tRPC shape has no `credential` key |
| `response`, `outcome` | optional, supplied by the caller, and always classes of the **Node** (reference) answer, never of Go's: a signature must not move when a Go handback is closed |

The **signature** is xxhash64 of the shape's bytes as 16 lowercase hex digits (`github.com/cespare/xxhash/v2`,
already in the module graph through the Prometheus client). It is not a security boundary: it only
groups cases, and the shape is stored next to it, so a collision is detectable.

### 19.2 Value classes

The known keys of each tRPC endpoint are its zod schema's (`internal/inputschema/schemas.json`,
drift-tested against the app), plus the client transport keys (`authed`, `direction`); any other key
is recorded as `unknown:<key>` (`?` when the name does not look like a key), so a key the app adds
becomes a new dimension without a code change here. The first rule that names a key wins:

- **Endpoint rules.** `cursor`: image endpoints — `absent` (a falsy value), `numeric` / `numeric-str`,
  `feed` (the feed service's keyset, `feedsvc.ParseCursor`), `offset` (`<offset>|<entry>`),
  `random-seed` (`seed:sortKey:id`; `random-bad` when a part is not digits), `other`, `invalid`;
  model.getAll — `absent`, `numeric`, or `entry:` and the kind of each `|` token (`t` timestamp,
  `n` integer, `e` empty, `x` other; `entry:many` past four). image endpoints: `prioritizedUserIds`
  of exactly `[-1]` is `[-1]`. model.getAll: `types` and `baseModels` are counts; `$paging`
  (`none` / `page` / `cursor` / `both`); `$pin`, whether the official-checkpoint pin applies
  (`none`, `first-page`, `later-page`: sort Hot with a base-model filter); `$checkpointFilter`
  when `checkpointType` is set (`only` / `mixed` / `inert`: whether `types` lets the filter apply). `v1-models-id`: `$id`
  (`id`: what `v1models.ParseID` accepts; `invalid`; `absent`) and one `q:<key>` per query key.
- **Shared rules.** `limit` literal in a small set of common values, else bucketed
  (`11-49`, `50-99`, `100-199`, `200+`); browsing-level bitmasks literal; `page` `1` / `2+`; enum
  keys (`sort`, `period`, `periodMode`, `checkpointType`, `status`, …) literal, a value that does
  not look like an enum `other`; enum lists (`types`, `include`, `reactions`, …) their sorted
  members; keys ending in `Id` presence (`id`, or `id:zero` / `id:neg` / `id:nonint` / `id:str`);
  a top-level superjson meta annotation `meta:<type>` (nested paths are ignored, as the server
  ignores them).
- **By type.** Booleans literal; `null`; a list `0` / `1` / `2+` and the kind of its members
  (`int`, `num`, `str`, `str-empty`, `obj`, `mixed`); a string `empty` / `blank` / `str:true` /
  `str:false` / `str:digits` / `nonempty`; a number `0` or `num`; an object `obj`.

So two requests differing only in an id, a cursor position or a search text share a signature; two
differing in sort, a list's cardinality, a flag, the viewer class, the domain or the region do not.

### 19.3 What is never stored

By construction, not by review (each pinned by `internal/evalcorpus`'s tests, the credential strip
also by `FuzzStrip`):

- **Headers are an allow-list**: `host`, `cf-ipcountry`, `cf-region-code`, `x-isuk`,
  `x-civitai-verified-bot`, `origin`. Cookies, `Authorization`, the sampler's credential header, the
  client address headers, the user agent and the referer are never copied; what a credential was is
  kept as its class only. The viewer descriptor is derived from the session before the cookie is
  dropped.
- **Query strings** lose every pair whose name holds a credential word (`token` in any spelling or
  escape among them), and every pair whose text holds one; **tRPC inputs** lose every
  credential-named key (and its meta annotation).
- **No viewer id**: the descriptor has no user id or name. An input naming the viewer's own user id
  or username (`userId`, `username`, `user`, a `*UserIds` member) is stored with `$self`, one of the
  viewer's collections (`collectionId`) with `$self-collection`; on REST, every `username` /
  `userId` pair naming the viewer. The replay substitutes the eval account's own **before** decoding
  the input (a placeholder under a `bigint` annotation is not a bigint). A stored tRPC input is always
  re-encoded, never the raw text, so a repeated key cannot keep an earlier copy naming the viewer. Other users' ids (a creator's page) are public content and kept, so the case
  replays.
- An input that does not decode is not stored at all (it cannot be searched for the viewer); a
  `[id]` path segment that is neither an id nor a plain token is stored as `$invalid`.
- Never the client address or user agent, in any form.

### 19.4 Masks

`evalcorpus.Masks` lists, per endpoint, answer paths known to differ between two correct answers to
one request (a JSONPath subset: `$`, `.<name>`, `[*]`). Empty to start: a path is added only on
evidence that two Node answers to the same request differ there, never because Go differs there.

### 19.5 Sizing (`feed-eval signatures`)

`go run ./cmd/feed-eval signatures --in <rows.jsonl> [--top N] [--per-signature K]
[--response-bytes B] [--hosts 'green=…;blue=…;red=…']` reads request rows in the format feed-bench's
capture writes (`scripts/feed-bench/README.md`; optional `endpoint`, `path`, `query` fields for the
other endpoints) and prints per endpoint the rows, the distinct signatures, the share of traffic the
top N hold, and the bytes a corpus keeping K cases per signature would take. It makes no network
call; a capture row says only whether the client was signed in, so the viewer is `user` or `anon`.

### 19.6 Capture (`FEED_GO_EVAL_CAPTURE`, default off)

Off, no tap does anything (no writer is started, no context value is added). On, four taps hand
each request they see to one entry point, `evalcapture.Recorder.Record`, which strips it
(`evalcorpus.Capture`, §19.3), signs it, applies the admission limits below, and queues a `samples`
row and, when admitted, a `cases` row to two `internal/chwrite` writers (one per table; the database
is the path of `FEED_GO_EVAL_CLICKHOUSE_URL`, the login `FEED_GO_EVAL_CLICKHOUSE_USER` /
`_PASSWORD`, INSERT-only; on without all three, the service refuses to start). Only the first-wave
endpoints are captured (`evalcapture.Supported`); every other endpoint is skipped before any work.

| tap | source | where | Node's answer | weight |
|---|---|---|---|---|
| T1 | `shadow` | `compare`: the hand-back branch (result `unsupported` / `deadline`, its reason), the compute-error branch (`go_error`), and after the comparison (its result, header result, diff categories) | the sample's `node` and `responseHeaders` | 1 / the sample's `sampleRate` (the Node sampler's effective rate, below); when absent (an older sampler) or outside (0, 1], 1 / `FEED_GO_EVAL_CAPTURE_SHADOW_RATE` (its configured rate; 0 when unset: unknown) |
| T2 | `serve-parity` | `replay`, after a compared replay of a tRPC route (the model routes' replays are compared, not captured) | the replay's `result.data` and picked headers | 1 / `FEED_GO_SERVE_PARITY_SAMPLE_RATE` |
| T3 | `serve` | the public routes (`serve`, `serveV1Models`), after the answer is written or the request handed back, at `FEED_GO_EVAL_CAPTURE_SERVE_RATE` (default 0: off) | none; the result is `served`, `handback` (with the fallback reason) or `error` | 1 / that rate |
| T4 | `corpus-only` | the `v1-models-id` and `infinite` shadow handlers, for a sample marked `corpusOnly` (below); never computed or compared | none; the result is `corpus-only` | 1 / the sample's `sampleRate`; 0 when absent or outside (0, 1] (the shadow's configured rate is not its rate) |

- **Viewer.** The one the computation resolved, read through `auth.WithResolveObserver` (no extra
  store read). A request handed back before anything resolved a viewer is resolved by the tap (T1 on
  the sample's goroutine; T3 on one of `DefaultEvalCaptureWorkers` = 2 capture workers, after the
  answer, a full pool or shutdown dropping it), with credentials redacted, so an API key is never
  looked up here: such a request is unresolved (T4 is how credentialed requests reach the corpus). The hidden
  preferences and the viewer's collections cost a read and are not known here: `hiddenPrefs` is
  always false and a `collectionId` input is stored as sent.
- **Node's answer** (`node_body`, `node_headers`) is stored only for a request with no session user
  (anon, or a verified crawler) and no credential of any kind; for every other request a case stores
  the request and the production verdict, a sample the diff categories (paths' categories, no values).
- **No search text in a case.** Search text may be kept 30 days and a case lives 90 days or more
  (forever when pinned), so a non-empty `query` (model.getAll's free-text search) is stored as
  `$search` (`evalcapture.SearchPlaceholder`); the shape keeps its class, so the signature does not
  change, and the replay supplies a search text of its own. No table stores the text.
- **`sampleRate`.** The Node sampler sends it with every sample (tRPC, REST, corpus-only): the
  configured probability the request was selected with (`FEED_GO_SHADOW_SAMPLE_RATE`; for T4 times
  `FEED_GO_SHADOW_CORPUS_ONLY_RATE`) times the share of that endpoint's in-flight / per-second bound
  checks that passed over the current and previous 60 s window (`SAMPLE_RATE_WINDOW_MS`), or the
  configured probability alone while they hold fewer than 20 checks. Per process, so a pod's share
  stands for every pod's. **Caveat:** the share is of checks, not of selections: a REST sample skipped
  before its check (a non-200, nothing captured) is not counted, so the weight assumes those skips do
  not depend on load; and the window lags a burst by up to 2 minutes. The env fallback is the
  configured rate, an upper bound on the effective one, so a weight derived from it is a lower bound.
- **Admission** (per pod, per UTC day, reset at midnight): K = 3 cases per (endpoint, signature,
  outcome class: match / mismatch / served / handback / corpus-only / error); a mismatch also needs one of its diff
  categories (`none` when it has none) under 20 cases per (endpoint, category); at most 20 000 cases
  per endpoint; an identical case (same id) once. Every capture writes its sample row (case_id 0 when
  not admitted), so the samples weigh the traffic and the cases stay a few per shape.
- **Outcomes.** `feed_go_eval_capture_total{feed_endpoint,source,outcome}`: `written` (admitted:
  both rows queued), `deduped` (sample row queued, not admitted), `unresolved` (nothing captured: the
  viewer could not be resolved), `invalid` (nothing captured: the request built no case, e.g. an
  unknown credential class), `dropped` (lost to load or shutdown only: a row refused by a full or
  closed writer queue, a T3 capture with every worker busy or the server shutting down), and for
  corpus-only only `refused` (below). So a `dropped` is always capacity, never a request the corpus
  could not hold. An `unresolved` capture is counted again in
  `feed_go_eval_capture_unresolved_total{feed_endpoint,source,reason}`, by the viewer resolve's
  fallback reason, a closed set (`evalcapture.UnresolvedReasons`): `bearer-token` (every `bearer-*`
  reason: an API credential, never looked up by a tap), `session-cache-miss`, `session-cache-cleared`,
  `session-id-mismatch`, `other` (anything else). Seeded at 0 for the endpoints each source captures
  (shadow and serve: the four first-wave endpoints; serve-parity: the three tRPC ones; corpus-only:
  `v1-models-id` and `infinite`, `refused` included; every unresolved reason for every source but corpus-only, which
  resolves no viewer and is seeded `bearer-token` only, below). It counts rows queued; a row the
  writers drop afterwards (a batch ClickHouse refused after its retries, shutdown) is counted in
  `feed_go_eval_capture_rows_dropped_total{table,reason}` (chwrite's reasons, seeded) and the failure
  logged (`eval capture insert failed`). A case is queued before its sample, and the sample names it
  only once it is queued: a sample never carries the id of a case that was not.
- **Never blocks.** T1 and T2 run on their sample's or replay's goroutine; T3 copies what it needs
  and returns; T4 runs in the shadow handler before its answer (it resolves nothing and `Record` only
  queues), holding the sample's queue slot and shutdown registration as a sample does; `Record` only
  queues (`chwrite.Writer.Add` never waits; a full queue drops the row).
  At shutdown the writers flush after the taps have stopped.
- **Timestamps** are RFC 3339 UTC with milliseconds; the writers send `date_time_input_format=
  best_effort`, so they are read with their zone whatever the server's.

**T4: corpus-only samples (`FEED_GO_SHADOW_CORPUS_ONLY_RATE`, Node, default 0: off).** T1 never
holds a credentialed REST request (the sampler counts it `skipped_credential`: Node's answer can echo
the key). With the switch above 0, that fraction of the sampled `/api/v1/models/[id]` requests carrying
exactly one API credential (an Authorization header, or a non-empty `token`; both at once stay
`skipped_credential`) is posted to the `[id]` compare path instead, at once and whatever Node answers,
under the same in-flight cap and per-second bucket, counted `corpus_only` on a 2xx. `v1-models-id` is
the only first-wave REST endpoint, so the only one sent. A header credential that
`FEED_GO_SHADOW_V1_MODELS_CREDENTIALS` already mirrors as a described sample stays one.

The tRPC `image.getInfinite` (the same switch, no other): T1 does hold its credentialed requests (a
tRPC sample forwards the credential as `authorization: present`), but feed-go hands every one back
(`bearer-*`), so its viewer is never resolved and T1 captures none of them (`unresolved`). With the
switch above 0, that fraction of the sampled `image.getInfinite` requests carrying exactly one API
credential is posted to the `infinite` compare path as a corpus-only sample IN PLACE OF its shadow
sample (one POST per sampled request, as before; the comparison it replaces was a hand-back),
before the handler runs and whatever Node answers, under the same bounds, counted `corpus_only` on a
2xx. Sent: `{corpusOnly: true, credential, sampleRate, input, headers}`, `input` the raw tRPC
`input` (no path); never the key in any form, Authorization, `x-feed-go-credential`, any cookie,
`node`, `responseHeaders`. A request whose `input` or headers would still hold the key (as written,
URI-encoded, JSON-escaped, or in the input once parsed as JSON) is not sent corpus-only and stays an ordinary shadow sample. Both
credential kinds at once, or an empty `?token=`, stay ordinary shadow samples too. Feed-go checks and
records it as below; a tRPC shape carries the class for an API credential (`header` / `query`,
the shape table above), so it signs exactly as the same request with a real credential of that
class and apart from the same request signed out.

- **Sent:** `{corpusOnly: true, credential: "header" | "query", sampleRate, input, path, headers}`;
  `input` is the raw query string less every pair named like a credential (`token` in any case or
  escape) or holding the key's text, `headers` only `host`, `cf-ipcountry`, `cf-region-code`,
  `x-isuk`, `x-civitai-verified-bot`. **Never sent:** the key in any form (a body that would still
  hold it is not sent), Authorization, `x-feed-go-credential`, any cookie (the session cookie
  included), `node`, `responseHeaders`.
- **Refused here** (400, `feed_go_eval_capture_total{source="corpus-only",outcome="refused"}`, never
  recorded): a sample still carrying a credential (`evalcorpus.HasCredential`: an `authorization` or
  `x-feed-go-credential` header, even empty, a session cookie, a `token` or credential-named query
  pair, by the same rules the strip uses), a `credential` that is not exactly `header` or `query`, or
  any of Node's answer (`node`, `responseHeaders`, `upstream`). With the capture off, or on another
  endpoint: 202, discarded.
- **Not recorded, counted `unresolved`** (202, `feed_go_eval_capture_unresolved_total{reason="bearer-token"}`):
  a sample whose input holds a key Capture tests against the viewer's own identity
  (`evalcorpus.MayNameViewer`: a top-level `userId`, `username`, `user`, `collectionId` or `*UserIds`
  key, or a REST `username`/`userId` pair, whatever its value). The request was signed in with an API
  key whose holder is not known here, so `$self` / `$self-collection` could not replace the holder's
  own id, username or collection (§19.3) and the value would be stored as sent. Not a sampler fault,
  so not `refused`; the Tempo import refuses the same requests by the same rule (§19.10).
- **Recorded** with source `corpus-only`, result `corpus-only`, no Node answer, the viewer signed out
  (or a verified crawler; nothing is resolved: no cookie, no credential, and no input key that could
  name the key holder, above), and the class on the request
  (`evalcorpus.Request.CredentialClass`): the case's `credential` is `header` / `query`, and its
  signature is exactly that of the same request carrying a real credential of that class (a `query`
  class also records `$credential-param`), so the corpus groups the two and the replay uses the API-key
  account. Lost by the strip, so these sign unlike the real request: a credential-named pair beside a
  header credential, a session cookie beside either, and an ordinary pair dropped because its value
  holds the key's text (the real request's shape has that `q:` key; the stripped one does not). Node
  reads a pair as URLSearchParams does (escape by escape) when it looks for the key.
- **Deploy order:** feed-go first, then the Node switch. A feed-go without T4 reads a corpus-only
  sample as one with no `node` (`bad_request`, 400: Node counts it `rejected`), so nothing is stored,
  but every one is a counted bad request. A feed-go with T4 for `[id]` only accepts and discards an
  `image.getInfinite` one (202, nothing stored, counted `corpus_only` by Node).

**Insert once (the `cases` pin contract).** `cases` is a ReplacingMergeTree versioned by
`last_seen`: of the rows of one `(endpoint, case_id)`, the newest `last_seen` wins. The harness pins
or bumps a case by re-inserting it with a later `last_seen`; the writer login cannot SELECT, so
feed-go cannot read a pin. Instead, no row feed-go writes can ever outrank a harness row:

1. `case_id` is xxhash64 of the capture's UTC day, the endpoint, the signature and the stored
   request (`evalcapture.CaseID`; never 0). The same request on another day is another case.
2. Every row feed-go writes for a case carries `first_seen = last_seen =` 00:00:00.000 UTC of that
   day, and `pinned = 0`: every copy, from any pod, at any time (a retried batch, another pod's
   admission of the same request), has the same version.
3. **Harness rule:** every row the harness writes for a case carries a `last_seen` strictly later
   than the start of the case's day (its own clock, or the row's `last_seen` + 1 ms if that is
   later), and carries the case's current `pinned` and `first_seen`.

So a feed-go copy that lands after a pin is older than it and loses at merge, and a pin is never
undone by feed-go. Within a pod a case id is admitted at most once per day; across pods the same
request on the same day may be inserted twice, with the same version and the same request (only
`node_body` can differ: either is a recorded Node answer), and ReplacingMergeTree keeps one. The
90-day TTL then counts from the start of the capture day unless the harness bumps the case.

### 19.7 Eval mode (`FEED_GO_EVAL_MODE`, default off; `FEED_GO_EVAL_NOW`)

A pod the replay harness runs cases against, never one serving users. Code: `internal/config/eval.go`
(`LoadEval`), `internal/clock`, `server.handBack`. Off, nothing here changes what the service does.

**The hand-back stub.** With eval mode on, every request a public route would hand to the Node app
is answered here instead: status **599**, an empty body, `X-Feed-Go-Served: node`, and
**`X-Feed-Go-Handback-Reason: <reason>`**, the `feed_go_fallback_total` reason the request fell back
for (`model-getall-off`, `origin`, `bulkhead`, `deadline`, `region-blocked`, …), or **`error`** for a
compute error, which has no reason. 599 is outside every status the app or this service answers, so a
stub can never be read as an answer: the harness records a case Go hands back as a gap with its
reason, and never replays it to Node through this pod. Every public route ends a request it does not
answer at `handBack` (the one caller of the proxy), so no route can reach an upstream past the stub:
`TestEvalModeStubsEveryPublicRoute` drives every route `PublicMux` mounts (a ledger of the route
set), and `TestProxyViaIsCalledOnlyFromHandBack` pins that the proxy has no other caller. Every
public route is mounted in eval mode whether its fallback URL is set or not (an unmounted route would
answer the mux's 404, which a harness could read as Node's own 404); the URLs are never dialled, and a
pod with none still listens publicly and answers every route's stubs. A client gone before the
hand-back (`canceled`) is answered nothing, as off. Answers written here rather than handed back
(`FEED_GO_ANSWER_REGION_BLOCKED`'s 451, `FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE`'s 503) are
answers, not hand-backs, and are written as off.

**Never sampled.** The internal shadow and Go-first probe routes are not mounted (404), and startup
refuses eval mode beside any switch that sends this pod's traffic, or a copy of it, to the Node app or
to the corpus (`config.EvalConflicts`): `FEED_GO_SHADOW_WORKERS` (the shadow's only switch on this
side), `FEED_GO_SERVE_PARITY_SAMPLE_RATE`, `FEED_GO_EVAL_CAPTURE` and `FEED_GO_EVAL_CAPTURE_SERVE_RATE`
(§19.6), and `FEED_GO_CACHE_WRITEBACK` (write-back stamps entries with the wall clock while an eval
pod reads staleness on the frozen one, and writes caches other pods read). Each must be unset or an explicit off (`0`, `false`, `no`, `off`); junk counts as on, so the
refusal errs towards not starting. A `FEED_GO_EVAL_MODE` that is neither on (`true`, `1`, `yes`) nor
off (unset, `false`, `0`, `no`) is refused too: a typo must not leave an eval pod proxying, nor a
serving pod stubbing.

**Switches that need the primary or the fill are forced off, not refused.** Eval mode never opens the
primary database and never wires the principal-cache miss fill, so a switch whose validator needs either
(`FEED_GO_BEARER_KEY_MISS_FILL`, the `*_USERNAME_MISS` and `*_OAUTH_KEY` switches,
`FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS`, `FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS`) is
turned off at startup, with one `EVAL MODE: forced off` log line naming each, so a serving config can be
copied as it is (`internal/config/evalforce.go`). A switch is forced off only when its own validator
refuses it with the primary closed and the fill unwired and accepts it with both available; a switch
still refused with both available (say `FEED_GO_BEARER_KEY_MISS_FILL` without `FEED_GO_BEARER_AUTH`)
refuses startup in eval mode too. Outside eval mode the validators refuse as before.
`TestEveryValidatorIsEvalClassified` is bookkeeping, not full coverage: it fails when an exported
`Validate*` method in `internal/config` is neither an `evalNeeds` entry nor listed in
`evalIndependent`, and sees nothing else (another package, an unexported check, a refusal not named
`Validate*`). The coverage is `TestEvalModeForcesPrimaryAndFillSwitchesOff`, which turns every known
switch on in eval mode and runs the startup validators; a new switch of this kind needs a line there.

**The clock.** `FEED_GO_EVAL_NOW` (RFC3339) freezes `clock.Now` at startup; it is refused without eval
mode (a frozen clock on a serving pod would serve stale answers) and when it does not parse. Frozen,
not offset: a corpus run answers every case at one instant however long the run takes and in whatever
order the cases run, so two runs of one corpus compute the same answers. `clock.Now` is read wherever
the time decides what an answer holds: publish and schedule filters (`feed` gallery, image.getInfinite,
both `/api/v1/images` paths; model.getAll; `/api/v1/models`; the promotions window), cache-entry
staleness (`hydrate`'s ordered, batch, official-models and showcase reads; the new-creators board),
session-token times (`auth.Verifier.tokenNow`) and API-key expiry, and every dated region rule (one
helper, `server.regionMatches`). What paces this process stays on the wall clock: durations, memo
TTLs (blocked tags, flags), the key set's refetch and staleness, log rate limits, the search circuit,
write budgets, and the miss computer's `cachedAt` stamps and recent-answer memo: freezing them would
freeze the process, not the answer. `internal/clock`'s ledger test pins every `clock.Now` read by file
(a read put back on `time.Now` fails it), and the `TestEvalClockReaches*` tests (auth, feed, hydrate,
server) show each package's answer move with the frozen instant, at instants the wall clock cannot
reach. The ledger guards the known sites only: it cannot see a new `time.Now()` or a SQL `now()`.

**Known unfrozen: the database's clock.** These queries compare against Postgres's own `now()`, which
`FEED_GO_EVAL_NOW` does not reach: the published-before-now filter and the period window of the
Postgres feed path (`feed/query.go`), the review visibility filter (`feed/gallery.go`), and the paid
access and subscription windows (`modelfeed/query.go`, `v1models/raw.go`, `v1models/stores.go`). On
those paths an eval answer selects rows at the database's wall time and builds them at the frozen
instant, so a case near a publish or subscription boundary can answer differently between two runs.
Binding the instant as a query parameter is a later change (it moves every fixture's query text); until
then a harness should freeze the clock near the corpus's capture time and treat boundary cases as
unstable.

Not in scope here: what the eval pod reads (its stores, flags, caches) and whether its cache
write-back is on are the harness's environment's to set.

### 19.8 The harness (`feed-eval run`, `feed-eval publish`)

Code: `internal/evalharness`, wired by `cmd/feed-eval`. Nothing runs unless a subcommand is invoked;
the job that invokes it (a nightly pod with its own Node app and an eval-mode feed-go as localhost
sidecars, egress only to the production backends) is the environment's, not this repository's.

**One comparison.** `server.CompareSelection(endpoint)` is the one choice of body comparator,
classifier and compared header names. The shadow's `compare`, the serve-side parity replay and the
harness all take it, so a case the harness passes is one production counts as a match, and a
production mismatch on a shape the harness passes is an eval bug. `TestCompareSelectionPinsEveryEndpoint`
pins each endpoint's functions by name. `TestCompareSelectionLedger` pins three lists to one set: the
endpoint constants passed to `shadowHandler` in the package's non-test source, the pinned selections,
and `server.CompareSelectionEndpoints` (what `HasCompareSelection` accepts); it does not see an
endpoint compared some other way (the parity replay's `ParityEndpoints` are a subset it already
holds). `TestScoreAgreesWithServerSelection` pins the harness's verdict and class to the server's on
the same pairs. A run refuses an endpoint `HasCompareSelection` does not accept, so the harness never
scores by the selection's gallery default.

**Run** (`FEED_EVAL_CLICKHOUSE_URL`, its path the database, `_USER`, `_PASSWORD`, all three required;
`NODE_URL`, `GO_URL`; `FEED_EVAL_ACCOUNTS_FILE`). It reads `cases` and `samples` and writes only
`results` (one row per case taken) and `runs` (one row when it ends). It never writes `cases`:
pinning a case (the §19.6 harness rule) is `reconcile`'s (§19.9). A row ClickHouse did not acknowledge
(refused, failed after retries, never queued) fails the run (non-zero exit, the rows lost per table).
The live phase leaves `FEED_GO_EVAL_NOW` unset: the eval feed-go answers at the wall clock, as the
live Node app does.

- **Selection.** Per endpoint, one case per signature: signatures by traffic weight (the sum of
  `samples.weight` over `--lookback`, default 30 days; `corpus_from`/`corpus_to` on the run row),
  at most `--cap` (default 1500); a signature's exemplar is a promoted case (origin `prod-mismatch`,
  pinned: §19.9) when it has one, and among those (or all) the case with the least
  `cityHash64(case_id, <run day>)`, so it rotates nightly and is fixed within a day, and a blind
  spot's next run replays a case production mismatched on. Every value is
  a ClickHouse query parameter. Endpoints are interleaved, so a run cut short still covers each
  one's heaviest signatures.
- **Viewer** (`MapViewer`, first rule wins): moderator or banned, `not_replayable`; a credential
  class with `header` or `query`, the read-only API key, presented the same way (`Authorization:
  Bearer`, a `token` pair; plus its owner's cookie when the class also holds `session`); anon or
  crawler, signed out (a stored verified-crawler header is sent as stored); a user: `self`
  member-owner, else hidden preferences member-filtered, else mature (`showNsfw`, or a level past
  `browsing.SFWLevels`) member-mature, else member-default. `results.viewer_used` records it.
- **Accounts.** Member accounts (the mapping asks for the four roles above; the file may name more)
  and one API key owned by one of them, secrets in mounted files the accounts file names, never logged.
  A session is minted per site, so an account may name one token per host (`sessionTokenFiles`:
  hostname -> file) beside its default `sessionTokenFile`: a case is replayed with the token of the
  longest host its stored Host equals or is a subdomain of, else the default, else it is
  `not_replayable` (`no-session:<role>`). Each session token's `exp` is read unverified: within 5
  days, a warning; past, the cases that token would replay are `not_replayable`
  (`account-expired:<role>`); no usable member account at all, the run is refused (a
  signed-out-only run would read as coverage it is not). Expiring, expired and exp-less tokens are
  also recorded in `runs.settings` (`accounts`: role, host, exp, state) and listed on the index
  page; never a token.
- **Placeholders**, replaced in the stored text before anything decodes it: `$self` is the
  account's username under `username`/`user`, else its user id, a JSON number, or a decimal string
  where the path is annotated `bigint`; `$self-collection` its collection; `$search` its search
  text. Any depth (a `*UserIds` member, an object in a list); REST query values too.
- **The sandwich.** Node, Go, Node, back to back (one case takes its three tokens at once): the same
  path and query, `Host`, the stored headers, a same-site Referer and credentials on all three; the
  Node calls carry `X-Feed-Go-Parity-Replay` (never sampled, superjson). A tRPC answer is compared
  as its `result.data`, a REST one as its body; `evalcorpus.Masks` are removed from every body first.
- **Scoring** (`Score`, first rule wins): the run cancelled while the case was in flight,
  `infra_miss` `canceled` (a per-call timeout is told apart from it: only the call's own deadline is a
  timeout); either Node call failed (transport, timeout, 5xx), their statuses differ (a 200 then a
  404 is `infra_miss`, not `node_unstable`: Node's answer changed under it), or a Node tRPC 200 is not
  a result, `infra_miss`; Node's two bodies differ, `node_unstable`, with the differing
  categories as proposed masks (`[*]` for indices; `unstable_paths`); Go's 599 with
  `X-Feed-Go-Handback-Reason`, `gap` with that reason (`invalid-reason` when it is not shaped as a
  fallback reason); any other Go 5xx, timeout or transport error,
  `error`; otherwise Go is compared with each Node answer on body, compared headers (picked as the
  Node sampler picks them, Set-Cookie as presence) and status: either matching on all three is
  `pass`, else `bug` with the first comparison's class and categories (no values). An answer with no
  comparable body (a tRPC error) is compared on status and headers only.
- **Guards.** One token bucket paces every outbound call (`--rps` 3, `--burst` 3), `--concurrency`
  2 cases in flight. The window (`--window`, default 03:00–08:00 UTC): the run refuses to start
  outside it and stops scheduling when it closes; `--force-window` ignores it both ways. Health:
  each `--health 'name=<promql>;max=<f>'` (or `--health-file`) is an instant query to `--prom-url`,
  every `--health-interval` (30 s); a sample over max, no sample, or Prometheus unreachable pauses
  scheduling; paused past `--max-pause` (30 m) ends the run (`health:<name>:<why>`), so the job must
  reach Prometheus or its run ends. A run with no check is refused unless `--allow-no-health`. Budget: `--max-cases` (10 000), `--max-duration` (5 h).
- **The run row.** `run_id` `live-<UTC yyyymmddThhmmssZ>-<6 hex>`; `settings` the effective
  settings (no URL, no PromQL, no account), the cases selected per endpoint, the verdict counts, and
  `end_reason` (`done`, `window-closed`, `max-cases`, `max-duration`, `canceled`, `health:…`).

**Publish** reads the newest `--runs` (31) live runs, their verdict counts, the newest run's results
and the samples' weights over its corpus window, and renders one static page per endpoint and an
index (`html/template`): verdict totals raw and traffic-weighted, gaps by reason (traffic share,
example case ids), bugs by diff category, Node-unstable proposed masks, not_replayable by reason
(traffic share), the trend, and coverage: the traffic-weighted share of signatures whose case
exercised Go (pass, bug, gap, error; not_replayable, infra_miss and node_unstable are shown apart). Each page is PUT to `{HQ_URL}/api/v1/pages/{id}`
(`HQ_TOKEN` or `HQ_TOKEN_FILE`; `viewers` only with `--viewers`), ids `--prefix` (`feed-eval`) and
`<prefix>-<endpoint>`, `[a-z][a-z0-9-]{0,39}`; `--dry-run <dir>` writes the files instead.

**Never published.** No request input, response body, search text, account or credential: publish
selects none of those columns, and the pages are rendered from types with no field to hold one. A
reason, category, path or run id that is not a plain token is shown as `(redacted)`; a token-shaped
one is shown by design (a fallback reason or the harness's own; an answer's key path).
`TestPublishNeverShowsAnInputValue` feeds token-shaped canaries (nothing `(redacted)` would catch) in
every value-bearing column, sent with every row selected or not, and asserts no page holds one,
beside a positive control of what each page must show (token-shaped reason, category and path
included); `TestReportTypesHoldNoValueField` pins the report types' fields.

### 19.9 Reconcile (`feed-eval reconcile`)

Production is the reference: "if it doesn't work in production, then that means there's an issue
with our eval". `reconcile` runs nightly after `run`, with the same ClickHouse login, and holds the
newest live run's results against the last `--window` (24 h) of production samples, sources
`shadow` and `serve-parity` only (the two with a production comparison), match and mismatch results
only (`evalcapture.MatchResults` / `MismatchResults`, the lists `OutcomeClass` reads). Code:
`internal/evalharness/reconcile.go`. Per (endpoint, signature):

- **Blind spot**: production's compared samples hold at least `--min-mismatches` (2) mismatches
  **and** at least `--min-mismatch-share` (0.01) of them mismatch (both must hold: a lone mismatch
  on a rare shape is 100 % of it), and the run has results for the signature, all `pass`. Its
  mismatching samples' admitted cases (`case_id` ≠ 0, at most 64 read) are **promoted**: up to
  `--promote-per-signature` (3; every promoted case of the signature counts, any night's: a case id
  carries its capture day, so a lasting blind spot's candidates are new ids each night), at most `--max-promotions` (500) per
  reconcile. A promotion is one server-side `INSERT … SELECT … FROM cases FINAL` per endpoint and
  500 ids: the case's own columns byte for byte (request and Node answer never leave ClickHouse),
  `origin = 'prod-mismatch'`, `pinned = 1` (never expires), its `first_seen`, and `last_seen` the
  later of the reconcile's clock and its own + 1 ms: the §19.6 harness rule, so no feed-go copy can
  outrank it. The statement skips a case already promoted (pinned and `prod-mismatch`; feed-go's
  own `prod-mismatch` rows are pinned 0, so they are candidates), so a second reconcile writes
  nothing again. The run then prefers the promoted case as the signature's exemplar (§19.8).
  A signature over the thresholds that the run has no result for is counted (`mismatch_not_run`),
  not flagged: there is no eval verdict to disagree with.
- **Cannot reproduce**: a promoted case whose `last_seen` is before the run started (promoted
  before it) and that passed in it. The eval cannot reproduce what production saw: the signature
  is too coarse, the viewer was substituted (§19.8, Viewer), or time moved (§19.7, the database's
  clock). Listed for a human to resolve; the case stays pinned until someone unpins it.
- **Reverse**: the run found a `bug` on a signature production compared at least once in the
  window with no mismatch: likely a replay artifact (the viewer substituted), listed for a human.

**The summary, without a schema change.** The tables are fixed in infra; reconcile adds no column
and no table. Its summary is one `runs` row with `phase = 'reconcile'` (run id
`reconcile-<UTC>-<6 hex>`; `corpus_from`/`corpus_to` the sample window; images and snapshot empty),
whose `settings` is `evalharness.ReconcileSummary`: the thresholds, the reconciled run id, the
counts (one per class, `promoted`, `rows_written`, `already_promoted`, `candidate_missing`,
`promotion_capped`, `mismatch_not_run`; a zero `--min-mismatch-share` or `--max-promotions` means
the default, so `--dry-run` is how to promote nothing) and up to 200 findings per class, each an endpoint, a
16-hex signature, production's compared and mismatching sample counts, the run's result count and
16-hex case ids: no input value, no answer. `run` and `publish` select `phase = 'live'` only, so the
row is invisible to them as a run. Every write is a POST acknowledged before the next
(`evalharness.CHExec`): a refusal fails the reconcile, naming the status and ClickHouse's exception
code, never its message (it can quote a row). `--dry-run` prints the summary and writes nothing.

**Publish's "Prod/eval disagreement" section** reads the newest reconcile row (the runs query with
the phase as its parameter): the index shows its counts and the run it read (flagged when not the
run published), each endpoint page its findings on that endpoint. The summary is read back from a
table and trusted for nothing: a finding is shown only under the endpoint it names exactly, a
signature or case id that is not 16 hex digits is shown `(redacted)`, at most 5 case ids a row, from
report types with no field for a value (`DisagreementRow`, `ReconcileHeader`, pinned by
`TestReportTypesHoldNoValueField`; the canary test seeds the summary too).

Tests: `TestReconcileClassifiesEachDisagreement` (an httptest ClickHouse that keeps `cases` and
applies the promotion, one signature per rule and per near miss), `TestReconcileIsIdempotent`,
`TestReconcileThresholdsAreBoth`, `TestReconcileCapsPromotions`. The fake mimics the statements; the
SQL itself is pinned by its text and parameters and runs only against the real ClickHouse.

### 19.10 Tempo import (`feed-eval import-tempo`)

`go run ./cmd/feed-eval import-tempo --in <rows.jsonl> [--endpoint E] [--per-signature K] [--hosts …]
[--dry-run]` writes the rows of a feed-bench Tempo capture (`scripts/feed-bench/README.md`:
`{t, host, input, authed, durMs}`, plus §19.5's optional `endpoint`, `path`, `query`) as `cases` of
`origin = 'tempo'`, so the corpus can start before the capture has run for days. Code:
`cmd/feed-eval/importtempo.go`.

- **Only the record's fields are read**: any other field on a line (a cookie, an authorization, an
  address, a user agent) is never decoded. What is read goes through the capture's own strip and
  signature (`evalcorpus.Capture`: credential-named input keys and query pairs dropped, the host
  the only header, a query credential kept as its class) and `evalcapture.Stored` (search text
  replaced by `$search`), the one way a stored request is built.
- **The viewer**: a row says only whether the web client was signed in (`authed`: `user`, else
  `anon`), never who. A signed-in row whose input holds a key Capture would test against the
  viewer's own identity (`evalcorpus.MayNameViewer`: a top-level `userId`, `username`, `user`,
  `collectionId` or `*UserIds` key, or a REST `username`/`userId` pair, whatever its value) is
  refused and counted: nothing could keep the viewer's id out of it (§19.3). `MayNameViewer`
  reads Capture's own key sets, and its test pins that it is true wherever Capture finds the viewer.
- **Ids and versions**: `case_id` is `CaseID` over the record's UTC day prefixed `tempo:`
  (`evalcapture.TempoCaseDay`), so an imported case never shares an id with a captured one;
  `first_seen = last_seen =` the import's clock (TTL from the import), `pinned = 0`, no Node answer,
  no `prod_result`. At most K (3) cases per (endpoint, signature), an identical case once.
- No `samples` row is written (the harness login cannot), so an imported signature weighs 0 in the
  run's selection until production samples it: it runs after the weighted signatures, within
  `--cap`.

Tests (`importtempo_test.go`): realistic synthetic rows with canaries in a `token`, `apiKey` and
`sessionId` input key, a `token` query pair, a search text, a signed-in username and line-level
cookie, authorization, address and agent fields, none of which reaches a case or the insert body,
beside a positive control of what must; signatures are their shapes' hashes; K at three values.

## 20. Deleting a route's Node implementation: hand-back off (`FEED_GO_HANDBACK_OFF`, default empty)

The way out of the split state. While a route's Node implementation exists, every request this
service does not answer on that route is handed back to it (`handBack`, through the route's
`FEED_GO_*_FALLBACK_URL` upstream). Once that implementation is deleted, a hand-back has nowhere to go,
and the app's replacement for the route (a thin forwarder, below) would only send it back here: a
loop. So deletion turns the route's hand-back off.

**The switch.** `FEED_GO_HANDBACK_OFF` is a comma-separated list of public route endpoint labels
(`as-posts`, `model-getall`, `infinite`, `v1-images`, `v1-models`, `v1-models-id`, `site-search`,
`home-block`);
an unknown label fails startup, and so does a listed route whose fallback URL is unset. 🔴 A
hand-back-off route still needs its `FEED_GO_*_FALLBACK_URL` (`FEED_GO_FALLBACK_URL` for the tRPC
routes, `FEED_GO_V1_FALLBACK_URL`, `FEED_GO_V1_IMAGES_FALLBACK_URL`, `FEED_GO_SEARCH_FALLBACK_URL`):
it decides that the route is mounted at all (`publicRoutes`; without it a REST route is the mux's 404
and a tRPC route answers its own `INTERNAL_SERVER_ERROR` before any hand-back), and it is still
dialled for the routes the app keeps under the route's prefix (below), so it must point at the live
app. For a listed route, every other request that would be handed back is answered here instead with an
explicit 503 (`handback_off.go`), and is not proxied:

- tRPC: the tRPC error envelope of `SERVICE_UNAVAILABLE` (HTTP 503) for one unbatched query, in the
  request's write format, after the `next.config.mjs` headers, as the route writes its other errors;
- REST: `{"error":"This service is temporarily unavailable — please retry."}` under the JSON
  Content-Type, with the `next.config.mjs` headers, `Access-Control-Allow-Origin: *`, `Cache-Control:
  no-store` and `Retry-After: 2`;
- both carry `X-Feed-Go-Served: go` and the fallback reason in `X-Feed-Go-Handback-Reason` (`error`
  for a compute error). Never a 404.

It is decided in one place, `handBack`, which every public route's hand-back passes through
(`TestHandBackOffCoversEveryPublicRoute` drives every route `publicRoutes` mounts through it). The
fallback is counted exactly as before (`serveFallback` runs first, unchanged): `feed_go_fallback_total`
and `feed_go_requests_total{outcome="fallback"|"error"}` keep counting it, so the hand-back share a
route's deletion clock reads is continuous across the switch. A request whose client has gone
(`canceled`) is written nothing, as before. Eval mode keeps its own stub (599) whatever the switch says.

**The bound.** A route's Node implementation is deleted (and the route listed) only after its
hand-backs and Node-direct calls stay under 0.1% for 7 days, so the 503s are bounded by that share.
Every route-deletion PR must also name each cache key the Node implementation rebuilds on a miss and
keep a writer for it, or the share rises once Node no longer fills it.

**The per-request header.** `X-Feed-Go-No-Handback` (any non-empty value) turns one request's hand-back
off, whatever the switch says: the same 503. The app's forwarder sends it on every request, so a
request it forwarded is never sent back to it even before the route is listed. A client sending it
itself can only turn its own request's hand-back into this 503: it reads nothing else and grants
nothing. The fallback proxy never forwards it (`fallbackProxy`).

**The app's forwarder** (`src/server/trpc/feed-go-forwarder.ts`; its callers are `image.getImagesAsPostsInfinite`
through `callFeedGoForwardTrpc`, §20.1, and site search and `GET /api/v1/models/[id]` through
`serveFeedGoForwardRest`, §20.3 and §20.7). For the callers
that reach the app directly once its implementation is gone (a batched tRPC call, a page's in-process
SSR call, an API host), the route's handler forwards to this service's PUBLIC route
(`FEED_GO_PUBLIC_URL`, the public listener as the app reaches it), with the no-hand-back header:

- REST: the original request (method, path, query, the parsed body re-serialized, every header but
  the hop-by-hop ones and `Accept-Encoding`, the credential included), and the answer's status,
  headers and body written back as they are;
- tRPC: `GET /api/trpc/<procedure>?input=<superjson input>` with the original credential, session
  cookies, host, region, client-address, user-agent, verified-crawler, Origin and Referer headers; a
  `?token=` the app reads as the credential (no Authorization header, not the webhook token:
  `queryTokenBearer`) is sent as `Authorization: Bearer <token>` instead, and any other `?token=` is
  passed on as received; a result is returned decoded, an error envelope thrown as a `TRPCError` with
  the same code;
- an answer without `X-Feed-Go-Served` (the mux's 404 of a release without the route), a timeout, a
  failed call or the URL unset is the app's own 503, never a 404.

**What this service sees through the forwarder.** The public route applies its own origin, region,
crawler and credential policy to a forwarded request, from its headers, as to any other request. They
reach it as the app received them, with no new trust here:

- the original `Host` is sent: the forwarder uses `node:http`, which sends the Host header it is given
  (fetch replaces it with the connection's; measured on the app's Node version);
- `Origin`, `Referer`, `Cookie`, `Authorization`, `User-Agent`, `cf-connecting-ip`, `x-forwarded-for`,
  `cf-ipcountry`, `cf-region-code`, `x-isuk` and the verified-crawler header are copied verbatim;
- this service reads the client address and the region only from those headers
  (`apipolicy.ClientIP`, `edgeClientIP`, `countryOf`), never from the connection, so a forwarded
  request is read exactly as the original would have been, and a public client can make it read
  nothing it could not already send it directly. No forwarded-host or forwarded-address header is
  trusted, on any path or listener.

The one value the forwarder supplies itself is a tRPC call's `Origin` when the original request carries
neither Origin nor Referer: a page's in-process SSR call, which the app's own origin check never
applies to. It is the request's own site, `https://<host>`; the origin allow-list holds every
configured server domain (`config.AllowedOriginHosts`), so the request's own host passes it.

**Timeouts.** The forwarder waits for this service's budget for the route plus 1 s: 7 s on the request
budget, 91 s for the four routes that may run under `NodeParityBudget` (`model.getAll`,
`image.getInfinite`, `/api/v1/images`, the `/api/v1/models` list), so this service's own budget ends a
call first.

**Routes the app keeps under a public route's prefix.** Two of the app's static pages sit under a
prefix a public route takes: site search's `/api/search/token` (the browser's search token) and
`/api/v1/models/com-face`. Deleting the route's implementation keeps them, so they are always handed
back to the app, whatever `FEED_GO_HANDBACK_OFF` says (`nodeKeptPath`, matched as Next matches a static
route: decoded, case-sensitive, with or without a trailing slash). The no-hand-back header still wins
on them; the forwarder never sends one there.

**Deploy order.** A release of this service containing the switch and the header must be live before
any route-deletion PR merges; the switch is then set for the route in the same rollout that removes its
Node implementation.

**Counted as public traffic.** A forwarded request is a public request here: it is counted under
`mode="serve"` like any other (its `trpc_entry` is `node-path`, as it carries no rewritten path).

### 20.1 Deleted: `image.getImagesAsPostsInfinite` (`as-posts`)

The Node app's implementation of the Gallery procedure is deleted. The procedure keeps its input
schema and middleware and answers through the app's forwarder (`image.router.ts`). With it went:

- the app's shadow sample of it and its Go-first probe POST (`feed-go-shadow.ts`), and this service's
  shadow endpoint for it (`/internal/shadow/image.getImagesAsPostsInfinite` is no longer mounted;
  `ShadowHandler` stays, the golden comparison tests drive it with Node's recorded answers);
- its serve-side parity replay (§7.2: `ParityEndpoints`);
- the eval harness's replay of its cases (`internal/evalharness`: `node-deleted`, not replayable).

Kept: this service's Go-first probe endpoint for it (`/internal/probe/image.getImagesAsPostsInfinite`,
read-only, never calls Node; nothing posts to it any more), and its golden fixtures.

The deploy lists `as-posts` in `FEED_GO_HANDBACK_OFF` (keeping `FEED_GO_FALLBACK_URL` set). The cache keys
the deleted implementation rebuilt on a miss, and the Node writers that still fill them, are pinned in
`src/server/__tests__/images-as-posts-node-deleted.ledger.test.ts`: none lost its only writer. A miss
this service falls back on there (`gallery-settings-miss`; `metrics-miss` without a ClickHouse reader)
is now a 503 until a surviving Node path fills the key.

### 20.3 Site search (`POST /api/search/[...path]`): Node's implementation deleted

Its Node implementation (`createSiteSearchHandler`, the site-search service's search calls and
shaping, the passthrough switch, the profanity call and the route's rate-limit count) is deleted. The
route (`src/pages/api/search/[...path].ts`) keeps `MixedAuthEndpoint` (POST only: the preflight, the
405, a banned session's 403) and the request policy (a blocked region's 451), then forwards through
the app's forwarder (`serveFeedGoForwardRest`, route `site-search`). Its deployment sets
`FEED_GO_HANDBACK_OFF=site-search` (keeping `FEED_GO_SEARCH_FALLBACK_URL` set: it mounts the route)
and keeps `FEED_GO_SERVE_SEARCH` on (off, every request is `search-off`, a 503 once hand-back is off).

- **The rate limit is counted once, here.** The public route counts every request it answers
  (`chargeSearch`), a forwarded one included, and refunds one it does not answer (a hand-back-off 503
  included). The forwarder does not count it. A request over the limit is the `search-rate-limited`
  fallback, so with hand-back off it is this service's 503, not Node's 429 (Node answered the 429).
- **Serve-side parity** no longer replays `site-search` (`ParityEndpoints`;
  `TestServeParityEndpointsWithoutSiteSearch`). Its replay code is deleted: the replay and its
  rate-limit refund, the churn check (`FEED_GO_SEARCH_PARITY_FACET_COUNTS`, the index reader and
  `FEED_GO_SEARCH_METADATA_API_KEY` with its rotation value `FEED_GO_SEARCH_METADATA_API_KEY_NEXT`,
  `feed_go_search_parity_index_reads_total`, `feed_go_search_parity_churn_total`). The three variables
  are read by nothing now; a deployment that still sets them starts as before (`TestSiteSearchRetiredParityVariablesAreInert`). The answer comparison
  (`CompareSearch`, `ClassifySearch`) stays, as `CompareSelection`'s rule for the endpoint, though
  nothing compares the endpoint any more (it is not in `HasCompareSelection`).
- **The shadow** is deleted: `/internal/shadow/api/search` is not mounted, `ShadowSearchHandler`, the
  shadow compute (a recorded backend answer, the `{upstream, body}` document), the servable probe
  (`feed_go_shadow_servable_total`) and site search's shadow-mode series (`ShadowEndpoints`) are gone,
  and the compute is the public route's alone. The golden fixtures (`testdata/golden/site-search`,
  `site-search-refusal`), now a frozen record of Node's behaviour, run through that compute.
- **Cache keys** the deleted handler wrote or refilled and this route reads: the rate-limit windows
  (`site-search:rate-limit:*`: written here, and by the app's `/api/search/token`), and the two
  profanity rows (`system:blocklist:ProfanityWord`, `…:ProfanityBenignWord`): the deleted handler
  refilled an expired row on every search it answered, a `list-miss` hand-back included; the surviving
  refills are the app's other readers of the same check (the tRPC semantic searches, content
  moderation) and the other writers named in 18.3. A row absent here is still `list-miss`, a 503 once
  hand-back is off.
- **No eval-harness cases**: site search was never an eval-corpus endpoint (`evalcorpus.Endpoints`).
### 20.7 Deleted: `GET /api/v1/models/[id]` (`v1-models-id`)

The Node app's implementation of the public single-model route is deleted: its builder
(`buildPublicModelResponse`), its origin response cache read and write (`fetchModelResponseCached`),
its Training Data listing step (`withListableTrainingData`), its shadow sample and its per-request
`publishTrainingDataRulesLive()` call. The route keeps its wrappers (`withBlockScope` over
`PublicEndpoint`: the block-app CORS and block-token refusals, the request metrics, the CORS preflight,
Vary, the default cache headers) and the id's 400 (its zod schema, which reads no database), and
answers everything else through the app's REST forwarder (`src/pages/api/v1/models/[id].ts`), so the
app's middleware (the region policy, the `/api/v1` cache headers) still runs first. The list
(`GET /api/v1/models`) is not deleted here: it shares the model service code (`getModelsWithVersions`,
`getModelsRaw`), the `feed-go-shadow-v1-models` flag and the serve-parity upstream with `[id]`, and has
its own deletion change. With `[id]` went:

- the app's shadow sample of it (`beginFeedGoShadowV1Models` samples the list only; the credential
  descriptions of §16.10 and `FEED_GO_SHADOW_V1_MODELS_CREDENTIALS` are gone, and the app sends no REST
  corpus-only sample, §19.6 T4: `image.getInfinite` is the one endpoint it still sends them for), and
  this service's shadow endpoint for it (`/internal/shadow/api/v1/models/id` is no longer mounted;
  `ShadowV1ModelsIDHandler` stays, the golden and port tests drive it with Node's recorded answers);
- its serve-side parity replay (§7.2: `ParityEndpoints`), including the `?token=` replay of §16.10.
  The list is still replayed through the same `V1Upstream` (`FEED_GO_V1_FALLBACK_URL`).
  `parityReplaysCredential`'s `[id]` classes and `parityReplaysQueryToken` stay, unreached;
- the eval harness's replay of its cases (`internal/evalharness`: `node-deleted`, not replayable). It was
  the corpus's only REST endpoint; the harness's REST path stays, driven by its unit tests;
- the Node golden run of the `[id]` fixtures (`src/server/__tests__/feed-go-v1-models.golden.test.ts`
  now runs the list's only). This service's golden tests still run every fixture, which for `[id]` are
  now a frozen record of Node's answers.

Every call that reaches the app carrying a credential (an Authorization header of any value, or a
non-empty `token`) is forwarded WITHOUT it, as the anonymous public request: no Authorization header, no
`token` pair, no Origin. Only an empty `token=`, which is no credential to the app, passes through as
received; no `?token=` is ever converted to a bearer (`FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES` does not
list `v1-models-id`). A block-scoped call (a block JWT, or a block's hub OAuth token) is first checked by
the app's `withBlockScope` (claims, approval, scope, rate limits; its refusals are the app's own
answers): operator decision 2026-12-01, "Node checks, Go serves". For every other credential the
deleted handler never used it (`PublicEndpoint` reads no session), so the body is the anonymous one
either way. The app keeps the response headers its wrappers wrote over this service's
(`keepResponseHeaders`): the block path's Cache-Control and CORS, or `PublicEndpoint`'s credentialed
`Vary`; Cache-Control is otherwise this service's `private, no-store`.

**Credential fallbacks are always handed back on this route** (`nodeOwnedReason`, beside
`nodeKeptPath`). A public request that reaches this service directly with a credential (the deployment
routes credentialed `[id]` requests here) and ends in a credential reason is handed back to the app even
with `v1-models-id` in `FEED_GO_HANDBACK_OFF`, because the app still owns the credential decision there:
`withBlockScope` verifies a block token and reads a hub token, then forwards the anonymous request. The
reasons, a literal list scoped to `v1-models-id` alone (`nodeOwnedReasons`): `v1-models-block-token`,
`bearer-token`, `bearer-multiple-headers`, `bearer-malformed`, `bearer-unconfigured`,
`bearer-key-cache-miss`, `bearer-key-unknown`, `bearer-key-miss-failed`, `bearer-key-revoked`,
`bearer-key-expiry`, `bearer-key-uncacheable`, `bearer-key-cache-shape`, `bearer-last-used`,
`bearer-last-used-busy`. `X-Feed-Go-No-Handback` still wins and gets the 503: the app's own forward
carries that header and no credential, so it can never end in one of these reasons, and there is no
loop; the header grants nothing new. The route decides the Origin before the credential, so a
credentialed request whose Origin this service cannot decide ends in `v1-models-origin-session`,
`v1-models-origin-unparsed` or `v1-models-origin-list` first: those three are handed back too, but only
on a request carrying a credential as the app's route reads one (an Authorization header of any value,
or a non-empty `token` value; `nodeOwnedCredentialedReasons`). The app forwards it without its
credential and its Origin. Every other fallback on `[id]`, those Origin reasons on a request with no
credential, and all of these reasons on any other route, still get the 503.
`TestNodeOwnedReasonsCoverTheCredentialSources` scans the auth and v1 models sources for credential
reason literals and fails on one that is neither handed back here nor listed as off the `[id]` serve
path. 🔴 A release of this service containing the exemption must be live before
`v1-models-id` goes into `FEED_GO_HANDBACK_OFF`; before that, every block-token request on `[id]` would
get the 503 instead of the app's check.

The deploy lists `v1-models-id` in `FEED_GO_HANDBACK_OFF`, only once this service's release with the
credential exemption above is live (keeping `FEED_GO_V1_FALLBACK_URL` set: the list
shares it, and `/api/v1/models/com-face` is still handed back through it, `nodeKeptPath`). The keys the
deleted implementation wrote or rebuilt on a miss keep a Node writer on a surviving path
(`getModelsWithVersions`, through `runModelSearch` for the list, `/api/v1/blocks/models` and
`/api/v1/blocks/tools`), or are written by this service itself (`FEED_GO_CACHE_WRITEBACK`). The
`[id]` origin response cache (`packed:caches:public-model-response:v2:<id>:<level>`) is removed outright
(operator 2026-12-02, "Drop the read"): its only writer was the deleted handler, so this service no
longer reads it (`cachedDetail`, `FEED_GO_MODEL_RESPONSE_CACHE` and its TTL are gone, with the three
origin-cache golden fixtures) and builds every request, and the app's bust of it is gone with its
callers. `served_cached` and `match_cached` stay seeded for `v1-models-id` but no longer occur. The
Training Data rule-set hash (`feed-go:training-data-rules-live`, §16.8) is written only by the
scheduled rule-set writer (`training-data-rules-live-writer`, every minute; civitai#11238), which
removed the handlers' per-request publisher calls. A release of this service that drops the origin
cache read ships before the app's release that drops the bust, so no stale cached `[id]` body is read
after its bust stops. The keys whose writer this
deletion changes are pinned in `src/server/__tests__/v1-models-id-node-deleted.ledger.test.ts`. With
hand-back off, every fallback of §16.2 and §16.10 on `[id]` is a 503, except the credential and
credentialed-Origin reasons above, which are handed back to the app. A Training Data rules drift (`v1-models-training-data-drift`) is answered without its Training
Data files instead of the 503 with `FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT` (§16.8, "A rules drift on a
hand-back-off route").

## 21. `homeBlock.getHomeBlock` (tRPC; served only behind `FEED_GO_SERVE_HOME_BLOCK`, default off)

One home-page block by id. Its Node CPU is payload handling, not a build: the large majority of calls
are answered from the shared Redis entry (or the per-process copy of it), and the cost is unpacking
that entry and serializing the answer. So this port answers exactly that hit, and nothing that needs a
build or a viewer. It writes nothing of the block's: neither the home-block entries, the L1, nor the
system-metadata entry. The one write the route can make is the shared bearer resolver's (§4.2 rule 13):
with `FEED_GO_BEARER_LAST_USED_WRITE` on, a full-scope API key whose `lastUsedAt` is due gets the hourly
`ApiKey.lastUsedAt` claim and update, the same write Node makes on the same request, moved here rather
than added (off, such a key is the `bearer-last-used` hand-back). No shadow: the hit is a cache read
laid over one row, and its parity is pinned by goldens Node's own code writes (§21.4).

### 21.1 What the Node path does

Router `src/server/routers/home-block.router.ts` (`getHomeBlock`: `publicProcedure`, input
`getHomeBlockByIdInputSchema`, `{ id?: number, domain?: DomainColor }`), then `applyRequestBoardDomainColor`
(the input's `domain` overwritten from the host, `getRequestBoardDomainColor`), `isFlagProtected('alternateHome')`
(availability `public`), `edgeCacheIt({ ttl: 60 })` → `getHomeBlocksByIdHandler` →
`getHomeBlockById` (`src/server/services/home-block.service.ts`):

1. the HomeBlock row (`id, metadata, type, userId, sourceId`) from the replica (Kysely; a miss or an
   error asks the primary), through a 10 s per-process copy when `home-block-server-cache` is on;
2. the metadata, a clone's (`sourceId`) resolved from its system block (`resolveHomeBlockSource`): the
   source's metadata from `getSystemBlockMetadata`, a `fetchThroughCache` entry
   (`packed:caches:home-blocks-system`, `{ data, cachedAt }`, ttl 180 s) holding every system block's
   metadata by id, refreshed from the replica once expired; a source missing from it is read from the
   replica (`userId: -1`). A clone resolved there is `fromSystem`;
3. `canViewHomeBlock`: a `featureFlag` member or an Event block is decided per viewer (Flipt, event
   access);
4. a Collection block's audience (`getCollectionBlockAudience`, `blockUserId: fromSystem ? -1 : userId`):
   `shared` for a system block or a clone of one (`blockUserId -1`, before any read) or a collection
   everyone may read, else this viewer only, or no one;
5. `getHomeBlockCached`: the identifier per type (`getHomeBlockIdentifier`), the key
   `packed:home-blocks:<type>:<identifier>:<domain|unscoped>`, the per-process L1 (behind the same
   flag) then `redis.packed.get` (plain msgpack: this entry is written without `compress`, so no brotli
   sentinel). A hit answers `{ ...cachedHomeBlock, ...homeBlock, metadata }`; a miss builds the block
   and writes the entry (a Collection one only when the collection is shared);
6. a CosmeticShop block with `random` rotates its section per request.

The controller keeps an Announcement, a gated and a viewer-only block off the edge (`ctx.cache.skip`),
and answers NOT_FOUND for null. `edgeCacheIt` then sets `public, max-age=60, s-maxage=60,
stale-while-revalidate=30` on every other answer, signed in or not (`createContext`'s `canCache` is
always true), except a verified crawler's (TTL 0) and a batch's.

### 21.2 What is served, and what is handed back

Served (`internal/homeblock`, `computeHomeBlock`): an unbatched GET whose input is `{ id }` (a positive
int4; an enum `domain` is accepted and ignored, as the middleware overwrites it, and so is the
`authed` the web client adds to every signed-in browser's input, which zod strips), on a host with no
port, for a row on the replica whose metadata (a clone's: its source's, read from a fresh
system-metadata entry with one GET) has no `featureFlag` member, of type Feed, Leaderboard,
FeaturedModelVersion, FeaturedCollections, or Collection with `userId -1` or a clone of a system
block, whose shared entry is present (a clone's identifier is its `sourceId`, or the resolved
collection id). The answer is the entry's object with the row's `id`, `type`, `userId` and `sourceId`
(the clone's own) and the resolved `metadata` assigned in place (appended when the entry lacks one),
in JS own-key order, written as
superjson (the edge-cacheable answer is never devalue), with the public TTL above (private for a
verified crawler with `FEED_GO_SERVE_CRAWLERS`). The viewer is resolved so a credential the app
would refuse or read differently is handed back (`bearer-*`); the answer does not depend on it, except
for the user's own Collection block of §21.5 (decided without the viewer too). A signed-in caller (a session cookie, or a full-scope API key) is
served the same answer under the same public TTL as a signed-out one: edgeCacheIt sets it for both.

Handed back, each under its own reason:

| Reason | Why |
|---|---|
| `home-block-off` | the switch is off (nothing is read) |
| `home-block-unconfigured` | no stores wired |
| `method`, `input-envelope` | not a GET; a batch, no input, or an envelope the app's input transformer reads differently |
| `input-invalid`, `input-unknown-key` | the schema's 400; a key zod would strip other than `authed` (never sent by the web client) |
| `home-block-no-id`, `home-block-id` | no `id` (Node's Prisma path rejects it); an id that is not a positive int4 (no row, or a replica statement that fails and is retried on the primary) |
| `home-block-host-port` | the Host carries a port: Node matches it port included (and has a localhost fallback), the host map here strips it |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `home-block-row-miss`, `home-block-row-failed` | no row on the replica (Node asks the primary); the read failed |
| `home-block-source-miss` | a clone whose source the system-metadata entry does not hold (no entry, no id, a null metadata): Node reads the replica |
| `home-block-source-stale` | the system-metadata entry is past its ttl (`now - 180 s > cachedAt`): Node refreshes it from the replica, or serves it on losing the refresh lock |
| `home-block-source-failed`, `home-block-source-decode` | the read failed (Node reads the replica); not msgpack, not `{ data, cachedAt }` with an object `data` and a number `cachedAt` |
| `home-block-metadata` | a metadata that is not an object |
| `home-block-gated` | a `featureFlag` member (any value): per-viewer, and kept off the edge; handed back for every viewer |
| `home-block-event` | an Event block: its access is the event's own (`getEventAccess`), not ported |
| `home-block-announcement`, `home-block-cosmetic-shop`, `home-block-type` | kept off the edge; a section entry with a per-request rotation (always a miss in production); Social (no identifier) or an unknown type |
| `home-block-collection-audience` | a user's own Collection block: its audience reads the collection and may be this viewer only. A system block's, and a clone of one (`fromSystem`), is `shared` without a read, so it is served |
| `home-block-identifier` | a Collection with no collection id, or one that is not a positive integer |
| `home-block-cache-miss`, `home-block-cache-failed`, `home-block-cache-decode` | Node builds (and writes) the entry; a failed read is Node's miss; an entry that is not a msgpack object |
| `home-block-value` | a value superjson writes otherwise than the writer here: NaN, ±Infinity, -0, a Date finer than a millisecond or outside four-digit years, a Buffer, a `__proto__` member |

The entries and the L1 are never written: `homeblock.Deps.Cache` is a GET-only interface. No
rotation check is needed: CosmeticShop is handed back before any entry is read, and an entry's key
carries its type, so no other type's entry holds a shop section.

### 21.3 Flags and settings

`FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS` (default off) turns on §21.5; the web client's `feedGoTransportHomeBlock` flag (Flipt key
`feed-go-transport-home-block`, dark) sends a signed-in browser's call to
`/api/trpc-go/homeBlock.getHomeBlock`, which needs an exact-path edge route to reach this service (as
`model.getAll`'s does).

`FEED_GO_SERVE_HOME_BLOCK` (default off). Off, the route is the `home-block-off` fallback before
anything else, like the other routes' `*-off`. It shares the serve slots (`FEED_GO_MAX_IN_FLIGHT`),
`FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and `home-block` is a
`FEED_GO_HANDBACK_OFF` label. `home-block` is in `ServedEndpoints` but not in `Endpoints` (no shadow):
its serve series are seeded, no shadow series are. Traffic reaches it only once the ingress (or the web
client) routes `homeBlock.getHomeBlock` here; nothing in this change does.

### 21.4 Parity evidence and known divergences

`testdata/golden/home-block/` (README "home-block") holds Node's answer to a Feed, a Leaderboard, a
FeaturedModelVersion, a FeaturedCollections and a system Collection block, and to a user's clone of the
Feed and of the Collection block, each with Dates (the Feed block and the Collection clone also asked
with the client's `authed: true`, which the generator checks is Node's same answer byte for byte), written by
`gen-home-block.mjs` through the real msgpackr, superjson, tRPC `resolveResponse`, input schema,
`getRequestBoardDomainColor` and `buildTrpcCacheHeaders` (the hit spread, the key, `edgeCacheIt`'s
assignments and resolveHomeBlockSource's read of a fresh system-metadata entry are transcribed). `TestHomeBlockGolden` compares the body and every header byte for byte;
`hosts.json` holds the real host → domain answers (`TestDomainMatchesNode`).

Known divergences, none in the body, each accepted:

- the per-process copies: Node may answer from a row or an entry up to 10 s older than the replica and
  Redis (`home-block-server-cache`); this service reads the same shared entries, fresh;
- the per-caller response headers `responseMeta` adds (`x-update-required` on a non-edge-cached answer
  only, the site-alerts version) and the `next.config.mjs` headers (`X-Frame-Options`) are not sent: the
  gap every Go-served tRPC route has (§9), to be closed once for all of them if wanted. An outdated web
  client's answer, which Node keeps off the edge (`enforceClientVersion` sets `edgeTTL` 0), carries the
  public TTL here, exactly as on the other Go-served tRPC routes, none of which reads the client version
  (`TestHomeBlockOutdatedWebClientAnsweredAsAnyCaller`); the body is the same;
- an `alternateHome` override by a `FEATURE_FLAG_*` env on a Node pod is not read (the flag is public);
  no production deployment sets it as of 2026-12-03;
- `home_block_get_total` and the L1 counters count only the calls Node still answers; the calls served
  here are `feed_go_requests_total{feed_endpoint="home-block",mode="serve",outcome="served"}` (and the
  hand-backs `outcome="fallback"` by reason in `feed_go_fallback_total`), seeded at 0;
- the system-metadata entry's freshness is read at this service's clock: within a clock skew of the
  180 s boundary, Node may refresh where this service answers from the entry (or the reverse, a hand-back);
  the entry is the one Node reads, so the two differ only if a system block's metadata changed in that
  window without a bust. A bust (`bustSystemHomeBlockCaches`, on the system-block writers) sets
  `cachedAt` to 0, which reads as stale here (`home-block-source-stale`) at once.

### 21.5 A user's own Collection block (`FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS`, default off)

Signed-in callers are already served (§21.2): the body does not depend on the viewer and edgeCacheIt
gives them the public TTL. One more shape is answered where the decision can be read from code without
the viewer: a user's own Collection block. getCollectionBlockAudience with `blockUserId` the row's owner
reads the collection (`read`, `userId`) and is `shared`, whoever asks, for a Public collection or an
Unlisted one the block's owner owns; that answer is the shared entry under the public TTL. The
collection is read from the replica (`SELECT "read"::text, "userId" FROM "Collection" WHERE "id" =
$1`). Handed back: `home-block-collection-audience` (the switch off), `home-block-collection-miss` (no
row: Node asks the primary), `home-block-collection-failed`, `home-block-collection-viewer` (any other
audience: Node reads the viewer's permissions, then builds the block for that viewer alone, uncached,
or answers NOT_FOUND).

Not ported, and handed back for every viewer, signed in or not: a `featureFlag` block
(`home-block-gated`: canViewHomeBlock decides it per viewer through Flipt, and the controller keeps the
answer off the edge), an Event block (`home-block-event`: the event's own access), Announcements,
CosmeticShop, a viewer-only Collection, every miss. `TestHomeBlockFlaggedHandedBackForEveryViewer`
pins the first for a signed-in viewer, a moderator, a signed-out caller, a banned session and an API key.

`testdata/golden/home-block-viewer/` (README "home-block-viewer") pins the bodies and headers: a
signed-in caller on an ungated block, and a user's Public and own-Unlisted Collection blocks, the
signed-in ones also with the client's `authed: true`.

## 22. `placement.getRemixGalleryCardSummaries` (tRPC; served only behind `FEED_GO_REMIX_GALLERY_SERVE_CARDS`, default off)

The remix counts, preview thumbnails and spark storylines a surface's feed cards show, for up to 100
host images at once. Its Node CPU is three Kysely statements and their row handling per call, at a
high call rate (most calls come from signed-in sessions, so the port answers them, not only signed-out
callers). It writes nothing: the hosts negative cache and the viewer's hidden-preferences hash are read
only. No shadow: parity is pinned by fixtures the running Node service is checked against (§22.4).

### 22.1 What the Node path does

Router `src/server/routers/placement.router.ts` (`getRemixGalleryCardSummaries`: `publicProcedure`,
input `getRemixGalleryCardSummariesSchema`: `imageIds` 1 to 100 positive integers, `browsingLevel`
defaulting to PG), after `applyDomainFeature` (the raw level stripped of Blocked for a non-moderator,
then clamped to the domain cap, an absent level becoming the cap), then `viewerBrowsingLevel` (SFW on
the green domain). It asks for the spark storylines when `features.storylines && features.remixGallery`
(two Flipt flags), for `{ id, isModerator }` of the session user. `getRemixGalleryCardSummaries`
(`src/server/services/remix-gallery.service.ts`) runs, concurrently:

1. `getRemixEntrySummaries`: `getRemixGalleryHostsWithEntries` (`remix-gallery-hosts.cache.ts`, a
   createCachedObject at `packed:caches:remix-gallery-hosts:<id>`: `{ hostId }` or a notFound marker,
   a miss looked up with `queryHostsWithEntries` and filled with SET NX) narrows the ids to hosts with
   any placement; then one statement over them returns each host's top 4 visible approved entries
   (pinned, then position, then newest) and their total (`count(*) OVER`), under `entryIsVisible`;
2. `getSparkStorylineSummaries` (when asked): the viewer's excluded users (`getViewerExcludedIds`:
   hidden users, then a block either way), then one statement returning each host's newest 4 listed
   storylines with up to 5 chapter-image previews (a jsonb array) and their total.

The answer is `{ [hostId]: { count, entries, storylines? } }`, a host with storylines and no entry
getting `{ count: 0, entries: [] }`. Nothing in the chain changes the cache policy: a signed-out
answer carries the public TTL, a session's none.

### 22.2 What is served, and what is handed back

Served (`internal/remixgallery`, `computeRemixCards`): an unbatched GET whose input is
`{ imageIds, browsingLevel? }` with a numeric level, from a signed-out caller or a signed-in session
that is not a moderator, an API key's user or a banned session. Whether the storylines are listed is
read per viewer from Flipt (`storylines`, then `remix-gallery` only when the first is on), with the
entity id and context Node's flags use (`internal/fliptuser`). The three statements are Node's text
(`sql.go`; the Availability value bound as text and cast twice, the one rewrite) with Node's arguments
in Node's order; a host's entry is read from the shared hosts cache, a miss from the replica with the
lookup's statement (and not cached); the viewer's excluded users from the hidden-preferences hash. The
answer is written in Node's key order (hosts ascending), as superjson, or devalue for a signed-in web
client that reads it (`TRPC_WRITE_DEVALUE`).

| Reason | Why |
|---|---|
| `remix-gallery-cards-off` | the switch is off (nothing is read) |
| `remix-gallery-unconfigured` | no stores wired |
| `method`, `input-envelope` | not a GET; a batch, no input, or an envelope the app's input transformer reads differently |
| `input-invalid`, `input-unknown-key` | outside the schema, or a level the middleware rewrites (a string, a JSON null, past int32); a key zod would strip other than `authed` (the key the web client adds to a signed-in browser's input, ignored) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares (a verified crawler's cap and cache policy are not modelled) |
| `remix-gallery-moderator`, `remix-gallery-api-key`, `remix-gallery-banned` | viewers this port does not answer yet |
| `remix-gallery-flag-unknown` | a storylines flag that could not be read (no `FLIPT_URL`, or a failed read): Node evaluates it, falling back to its static availability when Flipt is down |
| `remix-gallery-hidden-prefs-miss`, `remix-gallery-hidden-prefs-failed` | a signed-in viewer's hidden or blocked users not cached (Node reads the database and fills the hash), or unreadable; read only where Node reads them |
| `remix-gallery-excluded-cap` | more than 30 000 excluded ids, where Node's cap could drop some |
| `remix-gallery-previews` | a previews column that is not the array of `{url, type, nsfwLevel}` the statement builds |
| `remix-gallery-value` | a string holding U+2028 / U+2029 (JSON.stringify writes them otherwise than the writer here) |

### 22.3 Flags and settings

`FEED_GO_REMIX_GALLERY_SERVE_CARDS` (default off): off, the route is the `remix-gallery-cards-off`
fallback before anything else. The two Flipt flags the router reads are read per viewer from
`FLIPT_URL` (cached per viewer, `fliptuser.UserFlag`), so a kill switch flipped in Flipt reaches this
route as it reaches Node. Every env name of this route starts `FEED_GO_REMIX_GALLERY_`. The route shares the serve
slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and
`remix-gallery-cards` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web client's
Go transport (per-procedure flag) or the ingress routes the procedure here; nothing in this change does.

### 22.4 Parity evidence and known divergences

`testdata/golden/remix-gallery/` holds, per fixture, the rows the replica returns, the cache entries,
the statements Node sends (text and arguments) and Node's answer as superjson and devalue bytes, written
by `gen-remix-gallery.mjs`. Its statement text and row assembly are transcriptions, so
`src/server/services/__tests__/remix-gallery-card-summaries.feed-go-golden.test.ts` runs the real
service over the same rows and requires the same statements and bytes; `TestRemixCardsGolden` requires
the same of this route through the public mux. `TestIntegrationCardSummaries` (`-tags integration`)
runs the statements against Postgres over every visibility clause.

Known divergences, each accepted:

- a hosts-cache miss is answered from the replica, and written back only with
  `FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK` (§22.5): off, the entries are filled only by the Node paths
  still reading the cache, so misses (one cheap indexed statement each) grow with the served share;
- the storylines flags are evaluated by the Flipt server, not by Node's in-process engine: the two
  agree on a flag's plain on/off and its segments (both flags are segment-scoped or enabled outright as
  of 2026-12-03); with Flipt down Node falls back to each flag's static availability (mods, granted
  users) where this route hands the request back;
- the gap every Go-served tRPC route has (§9): `responseMeta`'s per-caller headers and the
  `next.config.mjs` headers are not sent, and the client version is not read;
- `feed_go_requests_total{feed_endpoint="remix-gallery-cards"}` counts the calls served here; Node's own
  counters count only the calls it still answers.

### 22.5 The hosts cache's write-back (`FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK`, default off)

On, a hosts-cache miss the lookup answered is written back exactly as createCachedObject's fetch writes it
(`fillIfAbsent: true`): `{ hostId, cachedAt }` for a host the lookup found, `{ hostId, notFound: true,
cachedAt }` for one it did not, packed as msgpackr packs them, `SET NX` with the day's EX (the cache's
ttl; no notFoundTtl, no stale-while-revalidate). Written only for an id Node would write: no key, or a value
that does not decode; never a debounce marker's id (the bust's window, Node's dontCache) or a failed read.
NX keeps a bust's marker or another fill's entry. Best effort: a failed write leaves the miss to the next
read, as in Node. Node's writer stays (every insert and approval busts), so the cache's contract is
unchanged. `testdata/golden/remix-gallery/writes/hosts.json` holds msgpackr's bytes for both shapes
(`TestHostsWriteBack`).

## 23. `model.getResourceSelect` (tRPC; served only behind `FEED_GO_RESOURCE_SELECT_SERVE`, default off)

The generator's resource picker: one page of models-index documents for a tab, filters and a query.
Measured on the trpc pool 2026-12-03 (Pyroscope, one armed hour): 77% of the route's on-CPU time is
under tRPC's response writing, 59% devalue stringify/flatten, because a page carries every hit's whole
document (2,373,305 bytes and 142K JSON nodes for 50 models, measured on a live response). The search
call is Node's; this service writes the answer.

### 23.1 What the Node path does

Router `src/server/routers/model.router.ts` (`getResourceSelect`: `publicProcedure`,
`getResourceSelectSchema`), `getResourceSelectModels` (`src/server/services/resource-select.service.ts`):
`coverageAudience(ctx.user)` (two Flipt flags), then a lookup (`lookupResourceSelectModel`: the pasted
model or version, one hit, the type, base-model, tag and pricing filters dropped) or a tab: `featured`
reads getFeaturedModels, `recent` / `liked` read the viewer's id lists, the default browse (`all` with
no query or filter) pins the official models of the requested types: their ids are kept out of the
search stream on every page, and on the first page their Postgres-built index records are prepended.
`buildFilter` writes the search filter (src/shared/utils/meili-filter.ts); one search on `models_v9`
(`withMeiliResourceSelect`: its own limiter and timeout, no circuit); `transformModelHits` reshapes each
hit (nsfwLevel flags summed, three dates as Dates, tag ids); the answer is `{ items, nextCursor,
coverageNext, member }`.

### 23.2 What is served, and what is handed back

Served (`internal/resourceselect`, `computeResourceSelect`): signed out and signed-in sessions (not an
API key's user or a banned session), the `all`, `official`, `mine` and `liked` tabs, the `recent` tab
on the generator (the history ids the client sends) and lookups, with
generation-coverage-next and loading-open-to-all as production runs them (every viewer a member). The
filter text and the search request are Node's; the hits are read as JSON.parse reads them (JS key order,
numbers as doubles) and written as superjson, or devalue for a signed-in web client that reads it.

| Reason | Why |
|---|---|
| `resource-select-off`, `resource-select-unconfigured` | the switch is off (nothing read); no stores wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | as every tRPC route; also a fractional or negative cursor or limit, a null optional |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the shared gates |
| `resource-select-api-key`, `resource-select-banned` | viewers not answered here |
| `resource-select-coverage` | coverage-next on without loading open to all (membership by tier) |
| `resource-select-tab` | `featured`; `recent` outside the generator (a database read per picker source) |
| `resource-select-bookmarks-missing` | a liked tab whose viewer has no Model bookmark collection (Node creates one: a write) |
| `resource-select-official-pin` | the default browse's first page while an official model of a requested type exists, unless `FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN` is on and Node's record cache answers every such id (§23.6) |
| official-models cache reasons (`official-models-*`) | its read, only where Node reads it (§15.2.2) |
| `resource-select-search` | the search failed or answered something that is not a search response |
| `resource-select-hit`, `resource-select-value` | a hit transformModelHits throws on or reads otherwise (no `tags`, a non-ISO date, ...); a value JSON.parse or the writers here read otherwise (duplicate key, `__proto__`, escaped surrogate, -0, U+2028) |

### 23.3 Flags and settings

`FEED_GO_RESOURCE_SELECT_SERVE` (default off) and, under it, `FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN`
(default off, §23.6). Every env name of this route starts `FEED_GO_RESOURCE_SELECT_`. The search backend is the one `GET /api/v1/models`' text search reads
(SEARCH_HOST, SEARCH_API_KEY), called without the model search's circuit or concurrency slot
(`SearchRaw`): Node runs the picker's call on a limiter of its own (MEILI_RESOURCE_SELECT_CONCURRENCY,
500) with a 10 s timeout and no circuit. Here the serve slots bound the calls in flight and the
client's timeout (at most 2.5 s) and the request budget bound each one. The coverage flags are the existing
mirrors (`FEED_GO_GENERATION_COVERAGE_NEXT`, `FEED_GO_GENERATION_LOADING_OPEN_TO_ALL`).

### 23.4 Parity evidence and known divergences

`testdata/golden/resource-select/` (written by `gen-resource-select.mjs`) holds per fixture the input,
the official-models list, the search request Node sends and the response it reads, and Node's answer as
superjson and devalue bytes. The filter and hit transform there are transcriptions;
`src/server/services/__tests__/resource-select.feed-go-golden.test.ts` runs the real service, through the
real input schema, over the same responses and requires the same request and bytes.
`TestResourceSelectGolden` requires the same of this route.

Known divergences: Node's own limiter
(MEILI_RESOURCE_SELECT_CONCURRENCY) and 10 s timeout are not mirrored: a search slower than this
service's bound is handed back and Node runs it again, so under a slow index the picker's searches can
double;
the per-caller headers every Go-served tRPC route lacks (§9); a searched string holding U+FFFD is
handed back (`input-invalid`): it may be a lone surrogate the JSON decoder replaced, which Node sends on
unchanged.

There is no live parity check: the route has no shadow and is not in `ParityEndpoints`, so once the
switch is on nothing compares Go's bytes with Node's on real index documents (date spellings, unusual
keys, number forms the fixtures do not hold). What stands in for it at the flip is the fallback ledger:
`feed_go_fallback_total{feed_endpoint="resource-select"}` by reason (a hit this port does not model is
`resource-select-hit`, never answered) and the served share against §23.5.
A ramp holds at its first weight until the hit hand-back rate is read.

### 23.5 Share of the calls served

From 97 sampled traces of the route (Tempo, 2026-12-03, about 3 h): 25 liked or recent tabs, all from the
generator (served), 1 featured (handed back), 20 default first pages (`all`, no query or filter), of which
6 asked for Checkpoints (handed back while an official Checkpoint exists) and the rest for LoRA-family or
other types, and every other call a query, filter or later page (served). About 7% of calls are handed
back by shape; the fallback counter by reason measures it after the flip.

### 23.6 The pinned first page (`FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN`, default off)

The default browse's first page leads with the official models of the requested types. Node builds
their records from Postgres (`getModelSearchIndexRecords`: the index document builder, with its showcase
holds, report-listed images and withheld attributes), and since this switch's PR through
`officialPinRecordsCache`: a createCachedObject on `packed:caches:resource-select-official-pin`, per model
id, 60 s, `staleWhileRevalidate` off (the key's EX is the ttl, so a present entry is fresh), filled
with SET NX (`fillIfAbsent`: a fill whose read began before a bust cannot overwrite the bust's 10 s
debounce marker), msgpackr bytes. Node writes it; this service only reads it (`resourceselect.PackedPin`, one pipeline of GETs).

On, the page is served when the cache answers every pinned id: each entry read as fetch reads it
(`jspack.DecodeBigInt`, then `jspack.Wire`): a record (`cachedAt` dropped), or a notFound marker (the id
left out, as Node leaves it). An absent key, a bust's debounce marker, a value filed under another id,
one that does not decode or that Node's writers would write otherwise is
`resource-select-official-pin`, read before the search so a miss costs none; Node then builds the
records and fills the cache. The records go through transformModelHits (`transformHit`, which reads a
record's Dates and undefined members as they are) and the pin's per-request filter (`keepPinned`:
hide-paid pricing, the requested type's base models), and lead the page in the official list's order.

The building, and every privacy rule in it, stays in Node: the cache is the seam. Its cost is
staleness, the operator's call (2026-12-04, "Redis-cached records, 60 s"): a change to an official model
reaches the pin, Node's and this service's alike, up to 60 s later. A takedown (`updateModelById`'s mode
change) and a showcase-hold change (`bustModelGallerySettings`) bust the model's entry
(`bustOfficialPinRecords`, official ids only), and an image block, moderator or CSAM
(`imageBlockSteps`), busts every official entry (`bustAllOfficialPinRecords`: the set is small); both
in `src/server/services/official-pin-bust.ts`, a leaf module so those paths' import cycles do not
grow. For
those the 60 s is a worst case: a read in the bust's 10 s window is built and not cached, and a lagging
replica read after it can still cache a pre-change record for one ttl. The busts fail open (a cache
error leaves the record to the ttl, never fails the takedown, hold or block). With no bust, the ttl
applies: a report-listing that is not a block, an official model unpublished or deleted (still pinned
up to 60 s), and one newly published (its notFound marker keeps it out up to 60 s).

Parity: the two pinned fixtures in `testdata/golden/resource-select/` hold each id's cache bytes (packed
by msgpackr) and Node's answer computed over what `unpack` reads back. The Node test runs the real
service warm (from those bytes: nothing built or written) and cold (its records built, revived without
msgpackr: the same bytes, and the fill writes the fixture's entries with EX 60), and both feed-go golden
tests serve the page from the same bytes.

## 24. `commentv3.getSection` (tRPC; served only behind `FEED_GO_SERVE_COMMENT_SECTION`, default off)

The comment section under an image or a model: one page of comments, their reply trees, the section's
lock and (a model's first page) its counts. Image sections are 57% of the procedure's calls, model
sections 39%, every other entity type under 4%. The read core (`internal/commentv3`, getCommentSection,
countSectionComments, getCommentLock) came first (#11551); this is the route.

### 24.1 What the Node path does

Router `src/server/routers/commentv3.router.ts` (`getSection`: `publicProcedure`,
`getCommentSectionSchema`), `getCommentSectionHandler` (`src/server/controllers/commentv3.controller.ts`):
concurrently, `assertSectionReadable` (the entity's `commentSurfaces` rule: image,
`assertImageVisibleToViewer` with `ownerSeesHeld` for a session and the viewer's `music` flag, then the
owner block check; model, `getModelVisibleToViewer`) and `viewerFor` (`getCommentExcludedUserIds`: the
hidden, blocked-by and blocked caches, `isViewerContentOwner`, `boundExcludedUserIds`); then the page
(image: budget 10, three reply levels, hidden comments folded in; model: budget 8, no reply levels,
hidden comments left out, or only them with `hidden: true`), the lock, and on a model's first page the
counts; then `withAuthors` (`getCosmeticsAndProfilePicturesForUsers` with the showcase hat). The answer is
`{ comments, rootIds, children, nextCursor, locked, counts }`, `counts` undefined on an image and past a
cursor, each comment's `maskedContent` undefined with masking off.

### 24.2 What is served, and what is handed back

Served (`internal/commentv3` Serve, `computeCommentSection`): image and model sections for a signed-in
session that is not a moderator, an API key's user or banned, on an entity the viewer does not own (the
chosen rollout leaves moderator and owner views to Node at first). The image visibility statement is Node's own
text (`visibility.go`, held to the golden); the model read is a plain `SELECT status, "userId", poi`
(Prisma's `findUnique` in Node). The entity's owner is the visibility read's `userId`, the row Node's
`getThreadEntityOwnerId` reads again. Authors come from the image pages' caches
(`hydrate.Sources.CommentAuthors`): the profile picture with imageForViewer's metadata strip, the
equipped cosmetics with a record and not a sidebar background, `{ data, cosmetic: { id, data, type,
source, name } }`. `showcaseHat` is null: outside SHOWCASE_EVENT's window (the last ended 2026-12-01)
Node answers none for anyone; inside it (with five minutes of skew) the request is handed back.
A session's answer is never cacheable, so it carries no TTL.

| Reason | Why |
|---|---|
| `comment-section-off`, `comment-section-unconfigured` | the switch is off (nothing read); no stores wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | as every tRPC route; also a cursor past ASCII |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the shared gates |
| `comment-signed-out`, `comment-api-key`, `comment-banned`, `comment-moderator` | viewers not answered here (signed out is edge-cached in Node; a moderator's visibility branch is not ported) |
| `comment-entity-other`, `comment-entity-id-range` | an entity type other than image and model; an id past int4 |
| `comment-music-flag-unknown` | the viewer's `music` flag unread (no Flipt, or a failed read): the image rule depends on it |
| `comment-mask-*` | the masking filter's flag or lists unread, or a text it does not prove (§18's reasons, prefixed) |
| `comment-image-not-visible`, `comment-owner-blocked`, `comment-model-not-visible` | every visibility failure (Node answers NOT_FOUND) |
| `comment-owner-view` | the viewer owns the image or model (their held image, their draft or poi model): owner views are Node's in this cut |
| `comment-prefs-miss`, `comment-prefs-unread` | the hidden-preferences hash lacks a list (Node fills it from the database) or failed |
| `user-cosmetics-miss` | an author's user-cosmetics entry is not cached (its lookup reads the primary) |
| `comment-showcase-window` | a showcase event may be live |
| `comment-cursor`, `comment-options` | the read core's (§ its package doc): a cursor outside the plain spellings |

`X-Feed-Go-No-Handback` changes none of these.

### 24.3 Flags and settings

`FEED_GO_SERVE_COMMENT_SECTION` (default off). Every env name of this route starts
`FEED_GO_COMMENT_SECTION_` or is that switch. The `music` flag is read per viewer from Flipt (the reader
the image feeds use); the masking filter is the site-search check's (the same lists and
`profanity-managed-list` switch maskProfanityInHtml reads).

### 24.4 Parity evidence and known divergences

`testdata/golden/comment-section-route/cases.json` (written by `gen-comment-section-route.mjs`) runs the
REAL handler for fourteen cases (image and model, music on and off, masking off and on, the viewer's own
content (handed back here), a cursor, every NOT_FOUND shape) over the comment-section seed, recording every statement, the
Prisma reads, the cache entries (packed, as feed-go reads them) and the answer as superjson and devalue.
`src/server/__tests__/feed-go-comment-section-route.test.ts` runs the handler again in the app's tests.
`TestCommentSectionGolden` (internal/server) takes every case through the public route: devalue byte for
byte (object identity included), superjson by value; `TestServeGolden` and `TestImageVisibleStmtIsNodes`
(internal/commentv3) hold the package and the statement; `TestIntegrationSectionVisibility` runs both
visibility reads on Postgres.

Known divergences: superjson's `meta.referentialEqualities` are not written (§9); the per-caller headers
every Go-served tRPC route lacks (§9). The route has no shadow: the fallback ledger by reason is what
reads the flip.

## 25. `placement.getRemixGalleryVisibility` (tRPC; served only behind `FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY`, default off)

Whether an image detail view draws the remix-gallery card, and at what price. Its Node CPU is the
space resolution and its reads (up to twelve statements on the two pools) per call, on every image view.
It writes nothing. No shadow: parity is pinned by fixtures the running Node service is checked against
(§25.4).

### 25.1 What the Node path does

Router `placement.getRemixGalleryVisibility` (`publicProcedure`, input `{ imageId, browsingLevel }`,
the level defaulting to every level), after `applyDomainFeature` and `viewerBrowsingLevel` as for the
cards (§22.1). First the host check, `assertImageMediaVisible` (`image-media-visibility.ts`, #11820):
the image page's rule on the host (`assertImageVisibleToViewer`: one statement on the replica, then the
owner's block on the viewer from the cached blocked-by list) and the media rule
(`viewerCanSeeImageMedia`: no block marker, and a rating within the request's domain cap, or a
post-collection the viewer manages). A host it refuses answers `NOT_FOUND` before anything else is read.
Then `getRemixGalleryVisibility` (`remix-gallery.service.ts`) runs, concurrently:

1. `resolvePlacementSpaceFor` (`placement-space.service.ts`): the host image's owner, post and username
   from the **primary**; the space rows at the image, post and owner levels from the primary; the
   `placement:config` KeyValue row; the owner's score; the owner's subscriptions from the primary
   (`getCapTierViaKysely`: the cap tier, bad-state rows dropped); then the cascade (image over post over
   account for mode, price and free slots separately; settings merged), the caps by score and tier, the
   decline fee and owner share, and, when the space has free slots, the reserved free-slot count (three
   counts, net of waived rows);
2. `galleryHasEntries`: the hosts cache (§22.1), then one EXISTS over the cards' entry predicate;
3. `readHostImage`: the host's rating, minor flag and whether it can show a gallery.

Then, for the owner, the count of listable pending submissions; for any other signed-in viewer, their own
pending submissions with their images. The ceiling a submitter may send (`maxSubmissionLevel`) and the free
slots remaining are shown only to a signed-in viewer who is not the owner, on an open gallery over a
showable host; `acceptedMaxLevel` only to the owner.

### 25.2 What is served, and what is handed back

Served (`internal/remixgallery`, `computeRemixVisibility`): an unbatched GET with
`{ imageId, browsingLevel? }` (integers), from a signed-out caller or a signed-in session that is not a
moderator, an API key's user, a banned session or the host's owner, and has no pending submission to the
host, on a host this port shows the router's host check admits. That check runs first, as in Node: the
visibility statement (Node's text for a viewer whose `music` flag is off, whatever the viewer's flag, so
any row it returns is one Node's returns too) and the viewer's blocked-by list (the same hash
`internal/modelfeed` reads), then the owner, block and cap rules; only a host it admits reaches the
service reads. Every host it cannot show is admitted is handed back, and Node answers it (its
`NOT_FOUND`, or the gallery for the shapes not modelled: a song the viewer's flag shows, a capped host in
a post-collection the viewer manages). The statements are Node's text with Node's arguments, each on
Node's pool: the target, space and
subscription reads on the primary (`DATABASE_URL`, the pool `FEED_GO_CACHE_WRITEBACK`'s primary lookups
use, opened when this switch is on), the rest on the replica. The reserved count is read only where it is
shown; Node reads it for every caller whenever the space has free slots.

| Reason | Why |
|---|---|
| `remix-gallery-visibility-off` | the switch is off (nothing is read) |
| `remix-gallery-unconfigured` | no stores wired, or no primary |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | as §22.2; also an id past int4 (Node's primary read fails on it) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `remix-gallery-moderator`, `remix-gallery-api-key`, `remix-gallery-banned` | viewers this port does not answer yet |
| `remix-visibility-host-not-visible` | the router's host check, as far as this port shows it: no row from the visibility statement (unpublished, unscanned, held, Private to another user, blocked, owner-only, a song, ...), the host's owner blocked the viewer, a block marker, or a rating outside the request's domain cap (PG signed out, PG/PG-13 signed in on green, PG for a request with no Host) |
| `remix-visibility-prefs-miss`, `remix-visibility-prefs-unread` | a signed-in viewer's blocked-by list is not cached (Node reads the database and fills it), or could not be read |
| `remix-visibility-owner` | the host's owner (known from the host check's row): the pending count and accepted ceiling are not modelled |
| `remix-visibility-viewer-pending` | a viewer with a pending submission to the host: the rows (dates, queue images) are not modelled |
| `remix-visibility-no-image` | a host the primary does not hold (Node refuses it) |
| `remix-visibility-product-metadata` | an owner subscription whose product metadata this port cannot say the schema accepts (Node's parse throws on a refusal) |
| `remix-visibility-tier` | an owner in good standing on a subscription, where the price or free slots would differ by cap tier: Node reads the tier from the product metadata under `TIER_METADATA_KEY`, a deployment setting this service has not verified, so it reads no tier and serves only an answer every tier gives |
| `remix-visibility-settings` | a space's settings carrying `__proto__` (Object.assign would set the merged object's prototype) |
| `remix-gallery-value` | an owner username holding U+2028 / U+2029 |

### 25.3 Flags and settings

`FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY` (default off; on, it needs `DATABASE_URL`). The route shares the
serve slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and
`remix-gallery-visibility` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web
client's Go transport or the ingress routes the procedure here; nothing in this change does.

### 25.4 Parity evidence and known divergences

`testdata/golden/remix-visibility/` (written by `gen-remix-visibility.mjs`) holds per fixture the rows
each pool returns, the hosts cache entry, the statements Node sends (text, arguments and pool) and Node's
answer as superjson and devalue bytes. The statements and the value are transcriptions;
`src/server/services/__tests__/remix-gallery-visibility.feed-go-golden.test.ts` calls the real procedure
through a placement-router caller (the middleware, the host check and the service) over the same rows
and blocked-by lists, and requires the same statements, pools and bytes, or the `NOT_FOUND` it throws;
`TestRemixVisibilityGolden` requires the same of this route, the reserved counts Node reads and shows to
nobody excepted, and for the fixtures Node answers otherwise (a refused host, the owner, a moderator) the
fixture's hand-back reason after the statements this route sends for it.

Served answers are also replayed to the Node app by the serve-side parity sampler (§7.2,
`FEED_GO_SERVE_PARITY_SAMPLE_RATE`): the body is compared as `shadow.Compare` compares it (a differing
answer is `fields`), and a replay Node answers with its `NOT_FOUND` is counted apart as
`node_not_found` (`feed_go_serve_parity_total` and `feed_go_shadow_compare_total{source="serve-parity"}`):
a host the router's check refuses that this route served. It is the evidence the transport flag's ramp
reads: hold while any `node_not_found` or `fields` is counted.

Known divergences, each accepted:

- the product metadata is checked conservatively, not by zod: coerced numbers are accepted as a number,
  null or a plain decimal string, boolean strings only as `true` / `false`; anything else is handed back;
- no cap tier is read (`remix-visibility-tier` above): an owner without a good-standing subscription is
  the free tier, as in Node whatever the key; for any other owner the price and free slots are computed
  under every tier and served only when they agree;
- a failed `placement:config` read is handed back where Node reads it as every default;
- the primary reads share the primary pool the write-back lookups use (`FEED_GO_PRIMARY_MAX_CONNS`,
  default 4 per pod, under the login's own connection limit): a wait for a connection counts against the
  request budget, and a request that runs out of it is handed back. Size the pool from
  `feed_go_db_pool_*{pool="primary"}` before the switch serves real traffic: acquired conns against
  `max_conns`, and empty acquires beyond `new_conns` (a connection build is an empty acquire too, and the
  pool rebuilds after its idle timeout);
- the gap every Go-served tRPC route has (§9).

## 26. `user.getCreator` (tRPC; served only behind `FEED_GO_SERVE_USER_CREATOR`, default off)

The creator card: the header's own card for every signed-in page, CreatorCard and the hover card. Its
Node CPU is payload handling, not a build: the id lookup is answered from a per-user Redis entry, and
the cost is unpacking it and serializing the answer (on 2026-12-03 about 2% of the tRPC pool's CPU, ~51
calls/s, ~1.1 ms CPU per call). So this port answers exactly that entry's hit, for signed-in sessions,
and hands everything else back. It writes nothing. No shadow: parity is pinned by goldens the real
handler writes from the entry its own lookup wrote (§26.4).

### 26.1 What the Node path does

Router `src/server/routers/user.router.ts` (`getCreator`: `publicProcedure`, input
`getUserByUsernameSchema`, `{ username?, id?, leaderboardId? }`), `edgeCacheIt({ ttl: CacheTTL.sm, tags:
user-creator-<id> and user-creator-<username> })` → `getUserCreatorHandler`
(`src/server/controllers/user.controller.ts`):

1. the username is lowercased; neither an id nor a username is BAD_REQUEST; the system user (id -1 or
   its username) is `null`, before anything is read;
2. `getUserCreator` (`src/server/services/user.service.ts`): an id with no username is read from
   `userCreatorCache` (`src/server/services/user-creator.service.ts`, `packed:caches:user-creator:<id>`:
   createCachedObject, idKey `id`, ttl 60 s, no stale-while-revalidate, no negative entries, no
   compression, no L1); any other shape, and a miss, runs `fetchUserCreator` (two Kysely statements on
   one replica connection, `readUserCreatorViaKysely`); a miss is written back as `{ ...record,
   cachedAt }`, except inside a bust's debounce window. `leaderboardId` is destructured and never read;
3. the answer is `{ ...record, showcaseHat }`, `showcaseHat` from `getShowcaseHatForUser` (null outside
   the showcase window, before anything is read);
4. no record is NOT_FOUND; for a caller who is not a moderator, `excludeFromLeaderboards` and
   `excludeFromEventPoints` are then assigned `false`.

`edgeCacheIt` then gives the answer, signed in or not (the client adds `authed: true` to a signed-in
browser's input, so its URL is its own), the public TTL, and files the URL under the tags in Redis
(`recordTaggedUrl`) so a profile write (`bustUserCreator`) can purge it.

### 26.2 What is served, and what is handed back

Served (`internal/usercreator`, `computeUserCreator`): an unbatched GET whose input is `{ id }` (with the
client's `authed` and a string `leaderboardId` accepted and ignored), `id` the system user's or a
positive int4, from a signed-in session that is not a moderator, an API key's user or banned, outside
the showcase window (`commentv3.ShowcaseMayBeLive`, five minutes of clock skew either side). The system
user is `null`. Any other id is one GET of the entry; a record is answered in its own key order with
`cachedAt` removed, `showcaseHat: null` assigned, then the two masked fields assigned `false` (each in
place when the record holds it, else appended, as JS assignment does), written as devalue for a
signed-in web client that reads it, else superjson, with the private Cache-Control (§26.4).

| Reason | Why |
|---|---|
| `user-creator-off` | the switch is off (nothing is read) |
| `user-creator-unconfigured` | no cache cluster wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400; a key zod strips other than `authed` |
| `user-creator-username` | a `username` key: Node reads the database for it, uncached |
| `user-creator-no-id`, `user-creator-id` | no id (the handler's BAD_REQUEST); an id that is neither -1 nor a positive int4 (0 is BAD_REQUEST; a fraction or a larger id is a key this port does not spell as Node does) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `user-creator-signed-out` | Node's answer is edge-cached for everyone signed out, and the client sends signed-out browsers to `/api/trpc` |
| `user-creator-moderator` | a moderator sees both masked fields as they are |
| `user-creator-banned`, `user-creator-api-key` | viewers this port does not answer yet |
| `user-creator-showcase-window` | the showcase hat may be live; its read is not ported |
| `user-creator-cache-miss`, `user-creator-cache-failed` | Node looks the card up (and writes it); a failed read fails open to the lookup |
| `user-creator-cache-debounce`, `user-creator-cache-not-found` | a bust's marker (Node looks it up and writes nothing); a negative marker (never written by this cache; Node answers NOT_FOUND) |
| `user-creator-cache-decode`, `user-creator-cache-id` | not a msgpack object; a record whose `id` is not the one it is filed under (Node reads it as a miss) |
| `user-creator-value` | a value superjson writes otherwise than the writer here (`jspack.Wire`) |

The owner of the card is served like any viewer: the entry is shared by every viewer, and the handler
has no owner branch (the golden's `own` case pins it).

### 26.3 Flags and settings

`FEED_GO_SERVE_USER_CREATOR` (default off). Off, the route is the `user-creator-off` fallback before
anything else. It shares the serve slots, `FEED_GO_FALLBACK_URL` and the request budget with the other
public routes, and `user-creator` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web
client's Go transport (Flipt `feed-go-transport-user-creator`) and an exact-path edge route send
`/api/trpc-go/user.getCreator` here; nothing in this change does.

### 26.4 Parity evidence and known divergences

`testdata/golden/user-creator/cases.json` (README "user-creator") holds, per case, the creator read's
statements and rows, the entry Node's own lookup wrote (msgpackr bytes) and Node's answer to the next
request, which reads that entry, as superjson and devalue: a full card (picture, links, stats past 2^32,
rank, cosmetics with an integer-like data key, both masked fields set), a banned and memorialized user
without a picture or stats, a held picture, the card's owner, a `leaderboardId`, an entry without
`excludeFromEventPoints`, the system user, and the moderator and username cases this port hands back.
`src/server/__tests__/feed-go-user-creator.test.ts` runs the real handler through the real cache builder
over the same rows and bytes; `TestUserCreatorGolden` requires the same bytes of this route, and
`TestUserCreatorGoldenHandBacks` the hand-backs.

Known divergences, none in the body, each accepted:

- **Cache headers.** Node answers with edgeCacheIt's public TTL and files the URL under its
  `user-creator-*` tags; this route answers with the private Cache-Control and no Cache-Tag, because it
  writes no tagged-URL record, and an answer the edge kept without one could not be purged by a profile
  write. So the edge does not keep an answer served here: a repeat of the same URL reaches this service
  instead of the edge, and a card served here is never stale after a purge. Being uncacheable, the answer
  is devalue for a web client that reads it, where Node's cacheable answer is superjson; the client reads
  both;
- **Hand-backs are made private too.** A request reaches this service only on the Go transport's
  `/api/trpc-go/user.getCreator`, which the ingress rewrites to `/api/trpc/` before it arrives. Handed back,
  Node files the `/api/trpc/` URL under the tags while the edge keeps the `/api/trpc-go/` one, so a profile
  write's purge would never reach it. So every hand-back on this route (the switch off included) is
  written with the private Cache-Control and no Cache-Tag, Node's body unchanged
  (`privateHandBackEndpoints`, `TestUserCreatorHandBackIsPrivate`). The other Go-transport procedures use
  no tags, so their hand-backs keep Node's headers;
- the per-caller headers `responseMeta` adds and the `next.config.mjs` headers: the gap every Go-served
  tRPC route has (§9);
- the Node cache's hit and miss counters and the edge-cache records count only the calls Node still answers;
  the calls served here are `feed_go_requests_total{feed_endpoint="user-creator",mode="serve",outcome="served"}`.

### 26.5 A page's prefetch: the SSR serve endpoint (`FEED_GO_USER_CREATOR_SERVE_SSR`, default off)

The model page's getServerSideProps prefetches the creator card in-process (`ssg.user.getCreator`, input
`{ id }`), so its calls never reach the public route. `POST /internal/serve/user.getCreator` on the
internal listener answers them as §14.12 answers `image.getInfinite`'s: the same body (the raw `input`
and the forwarded headers), a 200 with `X-Feed-Go-Served: go` and the superjson envelope on a served
answer, a 204 with `X-Feed-Go-Served: node` and the reason otherwise; nothing is proxied, a serve slot is
taken from the shared pool and the request budget applies. The compute is the public route's
(`computeUserCreatorFor`), with two differences, each because no edge cache stands behind an in-process
call: a signed-out page is served, and a verified crawler is served. Node's answer to both is the entry
with the moderator-only fields masked, exactly the signed-in non-moderator's: the handler has no viewer
branch but the moderator's (the golden's `signed-out` case, generated by the real handler with no
session, records it). A moderator, a banned session, an API credential and every hand-back of §26.2 but
`user-creator-signed-out` and `verified-bot` are handed back as there.

Two gates, both default off: the app's Flipt flag `feed-go-ssr-prefetch-user-creator` (per request
entity: the user id or an anonymous bucket; off, the page runs Node's resolver without asking) and this
service's `FEED_GO_USER_CREATOR_SERVE_SSR` (off, every request is `user-creator-ssr-off`, before anything
is read or a slot taken). `FEED_GO_SERVE_USER_CREATOR` is the public route's alone and opens nothing
here. The app counts each prefetch on `civitai_app_feed_go_ssr_prefetch_total{procedure="user.getCreator"}`
by outcome and reason; this service counts it under `mode="ssr"` on `feed_go_requests_total` and
`feed_go_fallback_total` (`feed_endpoint="user-creator"`). Rollback: the app's flag off, or this switch.

Parity: `TestUserCreatorSSRGolden` requires the envelope of the golden's superjson body, byte for byte,
for every case but the two hand-backs (`TestUserCreatorSSRGoldenHandBacks`, which also requires every
case to be `user-creator-ssr-off` with the switch off and the cache unread), with and without the
crawler header. The page seeds a served answer through the helper's own `queryOptions` and
`prefetchQuery` (`src/server/trpc/feed-go-ssr-prefetch.ts`, `prefetchQuery`), so its query key and
dehydrated state are Node's (`feed-go-ssr-prefetch-query.test.ts`). A served `null` (the system user) is
read by the page as no answer and runs Node's resolver.

Known divergences: none in the body. An entry Node would read as a miss is handed back, so a served
answer is never older than Node's own read of the same entry (60 s, no stale-while-revalidate).

## 27. `hiddenPreferences.getHidden` (tRPC; the SSR serve endpoint only, behind `FEED_GO_HIDDEN_PREFS_SERVE_SSR`, default off)

A viewer's hidden tags, images, models, 3D models and users and the users blocked either way, which
nine pages' getServerSideProps prefetch in-process (`ssg.hiddenPreferences.getHidden.prefetch()`: the
model page in both trial arms, its reviews page, the image, post, article, bounty, bounty entry, review
and collection pages, plus the image page-data endpoint): about 80 calls/s on the SSR pool at the 2026-12-04 peak, about one per page
render. There is no public route: the web client's own calls stay on Node.

### 27.1 What the Node path does

Router `src/server/routers/hidden-preferences.router.ts` (`getHidden`: `publicProcedure`, no input,
`noEdgeCache`), `getAllHiddenForUser({ userId: ctx.user?.id, compact: !!ctx.features?.hiddenPrefsCompact })`
(`src/server/services/user-preferences.service.ts`): `getAllHiddenForUsersCached` reads, guarded and in
parallel, the viewer's hidden-preferences hash (`packed:user:<id>:hidden-prefs`, one field per
preference cache; `-1`, the civitai account's, signed out) with HGETALL and the moderated-tags list
(`packed:system:moderated_tags`) with GET. A field the hash does not hold (or that does not unpack) is
read from the database and written back; an unreadable hash reads every preference from the database; a
missing moderated list is rebuilt (`getModeratedTags`). Then the answer is assembled:
`hiddenImages` (explicit ids as `{ id, hidden: true }`, then the implicit `{ id, tagId }` entries),
`hiddenModels`, `hiddenModel3Ds` (ids as `{ id, hidden: true }`), `hiddenUsers` (`{ ...u, hidden: true }`),
`hiddenTags` (`{ ...t, hidden: true }`, then the moderated tags as they are), `blockedUsers`,
`blockedByUsers` (`{ ...u, hidden: true }`); with the `hidden-prefs-compact` flag on, the compact shape.
No moderator branch.

### 27.2 What is served, and what is handed back

Served (`internal/hiddenprefs`, `computeHiddenPrefs`): a page's prefetch with no input, for a signed-out
viewer (the `-1` hash; a verified crawler likewise: the answer depends on the user id alone) or a
signed-in session that is not an API key's user or banned, moderators included, when the hash holds
all eight fields and the moderated list is there. It writes nothing and reads no flag: the wire shape
is named by the app (`x-feed-go-ssr-hidden-prefs-shape: compact | legacy`, written by the app from the
request's own `hiddenPrefsCompact` feature, the `features` object the procedure's context reads, never
forwarded from the page request).

- `legacy`: the answer of §27.1.
- `compact`: toCompactHiddenPreferences (`src/shared/hidden-preferences/compact.ts`) of it:
  `__v: 2`, `hiddenTags`, `hiddenUsers`, `hiddenModels` and `hiddenModel3Ds` as their cached ids,
  `hiddenImages` (the explicit ids, then the `id` of each implicit entry whose `tagId` is null or
  absent, since the split is `img.tagId != null`), `hiddenImagesImplicit` (the implicit entries with a
  non-null `tagId`, `0` included), `blockedUsers`, `blockedByUsers`.

The answer is the viewer's own lists, so the viewer is decided twice and must agree: the app sends its
page's viewer beside the forwarded headers (`x-feed-go-ssr-viewer`, written by the app, never forwarded
from the page request), and a request whose session this service resolves to anyone else, signed out
included, is handed back (`hidden-prefs-viewer`). A session Node accepts and this service does not
therefore never receives the signed-out (`-1`) lists.

| Reason | Why |
|---|---|
| `hidden-prefs-ssr-off`, `hidden-prefs-unconfigured` | the switch is off (nothing read); no cache wired |
| `method`, `hidden-prefs-input` | not the synthetic GET; an input or a batch (the procedure takes none) |
| `hidden-prefs-banned`, `hidden-prefs-api-key` | viewers not answered here |
| `hidden-prefs-wire-shape` | the shape header absent, or neither `compact` nor `legacy` |
| `hidden-prefs-viewer` | the page's own viewer (`x-feed-go-ssr-viewer`: its session's user id, or `anon`) is absent or is not the viewer resolved here from the forwarded session |
| `hidden-prefs-hash-failed` | the HGETALL failed (Node reads the database) |
| `hidden-prefs-field-miss` | a field absent, empty, null or not unpacking (Node reads the database and writes it back) |
| `hidden-prefs-moderated-miss` | the moderated list absent, unreadable or not unpacking (Node rebuilds it) |
| `hidden-prefs-shape` | a field or the list that is not an array, a user or tag entry that is not an object, or (compact) an implicit entry that is not an object |
| `hidden-prefs-value` | a value superjson writes otherwise than the writer here (`jspack.Wire`) |

### 27.3 Flags and settings

Two gates, both default off: the app's Flipt flag `feed-go-ssr-prefetch-hidden-prefs` (per request
entity) and this service's `FEED_GO_HIDDEN_PREFS_SERVE_SSR`. Every env name of this route starts
`FEED_GO_HIDDEN_PREFS_`. The endpoint takes a serve slot from the
shared pool (`feed_go_serve_in_flight{feed_endpoint="hidden-prefs"}`) and runs under the request budget.
The app counts each prefetch on `civitai_app_feed_go_ssr_prefetch_total{procedure="hiddenPreferences.getHidden"}`;
this service under `mode="ssr"` on `feed_go_requests_total` and `feed_go_fallback_total`. Rollback: the
app's flag off, or this switch.

### 27.4 Parity evidence and known divergences

`testdata/golden/hidden-prefs/cases.json` (written by `gen-hidden-prefs.mjs`) runs the REAL
`getAllHiddenForUser`, with the cache cluster and the database replaced by in-memory stores of the
case's bytes, for seven specs, each in both wire shapes (`<spec>/compact`: the router's `compact: true`,
so toCompactHiddenPreferences runs): signed out, a full signed-in viewer, a moderator, nothing hidden,
an entry already holding `hidden`, implicit entries whose `tagId` is `0`, null or absent, and a field
missing (handed back here in both shapes; it records Node's database read and write-back).
`TestHiddenPrefsSSRGolden` requires the envelope inside Node's superjson body, byte for byte, for all
twelve served cases, from the same bytes, with and without the crawler header; `feed-go-ssr-prefetch-query.test.ts`
pins that the app names the shape from its own features; `TestHiddenPrefsSSRGoldenHandBacks` and
`TestHiddenPrefsSSRHandBacks` the named hand-backs.

Known divergences: none in the body. Node's cache-health counters and spans count only the calls it
still answers. The answer is as fresh as the hash Node itself reads: every write path drops the field it
changes (`refreshCache`), and a dropped field is a hand-back here, so a page never sees an answer Node
would have rebuilt.


## 28. `model.getActiveSales` (tRPC; served only behind `FEED_GO_SERVE_ACTIVE_SALES`, default off)

The sale badge on model cards: one batched call per page of cards, keyed by the model ids on screen. Its
Node CPU is the per-id cache read (one packed GET and unpack per id) and the answer's serialization,
plus the lookup for the ids the cache does not answer (on 2026-12-03 about 1.9% of the tRPC pool's CPU,
~65 calls/s, ~0.8 ms CPU per call). About one id in six is a cache miss (`civitai_app_cache_miss_total`
against `civitai_app_cache_hit_total` for the cache, 2026-12-04), so a port that handed every call with a
miss back would serve almost none: this one looks the misses up itself. It writes nothing. No shadow:
parity is pinned by fixtures the running Node service is checked against (§28.4).

### 28.1 What the Node path does

Router `model.getActiveSales` (`publicProcedure`, `.meta({ requiredScope: ModelsRead })`, input
`getActiveSalesSchema`, `{ ids: number[] }` of at most `MODEL_SALE_IDS_PER_QUERY` = 500 finite numbers) →
`getActiveSalesForModels(ids)` (`src/server/services/paid-access.service.ts`):

1. no ids is `{}`, before anything is read;
2. `modelSaleCache().fetch(ids)`: a createCachedObject over `packed:caches:paid-access:ModelSales:v2:<id>`
   (idKey `modelId`, ttl 60 s, notFound markers for 600 s, no stale-while-revalidate, no L1, no
   compression). Each distinct id's entry is read; a `{ notFound: true }` marker is a model without
   sales; no key, or a `{ debounce: true }` marker, is a miss, looked up with `querySalesForModels` (one
   `$queryRaw` on the replica: the sale rows of the misses' published versions under a permanent
   PaidAccess gate, the sale's author owning the model, not ended and not cancelled at the statement's
   `new Date()`, ordered by model and end) and written back (outside a bust's window). The rows become
   per model the list of sale windows `{ saleId, startsAtMs, endsAtMs, discountType, discountAmount,
   anchorPrice }`, a sale met again (one row per covered version) keeping the dearest
   `saleAnchorPrice(terms)` (gatePrices' download and generation prices, the larger). Entries are keyed
   by their own `modelId`;
3. per model, every window started by now and not yet ended, the deepest by `saleDiscountFor` at its
   anchor price (a percent floored, held within [0, price]); a sale taking nothing off badges nothing;
   the first of equals wins. The answer is `{ [modelId]: { endsAt: Date, discountType, discountAmount } }`,
   model ids ascending (JS integer-key order).

Nothing reads the viewer. createContext's cache policy applies (nothing in the chain changes it).

### 28.2 What is served, and what is handed back

Served (`internal/activesales`, `computeActiveSales`): an unbatched GET with `{ ids }` (the client's
`authed` accepted and ignored), each id a positive int4, from a signed-in session that is not an API
key's user or banned; a moderator gets the answer everyone gets. The entries are read in one pipeline;
the misses (no key, a debounce marker, an unreadable value, a failed read: Node's degraded fetch looks
those up too) are looked up with Node's statement text and arguments on the replica, in the ids' order,
and **not written back**. The answer is computed at the request's instant (`clock.Now`), which is also
the statement's `now`.

| Reason | Why |
|---|---|
| `active-sales-off` | the switch is off (nothing is read) |
| `active-sales-unconfigured` | no cache reader, replica or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400 (no `ids`, not an array, more than 500, an element that is not a finite number); a key zod strips other than `authed` |
| `active-sales-id` | an id that is not a positive int4 (Node spells a key and binds a parameter from any finite number; not modelled) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `active-sales-signed-out` | createContext gives Node's signed-out answer the public TTL, and the client sends signed-out browsers to `/api/trpc` |
| `active-sales-banned`, `active-sales-api-key` | a banned session's context and an API key's scope check are not modelled |
| `active-sales-cache-id` | an entry whose `modelId` is not the id it is filed under (Node keys entries by `modelId`) |
| `active-sales-cache-value` | an entry's `sales` not a list of windows with finite numbers and a string `discountType` |
| `active-sales-terms` | a looked-up row's terms gatePrices reads otherwise: a truthy `generation` that is not an object (Node's `in` throws), a `price` present and neither null nor a finite number (Math.max coerces it) |
| `active-sales-value` | an end that is not an integer millisecond, a `discountType` superjson writes otherwise than the writer here |

A failed lookup is an error (`error` hand-back), as Node's is a 500.

### 28.3 Flags and settings

`FEED_GO_SERVE_ACTIVE_SALES` (default off). Every env name of this route starts `FEED_GO_ACTIVE_SALES_`
or is that switch (the deletion clock's `active-sales` label). The route shares the serve slots,
`FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and `active-sales` is a
`FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web client's Go transport (Flipt
`feed-go-transport-active-sales`) and an exact-path edge route send `/api/trpc-go/model.getActiveSales`
here; nothing in this change does.

### 28.4 Parity evidence and known divergences

`testdata/golden/active-sales/` (written by `gen-active-sales.mjs`) holds per fixture the instant, the
cache entries (packed as Node writes them), the lookup statement (text, arguments, rows) and Node's
answer as superjson and devalue: every id cached (a duplicate, ids out of order, a notFound marker, a
window not started, one ending exactly now, a percent and a fixed sale compared at the price), misses
looked up (a debounce marker, two versions under one sale), gatePrices' shapes (a free generation
grant, a generation price alone, no price, a fixed amount above the price, a floored percent, a null
download price), equal discounts, and no ids.
`src/server/services/__tests__/active-sales.feed-go-golden.test.ts` runs the real service over the same
entries and rows at the same instant and requires the same statement and bytes; `TestActiveSalesGolden`
requires the same of this route (for a viewer and a moderator); `TestIntegrationLookup` runs the
statement on Postgres.

Known divergences, each accepted:

- **No write-back.** A miss served here is looked up and not cached, so with Node answering none of
  these calls the cache would empty within ten minutes and every call would send the lookup (one
  statement per call over its misses; its execution time is flat in the id count, src/server/schema/
  model-sale.schema.ts). While Node still answers part of the traffic its fills keep the shared entries
  warm. Read the replica's statement rate before the switch serves most of the traffic; a write-back
  (Node's `{ ...entry, cachedAt }` EX 60 and the notFound marker EX 600 NX) is its own switch when needed;
- an id with an unreadable entry, or every id after a failed read, is looked up alone here, where Node's
  degraded fetch looks up every id of the call (the same rows either way, unless the cache is stale);
- a sale's edge: the answer is computed at this service's instant, Node's at its own, so a request within
  clock skew of a sale's start or end can differ;
- superjson's `meta.referentialEqualities` and the per-caller headers every Go-served tRPC route lacks
  (§9). The route has no shadow: the fallback ledger by reason is what reads the flip.

## 29. `storyline.getForPosts` (tRPC; served only behind `FEED_GO_SERVE_STORYLINE_POSTS`, default off)

The storyline pill on post cards, the post page's chapter card and image detail's text slides: which of a
page of posts are chapters of a storyline the viewer may open. Most calls come from image feeds:
`ImagesProvider` wraps every feed in `StorylineBatchProvider`, which asks for each loaded page's post
ids in chunks of up to `STORYLINE_POSTS_CHUNK` = 100 (mostly other users' posts), with the viewer's
browsing level. The rest are one post per call (`useStorylineForPost`: the entry chip, the post page,
image detail) and 100-post chunks of the viewer's own posts when continuing a storyline. On the 2026-12-03 tRPC Pyroscope ranking it was 1.70% of the pool's
active-JS CPU (~103 calls/s, ~0.45 ms CPU per call); on 2026-12-04 (one hour,
`civitai_app_trpc_caller_calls_total`) 87 calls/s, 76 of them from sessions and 11 signed out. Its Node
CPU is the tRPC chain, the flag reads, the chapter statements (one when no post is a chapter, four
otherwise, plus the participation statement when a chapter 1 hides its storyline), the row handling,
and the viewer's excluded-users read, which Node runs on every call whether a chapter needs it or not. It
writes nothing. No shadow: parity is pinned by fixtures the running Node service is checked against
(§29.4).

### 29.1 What the Node path does

Router `storyline.getForPosts` (`storylineReadProcedure` = `publicProcedure` +
`isFlagProtected('storylines')`, FORBIDDEN when the flag is off; input `getStorylinesForPostsSchema`:
`postIds` up to `STORYLINE_FOR_POSTS_MAX` = 100 positive integers, `browsingLevel` an optional integer
of at least 0). `applyDomainFeature` strips Blocked from a non-moderator's raw level and clamps it to
the domain cap (signed in where mature content is not viewable: PG/PG13, an absent level becoming the
cap); `storylineReaderLevel` gives a signed-in caller who sent none their saved level
(`getRequestBrowsingLevel`), clamps again and holds the green domain to SFW.
`getStorylinesForPosts` (`src/server/services/storyline.service.ts`):

1. no ids is `{}`, before anything is read;
2. concurrently, the chapters (`isFlipt('kysely-hot-reads-8')`: on, `readStorylineChaptersForPostsViaKysely`,
   `src/server/services/hot-reads-8.reads.ts`: the chapters of the posts, then the storylines with their
   owners alongside their chapter 1s, then every post those chapters name with its author; off, the
   Prisma `findMany` twin, whose value `hot-reads-8.kysely-parity.test.ts` pins to the Kysely one) and `getViewerExcludedIds` (the hidden users, and a block either way, bounded
   to `MAX_EXCLUDED_USER_IDS`, from the viewer's hidden-preferences hash, filled from the database on a
   miss);
3. `getParticipatingStorylineIds`: for the storylines the viewer does not own whose chapter 1 hides them
   (`getStorylineRootHiddenReason`: removed, unpublished, unrated), one `$queryRaw` naming those the viewer
   is an accepted collaborator of or wrote a standing chapter in;
4. per chapter with its post: left out when removed (`isStorylineChapterRemoved`), when its storyline is
   hidden (`isStorylineHidden`: no chapter 1, taken down, its owner banned, deleted, blocked or hidden,
   or chapter 1 hiding it from a non-participant), when the story is outside the level
   (`isStorylineOutsideLevel`: chapter 1's level, else the ceiling, raised to the title's rating), and,
   unless the viewer wrote the post, when the post is unrated, outside the level or above the storyline's
   ceiling (`storylineLevelAllowed` against `storylineCeiling`). The owner and a moderator skip the
   storyline checks; a moderator also sees removed chapters.

The answer is `{ [postId]: { chapterId, depth, storylineId, title } }`, post ids ascending (JS
integer-key order). createContext's cache policy applies (nothing in the chain changes it).

### 29.2 What is served, and what is handed back

Served (`internal/storylineposts`, `computeStorylinePosts`): an unbatched GET with `{ postIds,
browsingLevel? }` from a signed-in session that is not a moderator, an API key's user or banned, for
whom the `storylines` flag is on (read per viewer from Flipt with the entity id and context Node's flags
use, `fliptuser`, as §22 reads it). The level is the router's (`storylineposts.ReaderLevel`). The four
Kysely statements and the participation statement are Node's text and arguments, on the replica. They
are sent whichever chapter reader Node uses (`kysely-hot-reads-8` is not read here): the two readers
return the same value (`StorylineChapter.postId` is unique, chapter 1 is unique per storyline, and
`hot-reads-8.kysely-parity.test.ts` pins the Kysely twin to Prisma's payload against a real database),
so only the statement text differs, never the answer, and a gate on the flag would hand back every call
once the flag is retired (a key Flipt no longer has reads off). The viewer's hidden and blocked users
are read from the hidden-preferences hash only when a chapter's answer depends on them (a chapter with
its post, not removed, in a storyline the viewer does not own). A call naming no chapter is one
statement and no cache read, but feed calls carry up to 100 posts of a page, so how many name a chapter
is not known (§29.4). The answer is written in Node's key order, as superjson, or
devalue for a web client that reads it. Chapter 1's publication is judged at the request's instant
(`clock.Now`).

| Reason | Why |
|---|---|
| `storyline-posts-off` | the switch is off (nothing is read) |
| `storyline-posts-unconfigured` | no deps, replica or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; outside the schema, or a level the middleware rewrites (a string, a JSON null, past int32); a key zod strips other than `authed` |
| `storyline-posts-id` | a post id past int4 (Node binds it and Postgres refuses it: a 500, not modelled) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `storyline-posts-signed-out` | the client sends signed-out browsers to `/api/trpc`; not modelled |
| `storyline-posts-banned`, `storyline-posts-api-key`, `storyline-posts-moderator` | viewers this port does not answer (a moderator's view skips the checks above and keeps Blocked) |
| `storyline-posts-flag-off` | `storylines` off for the viewer: Node's FORBIDDEN, not written here |
| `storyline-posts-flag-unknown` | the flag could not be read (no `FLIPT_URL`, a failed read): Node falls back to its static availability |
| `storyline-posts-level-prefs-unread` | no level sent where nothing caps it, and the session's saved level holds a value of another kind |
| `storyline-posts-hidden-prefs-miss`, `storyline-posts-hidden-prefs-failed` | the viewer's hidden or blocked users not cached (Node reads the database and fills the hash; never done here), or unreadable; only where the answer depends on them |
| `storyline-posts-excluded-cap` | more than 30 000 distinct blocked ids, where Node's cap could drop some |
| `storyline-posts-value` | a title holding U+2028 / U+2029 or invalid UTF-8 |

A failed statement is an error (`error` hand-back), as Node's is a 500.

### 29.3 Flags and settings

`FEED_GO_SERVE_STORYLINE_POSTS` (default off). Every env name of this route starts
`FEED_GO_STORYLINE_POSTS_` or is that switch (the deletion clock's `storyline-posts` label); it has no
other today. The route shares
the serve slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and
`storyline-posts` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web client's Go
transport (Flipt `feed-go-transport-storyline-posts`) and an exact-path edge route send
`/api/trpc-go/storyline.getForPosts` here; nothing in this change does.

### 29.4 Parity evidence and known divergences

`testdata/golden/storyline-posts/` (written by `gen-storyline-posts.mjs`) holds per fixture the instant,
the host, the input and session levels, the level, the hash, the statements (text, arguments, rows) and
Node's answer as superjson and devalue: no chapter (one statement), no ids, chapters in two storylines
(ids out of order and repeated), every removal and hiding reason (a removed chapter, a taken-down post,
a banned author, a missing post, a taken-down storyline, a deleted owner, an owner blocked, blocking or
hidden, no chapter 1, a storyline gone between statements), the reader's level (a post or story outside
it, an unrated post, a title or moderator rating raising the story, the viewer's own post and storyline),
the ceilings (minor-flagged, a multi-level post, Blocked, an unknown bit), chapter 1 hiding the storyline
(unpublished, unrated, scheduled, removed in the viewer's own, Blocked, deleted) with and without
participation, the saved level, and the green domain.
`src/server/services/__tests__/storyline-for-posts.feed-go-golden.test.ts` runs the real middleware
steps, `storylineReaderLevel` and `getStorylinesForPosts` over the same rows and hash at the same instant
(with `kysely-hot-reads-8` on) and requires the same level, statements and bytes;
`TestStorylinePostsGolden` requires the same of this route; `TestIntegrationServe` runs the statements on
Postgres.

Known divergences, each accepted:

- the excluded users are read only where the answer depends on them, and never filled: a call whose
  chapters do not need them is served whatever the hash holds, where Node reads it (and fills a miss)
  on every call, failing the call when the read fails. A miss where they are needed is handed back, so
  the Node call fills the hash for the viewer's next one (it lives 4 to 4.5 hours);
- the `storylines` flag is evaluated by the Flipt server, not Node's in-process engine (§22.4 has the
  same divergence and why it holds for this flag: segment-scoped to all users as of 2026-12-04);
- chapter 1's publication is judged at this service's instant, Node's at its own: a chapter 1 published
  within clock skew of the request can differ;
- the chapter statements are always the Kysely ones: while `kysely-hot-reads-8` is off Node sends
  Prisma's instead, with the same answer (§29.2);
- the gap every Go-served tRPC route has (§9): `responseMeta`'s per-caller headers and the
  `next.config.mjs` headers are not sent, and the client version is not read;
- `feed_go_requests_total{feed_endpoint="storyline-posts"}` counts the calls served here; Node's own
  counters count only the calls it still answers.

Not measured before this change (each read once the route serves a canary share, from the fallback
ledger by reason): the share of calls that name a chapter (only those read the hash and send more than
one statement; a feed chunk of up to 100 posts names one far more often than a single-post call), and
the hash's miss rate on those calls.

## 30. `placement.getStickerPlacementsAndCounts` (tRPC; served only behind `FEED_GO_SERVE_STICKER_PLACEMENTS`, default off)

The sticker overlay and the sticker count on every image card a signed-in viewer sees: one call per
chunk of up to 100 image ids on screen (`StickerPlacementBatchProvider`, `useStickerPlacements`). Its
Node CPU is the listing read, the per-row JSON parse and clamp, the kept-off check and the answer's
serialization (the 2026-12-04 re-rank: 1.65% of the tRPC pool's active JS CPU plus ~0.76% as its share
of batches, at 97.6 calls/s; 88.4 calls/s over the hour read below). Almost every call comes from a session: over an hour on 2026-12-04,
`civitai_app_trpc_caller_calls_total{path="placement.getStickerPlacementsAndCounts"}` read 88.27/s
`caller="session"` against 0.048/s `anon_browser` and 0 `anon_tool_ua`, so the signed-out hand-back
costs almost nothing. The cosmetic cache the kept-off check leans on answers nearly every read: 311.8
hits/s against 0.11 misses/s (`civitai_app_cache_{hit,miss}_total{cache_name="packed:caches:cosmetics2",
cache_type="cachedArray"}`, all its readers, the same hour). It writes nothing. No shadow: parity is
pinned by fixtures the running Node service is checked against (§30.4).

### 30.1 What the Node path does

Router `placement.getStickerPlacementsAndCounts` (`publicProcedure`, no meta, input
`getStickerPlacementsSchema`, `{ imageIds: number[] }`: 1 to 100 positive integers) →
`getStickerPlacementsAndCounts({ imageIds, viewerId: ctx.user?.id, isModerator })`
(`src/server/services/sticker-placement.service.ts`):

1. `listStickerPlacementRows` on `kyselyRead`: the `Placement` rows of surface `sticker`, target type
   `image`, target in the ids (each bound, duplicates kept), approved, or pending with the viewer as
   placer or owner; `id, targetId, placerId, ownerId, status, amount, free, data, createdAt`, ordered
   by `createdAt`;
2. each row's `data` through `parseStickerPlacementData` (null unless an object with a number
   `cosmeticId` and finite `x`, `y`, `scale`, `rotation`; else every member as stored, then the
   geometry clamped and `flip`/`opacity` defaulted, a member keeping its position);
3. `keptOffPlacementIds` over the parsed rows: `cosmeticCache.fetch(distinct cosmeticIds, { bypassLocal:
   true })` (`packed:caches:cosmetics2:<id>`, idKey `id`, a day's TTL, stale-while-revalidate,
   notFound markers); only when some cosmetic carries `SfwPlacementsOnly | NsfwPlacementsOnly`, an
   image `findMany` of the flagged rows' targets for `nsfwLevel` (a missing image is 0); a row is kept
   off by `isStickerKeptOffImage` (unrated kept off either way, SFW-only off an unsafe image, NSFW-only
   off a safe one);
4. `placements`: the parsed rows not kept off (a moderator's keep them, marked `keptOff: true`), each
   `{ id, imageId, placerId, ownerId, status, amount, free, placedAt, data: { ...data, comment:
   undefined, commentHidden: undefined }, isPending, hasComment }`, where `hasComment` is a non-empty
   string note not hidden from a viewer who is neither owner nor placer; `counts`: every approved row
   not kept off (a row whose data does not parse still counted), image ids ascending.

No Flipt flag is read on this path. createContext's cache policy applies (nothing in the chain changes
it).

### 30.2 What is served, and what is handed back

Served (`internal/stickerplacements`, `computeStickerPlacements`): an unbatched GET with `{ imageIds }`
(the client's `authed` accepted and ignored), each id within int4, from a signed-in session that is not
a moderator, an API key's user or banned. The listing is Node's statement, text and parameters, on the
replica. The cosmetics are read from the cache in one pipeline; the misses (no key, a debounce marker,
an unreadable value, a failed read, and a stale entry, older than the cache's day) are looked up on the
replica (`SELECT id, flags FROM "Cosmetic"`,
the ids in Node's order) and **not written back**; the flagged rows' images are read on the replica
(`SELECT id, "nsfwLevel" FROM "Image"`, the ids in Node's order).

| Reason | Why |
|---|---|
| `sticker-placements-off` | the switch is off (nothing is read) |
| `sticker-placements-unconfigured` | no cache reader, replica or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400 (no `imageIds`, not an array, empty, more than 100, an element that is not a positive integer); a key zod strips other than `authed` |
| `sticker-placements-id` | an image id past int4 (Node binds it against an int4 column, which Postgres refuses) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `sticker-placements-signed-out` | createContext gives Node's signed-out answer the public TTL, and the client sends signed-out browsers to `/api/trpc` |
| `sticker-placements-banned`, `sticker-placements-api-key` | a banned session's context and an API key's scope are not modelled |
| `sticker-placements-moderator` | a moderator's listing keeps the kept-off rows, marked `keptOff`, which this port does not write |
| `sticker-placements-cosmetic-id` | a parsed row's `cosmeticId` that is not a positive int4 (Node spells a key from it, and its lookup refuses a fraction) |
| `sticker-placements-cosmetic-cache-id` | a cosmetic entry whose `id` is not the id it is filed under (Node keys entries by `id`) |
| `sticker-placements-cosmetic-flags` | a cosmetic's `flags` present, not null and not an int32 number (Node's bitwise read is not modelled) |
| `sticker-placements-value` | a value superjson writes otherwise than the writer here: a `-0`, a non-finite number or a lone surrogate in a row's `data`, a `__proto__` member |

A failed statement is an error (`error` hand-back), as Node's is a 500.

### 30.3 Flags and settings

`FEED_GO_SERVE_STICKER_PLACEMENTS` (default off). Every env name of this route starts
`FEED_GO_STICKER_PLACEMENTS_` or is that switch (the deletion clock's `sticker-placements` label). The
route shares the serve slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes,
and `sticker-placements` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web
client's Go transport (Flipt `feed-go-transport-sticker-placements`) and an exact-path edge route send
`/api/trpc-go/placement.getStickerPlacementsAndCounts` here; nothing in this change does.

### 30.4 Parity evidence and known divergences

`testdata/golden/sticker-placements/` (written by `gen-sticker-placements.mjs`) holds per fixture the
input and viewer, the listing statement (Kysely's text and parameters, and the rows), the cosmetic
cache entries (packed as Node writes them), the ids and rows of the two lookups, and Node's answer as
superjson and devalue: the listing for a party and a non-party (a hidden note, a pending placement
placed by and one owned by the viewer, geometry clamped and defaulted, a row that does not parse, extra
members carried through, ids unsorted with a duplicate), the kept-off check (SFW-only and NSFW-only
stickers on safe, unsafe, unrated and missing images, a withheld sticker, a notFound marker, a looked-up
cosmetic), every cosmetic a miss (a debounce marker, a cosmetic with no row), and images nobody has
stickered. `src/server/services/__tests__/sticker-placements.feed-go-golden.test.ts` runs the real
service over the same rows and entries and requires the same statement, lookups and bytes;
`TestStickerPlacementsGolden` requires the same of this route; `TestIntegrationServe` runs the three
statements on Postgres.

Known divergences, each accepted:

- **No write-back.** A cosmetic miss looked up here is not cached; the cache's other readers (every
  feed's cosmetic hydration) keep it warm, and its miss rate is about 0.04% of reads;
- a stale cosmetic entry (older than its day) is looked up here on every read, where Node re-reads one
  under a refresh lock and serves it stale to the readers that miss the lock. Looking it up is the safe
  side: when a moderator's rating refresh fails, `invalidate()` keeps the old record with a backdated
  `cachedAt`, so a stale entry may hold the flags the rating replaced, and trusting it would show a
  sticker the rating keeps off until the entry expires (up to two days);
- the two lookups are this port's own statements, where Node's are Prisma `findMany` reads of the same
  rows (the cosmetic's whole record, of which the check reads `flags`);
- rows with the same `createdAt` come in the order the replica returns them, for Node and here alike;
- superjson's `meta.referentialEqualities` and the per-caller headers every Go-served tRPC route lacks
  (§9). The route has no shadow: the fallback ledger by reason is what reads the flip.

## 31. `tag.getVotableTags` (tRPC; served only behind `FEED_GO_SERVE_VOTABLE_TAGS`, default off)

The tags under an image on its page and in its card's tag strip, with their vote counts and the
viewer's own vote: one call per image shown with its tags. Its Node CPU is the image's visibility
statement, the cache read and unpack of the image's tag composites, the viewer's votes and the
answer's serialization (in the 12-04 tRPC re-rank about 1.75% of the tRPC pool's active-JS CPU, plus
about 0.35% as its share of batches, at ~41 calls/s). It writes nothing. No shadow: parity is pinned by
fixtures the running Node handler is checked against (§31.4).

What decides the served share (read-only, 2026-12-04/05): by caller over 24 h, sessions ~31.5 calls/s,
API keys ~3.3, signed-out browsers ~2.7 (`civitai_app_trpc_caller_calls_total{path="tag.getVotableTags"}`),
so sessions are ~84%. In 24 h of sampled access-log lines naming the procedure (39,381), none asked for
`type: 'model'` and none sent `take` (the same pattern finds every `type: 'image'` line); ~3% were
batched. `imageTagsCache` misses about half its reads in Redis (on the tRPC pool over 24 h: ~42 hits/s,
~46 misses/s, `civitai_app_cache_{hit,miss}_total{cache_name="packed:caches:image-tags"}`; its per-pod L1
answers almost nothing), so a port handing every miss back would serve half the calls: this one looks
the miss up itself.

### 31.1 What the Node path does

Router `tag.getVotableTags` (`publicProcedure`, `.meta({ requiredScope: MediaRead })`, input
`getVotableTagsSchema`, `{ type: 'model' | 'image', id: number, take?: number }`) →
`getVotableTagsHandler` (`src/server/controllers/tag.controller.ts`): `getVotableTags({ ...input, userId:
ownerOrModeratorViewer(ctx)?.id, isModerator: ctx.user?.isModerator, ownerSeesHeld:
isSessionOrFullUserKey(ctx), music: !!ctx.features?.music })` (`src/server/services/tag.service.ts`).
For an image:

1. `assertImageVisibleToViewer({ id, userId, isModerator, ownerSeesHeld, music })`: an id past int4 is
   NOT_FOUND; else the visibility statement (`imageVisibilityConditions`, through Kysely on the replica,
   the songs clause when `music` is off); no row is NOT_FOUND; then, for a signed-in viewer who is not a
   moderator, `amIBlockedByUser({ userId, targetUserId: owner })`: no owner or the viewer's own image is
   never blocked (the cache is not read); else the viewer's `BlockedByUsers` cache (the hidden-preferences
   hash field `blocked-by-users-2`, filled from the primary on a miss) names the owner: NOT_FOUND;
2. `imageTagsCache.fetch(id)`: a createCachedObject over `packed:caches:image-tags:<id>` (idKey
   `imageId`, ttl an hour, no stale-while-revalidate, notFound markers, a 15 s per-pod L1). A notFound
   marker is no tags; no key or a debounce marker is a miss, looked up with `listImageTagsForImages` (one
   Kysely statement on the replica, the `ImageTag` view's rows ordered score desc then tagId) and written
   back. Entries are keyed by their own `imageId`;
3. the first `take ?? 100` cached tags; if any is a WD14 tag, a Rekognition tag is kept only as a
   Moderation tag or one of `alwaysIncludeTags`; each becomes `{ ...rest, id: tagId, type: tagType,
   nsfwLevel: tagNsfwLevel, name: tagName }` (`source` dropped);
4. for a signed-in viewer, `listImageTagVotes` (Kysely on the replica): a tag the viewer voted on gets
   `vote` (1 above 0, else -1), the first row of its tag;
5. kept: concrete, `lastUpvote` after now + 24 h (`constants.tagVoting.voteDuration`), the viewer's
   upvote, or (a moderator only) `needsReview`.

The model branch (`canViewerOpenModel`, `modelVotableTagsCache`, the model votes, the unlisted strip) is
another path. createContext's cache policy applies (nothing in the chain changes it).

### 31.2 What is served, and what is handed back

Served (`internal/votabletags`, `computeVotableTags`): an unbatched GET with `{ type: 'image', id }`
(the client's `authed` accepted and ignored), the id a positive int4, from a signed-in session that is
not a moderator, an API key's user or banned (so the viewer is the session's user and `ownerSeesHeld` is
true), the `music` flag read per viewer from Flipt. The visibility statement (Node's text and arguments,
`commentv3.ImageVisibleOwner`), the blocked-by field, the cache entry and the votes are read together;
then the block check, then a miss (no key, a debounce marker, an unreadable value, a failed read) looked
up with Node's statement and **not written back**. The vote cutoff is computed at the request's instant
(`clock.Now`). Each call past its hand-backs counts how the cache answered it in
`feed_go_votable_tags_cache_total` (§31.4).

| Reason | Why |
|---|---|
| `votable-tags-off` | the switch is off (nothing is read) |
| `votable-tags-unconfigured` | no cache reader, replica, blocked-by reader or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400 (a type not model or image, an id or a take not a number); a key zod strips other than `authed` |
| `votable-tags-model` | `type: 'model'`: the model branch is not ported (the web client asks for images only) |
| `votable-tags-id` | an id that is not a positive int4 (Node answers NOT_FOUND past int4 and runs the statement for any other) |
| `votable-tags-take` | a `take` (Node slices at any number with JS slice semantics; the client never sends one) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `votable-tags-signed-out` | another visibility statement and the public cache policy, and the client sends signed-out browsers to `/api/trpc` |
| `votable-tags-banned`, `votable-tags-api-key` | a banned session's context and an API key's scope check and owner view are not modelled |
| `votable-tags-moderator` | another visibility statement, no block check, and the `needsReview` tags |
| `votable-tags-music-flag-unknown` | the viewer's `music` flag could not be read (the statement depends on it) |
| `votable-tags-image-not-visible`, `votable-tags-owner-blocked` | Node's NOT_FOUND |
| `votable-tags-prefs-miss`, `votable-tags-prefs-unread` | another user's image and the viewer's blocked-by list not cached (Node fills it from the primary) or unreadable |
| `votable-tags-cache-id` | an entry whose `imageId` is not the id it is filed under (Node would look the id up) |
| `votable-tags-cache-value` | `tags` not a list of objects; a tag without tagId, tagName, tagType or tagNsfwLevel; a rest key the answer's own keys overwrite in place (id, type, nsfwLevel, name, vote); a truthy `lastUpvote` that is not a Date |
| `votable-tags-value` | an answer value superjson writes otherwise than the writer here (a nested value, a string that is not plain UTF-8, a number that is not finite, a Date past four-digit years) |

A failed statement is an error (`error` hand-back), as Node's is a 500.

### 31.3 Flags and settings

`FEED_GO_SERVE_VOTABLE_TAGS` (default off). Every other env name of this route starts
`FEED_GO_VOTABLE_TAGS_` (none yet; the deletion clock's `votable-tags` label). The route shares the serve
slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and `votable-tags` is
a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web client's Go transport (Flipt
`feed-go-transport-votable-tags`, web flag `feedGoTransportVotableTags`) and an exact-path edge route
send `/api/trpc-go/tag.getVotableTags` here; nothing in this change does.

### 31.4 Parity evidence and known divergences

`testdata/golden/votable-tags/` (written by `gen-votable-tags.mjs`) holds per fixture the instant, the
viewer, the music flag, the cache entry and blocked-by field (packed as Node writes them), the statements
(text, arguments, rows) and Node's answer as superjson and devalue, or its NOT_FOUND: a cached image of
another user with WD14 and Rekognition tags, an upvote after the cutoff, the viewer's up- and downvotes;
a miss looked up on the viewer's own image with music off; a debounce marker with no rows; a notFound
marker; 101 tags (the slice before the WD14 check); an image the viewer may not see; an owner who
blocked the viewer. `src/server/services/__tests__/votable-tags.feed-go-golden.test.ts` runs the real
handler over the same entries and rows at the same instant and requires the same statements and bytes;
`TestVotableTagsGolden` requires the same of this route; `TestIntegrationLookupAndVotes` runs the lookup,
the votes and the visibility statement on Postgres.

Known divergences, each accepted:

- **No write-back.** A miss served here is looked up and not cached. Node's other readers of the cache
  (the image feeds' tags) keep filling it, but with Node answering none of these calls an image seen only
  here misses on every view: one lookup per call (the `ImageTag` view for one image). At full ramp that
  could add roughly 15-19 lookups/s (about half of the ~31-37 session calls/s miss today). `LookupSQL` is
  Node's text byte for byte, so the replica's statement stats cannot tell this route's lookups from
  Node's: this route counts its own, `feed_go_votable_tags_cache_total{feed_endpoint="votable-tags",
  outcome}` (seeded at 0; `hit` an entry with tags, `not_found` a notFound marker, `lookup` a miss looked
  up and not written back; the cache has no stale-while-revalidate, so nothing is served stale). **At the
  10% transport step, the release owner reads `sum(rate(feed_go_votable_tags_cache_total{outcome="lookup"}[5m]))`
  (this route's added replica lookups/s) and its share of all three outcomes (the miss ratio here, to
  compare with Node's `civitai_app_cache_{hit,miss}_total{cache_name="packed:caches:image-tags"}`),
  and extrapolates both by 10x before the next step.** A write-back (`{ ...entry, cachedAt }` EX an
  hour, the notFound marker NX) is its own switch when needed;
- the per-pod L1: Node may answer from a copy up to 15 s older than the Redis entry this route reads;
- the vote cutoff: the answer is computed at this service's instant, Node's at its own, so an upvote
  within clock skew of now + 24 h can differ;
- the votes are read alongside the visibility statement, where Node reads them last: one statement more
  on a call handed back as not visible or blocked;
- superjson's `meta.referentialEqualities` and the per-caller headers every Go-served tRPC route lacks
  (§9). The route has no shadow: the fallback ledger by reason is what reads the flip.

## 32. `placement.getSpace` (tRPC; served only behind `FEED_GO_SERVE_PLACEMENT_SPACE`, default off)

The sticker space of an image: what placing a sticker on it costs, who is paid, how many free slots are
left. The image page asks for it once per image viewed (`useImagePlacementSpace`, 60 s stale time). On
2026-12-04 it was 1.25% of the tRPC pool's active JS CPU (Pyroscope), ~34 calls/s at about 0.48 ms CPU
each. Every call the client sends is `{ surface: 'sticker', targetType: 'image', targetId }`
(`src/components/Sticker/placement.util.ts`, the only caller), and 97% of them carry a session
(`civitai_app_trpc_caller_calls_total{path="placement.getSpace"}` by caller over 24 h to 2026-12-05
03:39Z: 2.57M session, 78k anonymous browser; 26.4 of 27.2 calls/s at 03:39Z and 34.8 of 35.9 at 15–16Z
on 12-04). It writes nothing. No shadow: parity is pinned by fixtures the running Node procedure is
checked against (§32.4).

### 32.1 What the Node path does

Router `placement.getSpace` (`publicProcedure`, input `getPlacementSpaceSchema`: `surface` one of
`placementSurfaces`, `targetType` `image` or `model`, `targetId` a positive integer):

1. `assertPromotionSurfaceReadable`: a `storyline` surface is refused (403); a promotion surface needs the
   viewer's `creatorPromotions` feature; a sticker space reads nothing of the viewer;
2. `isFliptSync('placement-space-read-cache')` (a global boolean, no entity): on, the space rows are read
   through a Redis display cache (`resolvePlacementSpaceForDisplay`); off, unknown or unreadable,
   `resolvePlacementSpaceFor`. In production it reads off: no `civitai_app_cache_hit_total` or
   `civitai_app_cache_miss_total` series names its cache over the 24 h to 2026-12-05, against 506 and 253
   for the remix-gallery caches, the positive control;
3. `resolvePlacementSpaceFor` (`placement-space.service.ts`): `surfaceAcceptsTarget` (a sticker on a
   model is refused, 400); the target from the **primary** (`getImagePlacementTarget`: owner, post,
   type, owner's username; no row is a 400); the space rows from the **primary**
   (`listPlacementSpacesFor`: the image, its post when it has one, the owner's account); the account's
   `mediaTypes` setting (`stickerMediaTypes`) closing the account level for a medium it leaves out;
   `resolvePlacementSpace` (image, then post, then account, for mode, price and free slots independently,
   the sticker defaults `review`, 100 and 1; settings merged account < post < image by `Object.assign`);
   `getPlacementConfig` (the `placement:config` KeyValue row, replica) and `placementPriceRange` (the
   owner's score from the replica, the owner's subscriptions from the primary through
   `getCapTierViaKysely`, the tier read under `TIER_METADATA_KEY`); and, when the space has free slots,
   `displayedReservedFreeSlots` (replica: the held free placements net of team- and event-waived ones).

The answer is `{ ownerId, mediaType, ownerUsername, mode, setPrice, price, cap, ownerShare, declineFee,
declineFeeRate, hostDeclineFeePercent: null, setFreeSlots, freeSlots, freeSlotCap, freeSlotsRemaining,
settings }`. createContext's cache policy applies: private for a session, the public TTL signed out.

### 32.2 What is served, and what is handed back

Served (`internal/placementspace`, `computePlacementSpace`): an unbatched GET for a sticker space on an
image, signed out or from a session that is not an API key's user or banned (a moderator gets the answer
everyone gets), while the read-cache flag is known off (`flipt.Switch.Off`: read off, or absent, within
the staleness bound). The reads are Node's statements on Node's pools; the config, the score and the
subscriptions are read concurrently. The space resolution's rules and reads are `internal/placement`'s,
shared with §25 (`placement.getRemixGalleryVisibility`), which still reads no tier (its own hand-back).

| Reason | Why |
|---|---|
| `placement-space-off` | the switch is off (nothing is read) |
| `placement-space-unconfigured` | no primary, replica or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400 (a surface or target type outside the enums, an id that is not a positive integer), and an id past int4 (Node's primary read then fails); a key zod strips other than `authed` |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `placement-space-banned`, `placement-space-api-key` | a banned session's context and a bearer credential's scope are not modelled |
| `placement-space-surface` | any surface but `sticker`: `storyline` (Node's 403), the promotion surfaces (gated per viewer by `creatorPromotions`), `remixGallery` (no client asks this procedure for it) |
| `placement-space-target` | a model target (Node's 400) |
| `placement-space-read-cache` | the read-cache flag on, or not known off (Node would read the display cache, which this port does not read) |
| `placement-space-no-image` | an image the primary does not hold (Node's 400) |
| `placement-space-settings` | a space's settings that are not a JSON object (null aside), or hold at any depth a `__proto__` key (Object.assign sets a prototype), an array-index key (which a JS object orders first), a number past float64 or a negative zero |
| `placement-space-product-metadata` | an owner's subscription whose product metadata the conservative schema check cannot say Node's parse accepts (Node's parse throws) |
| `placement-space-tier` | an owner in good standing on a subscription, where the caps differ by tier and `TIER_METADATA_KEY` is not `tier` (the tier is then not read here) |
| `placement-space-value` | a username, mode or settings string the writers here would not write as Node's (invalid UTF-8, U+2028, U+2029) |

A failed read is an error (`error` hand-back), where Node's failed config read falls back to the
defaults and its other failed reads are a 500.

### 32.3 Flags and settings

`FEED_GO_SERVE_PLACEMENT_SPACE` (default off); on, it reads `DATABASE_URL` (the primary) and refuses to
start without it, and opens the primary pool (`FEED_GO_PRIMARY_MAX_CONNS`, shared with §3.1 and §25):
three primary statements per served call, the same three Node sends per call today, so the move adds no
primary load but does put them on this pool, which must be sized before the switch serves real traffic.
`placement-space-read-cache` is read from Flipt (`FLIPT_URL`) only with the switch on. Every other env
name of this route starts `FEED_GO_PLACEMENT_SPACE_` or is that switch (the deletion clock's
`placement-space` label); `TIER_METADATA_KEY` is the app's own variable, read as §15 reads it. The route
shares the serve slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and
`placement-space` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web client's Go
transport (Flipt `feed-go-transport-placement-space`) and an exact-path edge route send
`/api/trpc-go/placement.getSpace` here; nothing in this change does.

### 32.4 Parity evidence and known divergences

`testdata/golden/placement-space/` (written by `gen-placement-space.mjs`) holds per fixture the input,
the statements (text, arguments, pool, rows) and Node's answer as superjson and devalue: every default
(no space row, config, score or subscription); every level set (mode and price from the image, free
slots from the post, settings merged with a key keeping its first place, nested values, a gold owner,
a config's decline fee and platform share, held and waived free placements; signed out); a video whose
account takes stickers on images only (the account level off; an incomplete and a renewal-sent gold
dropped for a silver); and no free slots (no reserved count; a refused config row; a negative score; a
founder pricing as free; a price over the cap). `src/server/services/__tests__/placement-space.feed-go-golden.test.ts`
runs the real router procedure over the same rows and requires the same statements and bytes;
`TestServeGolden` and `TestPlacementSpaceGolden` require the same of `placementspace.Serve` and of the
public route (signed out, signed in, a moderator); `TestIntegrationServe` runs the statements on Postgres.

Known divergences, each accepted:

- a failed placement-config read is handed back as an error, where Node prices with the defaults;
- the reads run against the pools at this service's instant, so a space written between Node's reads
  and these can differ for that request (as between two Node requests);
- superjson's `meta.referentialEqualities` and the per-caller headers every Go-served tRPC route lacks
  (§9). The route has no shadow: the fallback ledger by reason is what reads the flip.

## 33. `user.getEngagedModelsByIds` (tRPC; served only behind `FEED_GO_SERVE_ENGAGED_MODELS`, default off)

The engaged-model membership behind model cards, category cards and image resources: which of the
model ids on screen the signed-in viewer has favorited, hidden, muted, asked to be notified about or
recommended. The client asks once per page of ids it has not seen (at most 200 per call). Its Node CPU
is the procedure chain, the two statements' row handling and the answer's serialization (on 2026-12-04,
1.03% of the tRPC pool's active-JS CPU, ~31.4 calls/s, ~0.43 ms per call). Node keeps no cache for it,
so the port reads the replica as Node does. It writes nothing. No shadow: parity is pinned by fixtures
the running Node service is checked against (§33.4).

### 33.1 What the Node path does

Router `user.getEngagedModelsByIds` (`protectedProcedure`, `.meta({ requiredScope: UserRead })`, input
`getEngagedModelsByIdsSchema`, `{ modelIds: number[] }` of 1 to 200 finite numbers) →
`getUserEngagedModelsByIdsHandler` → `getUserEngagedModelsByIds({ id: ctx.user.id, modelIds })`
(`src/server/services/user.service.ts`):

1. protectedProcedure's isAuthed: signed out, or a user with `deletedAt`, is UNAUTHORIZED; a banned
   user is FORBIDDEN;
2. two statements on kyselyRead, concurrently: `listModelEngagements` (`select "modelId", "type" from
   "ModelEngagement" where "userId" = $1 and "modelId" in (...)`) and `getResourceReviewsByUserId({
   recommended: true, modelIds })` (`listUserRecommendedReviews`: `select "ResourceReview"."modelId",
   "ResourceReview"."modelVersionId" from "ResourceReview" where "ResourceReview"."userId" = $1 and
   "ResourceReview"."recommended" = $2 and "ResourceReview"."modelId" in (...)`). Kysely binds every id
   as sent, duplicates included; neither statement has an ORDER BY;
3. the engagement rows are reduced into `{ [type]: modelId[] }` (a key per type in the order the rows
   first name it, each list in row order), then `Recommended` is set to the review rows' model ids in
   row order (always present; a model recommended under two versions is listed twice).

A failed statement is `throwDbError`'s 500. No feature flag is read. createContext's cache policy
applies (nothing in the chain changes it).

### 33.2 What is served, and what is handed back

Served (`internal/engagedmodels`, `computeEngagedModels`): an unbatched GET with `{ modelIds }` (the
client's `authed` accepted and ignored), each id an int4 (0 and negatives included: bound, matching
nothing, as in Node), from a signed-in session that is not an API key's user, banned or deleted; a
moderator is answered for their own id, as anyone. Both statements are sent with Node's text and
arguments (the session's user id bound), concurrently, and the answer is assembled in row order.

| Reason | Why |
|---|---|
| `engaged-models-off` | the switch is off (nothing is read) |
| `engaged-models-unconfigured` | no replica or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400 (no `modelIds`, not an array, empty, more than 200, an element that is not a finite number); a key zod strips other than `authed` |
| `engaged-models-id` | an id that is not an int4 (a fraction, out of range): Kysely binds it as sent and Postgres refuses the statement, Node's 500 |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `engaged-models-signed-out` | Node's UNAUTHORIZED; the web client never sends it signed out |
| `engaged-models-banned` | isAuthed's FORBIDDEN |
| `engaged-models-deleted` | the cached session user's `deletedAt` is truthy, or of a kind whose truthiness is not read here (requireSignedIn's UNAUTHORIZED) |
| `engaged-models-api-key` | an API key's UserRead scope check is not modelled |
| `engaged-models-type` | an engagement row whose `type` is not one of ModelEngagementType's four values (a key JS orders or treats otherwise is not modelled) |

A failed statement is an error (`error` hand-back), as Node's is a 500; no partial answer is written.

### 33.3 Flags and settings

`FEED_GO_SERVE_ENGAGED_MODELS` (default off). Every env name of this route starts
`FEED_GO_ENGAGED_MODELS_` or is that switch (the deletion clock's `engaged-models` label). The route
shares the serve slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and
`engaged-models` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web client's Go
transport (Flipt `feed-go-transport-engaged-models`) and an exact-path edge route send
`/api/trpc-go/user.getEngagedModelsByIds` here; nothing in this change does.

Measured 2026-12-04 (`civitai_app_trpc_caller_calls_total{path="user.getEngagedModelsByIds"}`, 1 h
rate): 31.38 calls/s from `session` callers, 0.002/s `anon_browser`, none from `api_key` (the same
metric reads 26.3/s `api_key` across all procedures, so the class is observable). The served share is
therefore every signed-in browser call but the banned and deleted sessions'; the client sends at most
200 positive ids (useEngagedModelMembership), so `engaged-models-id` is not expected from it.

### 33.4 Parity evidence and known divergences

`testdata/golden/engaged-models/` (written by `gen-engaged-models.mjs`) holds per fixture the viewer, the
two statements (text, arguments, rows) and Node's answer as superjson and devalue: types keyed in
first-seen order with a duplicate id, an id without rows and a model recommended twice; no rows; every
type, one met again last, without `authed`; recommendations only; 200 ids with the int4 bounds, 0 and a
negative id. `src/server/services/__tests__/engaged-models.feed-go-golden.test.ts` runs the real
service, through the real Kysely query functions, over the same rows and requires the same statements
and bytes; `TestEngagedModelsGolden` requires the same of this route (for a viewer and a moderator);
`TestIntegrationServe` runs the statements on Postgres.

Known divergences, each accepted:

- **Row order is the replica's.** Neither statement orders its rows, so the lists (and the types' key
  order) are in the order Postgres returns them; this port reads them in that order, as Node does, so
  the same rows give the same bytes, but two executions of the statement (Node's and this one's) are
  not guaranteed one order. The client reads the lists as sets;
- each distinct id count is a distinct statement text (Kysely spells one placeholder per id), up to 200
  shapes per statement. Node's driver sends them unnamed and keeps none; here both run unnamed too
  (`engagedmodels.Unprepared`, pgx's `QueryExecModeExec`), so they never enter pgx's per-connection
  statement cache and push out other routes' statements;
- superjson's `meta.referentialEqualities` and the per-caller headers every Go-served tRPC route lacks
  (§9). The route has no shadow: the fallback ledger by reason is what reads the flip.


## 34. `modelVersion.donationGoal` (tRPC; served only behind `FEED_GO_SERVE_DONATION_GOAL`, default off)

The donation goal on a model page: one call per version on screen. Its Node CPU is the visibility read
and the owner read the handler and the service each make, the public goal entry and the paid-access
entry, and the answer's serialization (on 2026-12-04 about 0.86% of the tRPC pool's active-JS CPU,
~26 calls/s, ~0.43 ms CPU per call). About nine calls in ten come from a session
(`civitai_app_trpc_caller_calls_total{path="modelVersion.donationGoal"}` by `caller`, 24 h on 2026-12-04:
24.3/s `session`, 3.0/s `anon_browser`, under 0.01/s `api_key`), and about four public goal entries in ten
are a miss (`civitai_app_cache_{hit,miss}_total` for the cache, the same day: 15.4/s hits, 11.6/s
misses), so a port that handed every miss back would serve barely half: this one looks the misses up
itself. It writes nothing. No shadow: parity is pinned by fixtures the running Node path is checked
against (§34.4).

### 34.1 What the Node path does

Router `modelVersion.donationGoal` (`publicProcedure`, `.meta({ requiredScope: ModelsRead })`, input
`getByIdSchema`, `{ id: number }`) → `modelVersionDonationGoalHandler`:

1. `canViewVersion(id, ctx)`: `getViewableModelVersionIds([id], ownerOrModeratorViewer(ctx))`, one
   `modelVersion.findMany` on `getDbWithoutLag('modelVersion', id)` (the primary while the version's lag
   flag is set) of the version's status, release time and availability and its model's owner, status,
   availability and `poi`. The viewer sees it when they own the model or moderate, or when both are
   Published, it is released by now, the model is not `poi`, and neither is Private (a Private one needs
   an access grant, `hasEntityAccess`). Not seen: NOT_FOUND;
2. `modelVersionDonationGoal({ id, userId, isModerator })`: with no viewer, the public variant. With
   one, the version's owner is read again (Kysely or Prisma on the replica as `kysely-hot-reads-8`
   says, evaluated with no entity; the primary on a replica miss); an owner or a moderator gets every
   goal, active or not, with no display filter (`getOwnerDonationGoals`, two uncached reads); anyone else
   the public variant;
3. the public variant (`getDonationGoals`): `modelVersionPublicDonationGoalsCache`
   (`packed:caches:model-version-public-donation-goals:<id>`, a createCachedObject: idKey
   `modelVersionId`, ttl an hour, no stale-while-revalidate, cacheNotFound off, no L1) holds
   `{ modelVersionId, goal }`, `goal` the version's one active goal plus its summed donations, or null.
   A miss is looked up (`publicDonationGoalsLookupFn`: the version's existence and its active goals
   through Kysely on the replica, the SUM through Prisma, the primary for a version the replica lacks)
   and written back. Then `getPaidAccess` (the version's PaidAccess row, cached at
   `packed:caches:paid-access:ModelVersion:<id>`) and the goal owner's opt-out (their `User.settings`
   `hideDonationGoals`, effective only while `getValidCreatorMembershipMap` says their creator membership
   is valid, itself cached per user at `packed:caches:creator-membership-valid:<id>`). The goal shows only
   while the gate's timed window is open (`isTimedGateActive`: an end, after now) and its owner has not
   hidden it; otherwise null.

The answer is the goal object (`id, goalAmount, title, active, userId, createdAt, description, total`)
or null. createContext's cache policy applies (nothing in the chain changes it).

### 34.2 What is served, and what is handed back

Served (`internal/donationgoal`, `computeDonationGoal`): an unbatched GET with `{ id }` (the client's
`authed` accepted and ignored), the id a positive int4, from a signed-in session that is not an API
key's user, banned or a moderator, and that does not own the version's model. The lag flag, the goal
entry and the paid-access entry are read in one pipeline; the visibility row on the replica; a goal
entry's miss (no key, a debounce marker, an unreadable value, a failed read: Node's degraded fetch looks
those up too) is looked up with the cache's own statements (the two Kysely ones byte for byte) and **not
written back**; only behind a goal are the gate (its entry, else its row), the goal owner's settings and,
for an owner who opted out, their membership entry read. The release time and the gate's window are
read at the request's instant (`clock.Now`).

| Reason | Why |
|---|---|
| `donation-goal-off` | the switch is off (nothing is read) |
| `donation-goal-unconfigured` | no cache, replica or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400 (no `id`, not a finite number); a key zod strips other than `authed` |
| `donation-goal-id` | an id that is not a positive int4 (not modelled) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `donation-goal-signed-out` | createContext gives Node's signed-out answer the public TTL, and the client sends signed-out browsers to `/api/trpc` |
| `donation-goal-banned`, `donation-goal-api-key` | a banned session's context and an API key's scope and owner-view rules are not modelled |
| `donation-goal-moderator`, `donation-goal-owner` | Node answers them every goal, unfiltered (`getOwnerDonationGoals`), not modelled |
| `donation-goal-lag` | the version's lag flag is set: Node's gate reads the primary, this port only the replica (a failed flag read is no flag, as Node's guard fails open) |
| `donation-goal-not-found` | no such version, or not visible to this viewer: Node's NOT_FOUND |
| `donation-goal-private` | a Private model or version, admitted only on an access grant (not modelled) |
| `donation-goal-cache-id` | an entry whose idKey member is not the id it is filed under (Node keys entries by it) |
| `donation-goal-cache-value` | a goal-cache notFound marker (Node: NOT_FOUND), a goal not of the lookup's shape, a paid-access `endsAtMs` neither null nor a finite number |
| `donation-goal-replica-miss` | the lookup finds no version on the replica: Node reads the primary next |
| `donation-goal-many-goals` | more than one active goal: Node keeps the first row of an unordered read (nothing in the schema makes a goal per version unique) |
| `donation-goal-membership-miss` | the goal's owner opted out and their membership entry is absent, not a boolean or failed to read: Node reads their subscriptions (not modelled) |
| `donation-goal-value` | an answer value superjson writes otherwise than the writer here |

A failed statement is an error (`error` hand-back), as Node's is a 500.

### 34.3 Flags and settings

`FEED_GO_SERVE_DONATION_GOAL` (default off). Every env name of this route starts `FEED_GO_DONATION_GOAL_`
or is that switch (the deletion clock's `donation-goal` label). No Flipt flag decides the answer:
`kysely-hot-reads-8` (evaluated with no entity) picks only which client reads the owner row, which this
port takes from the visibility row. The route shares the serve slots, `FEED_GO_FALLBACK_URL` and the
request budget with the other public routes, and `donation-goal` is a `FEED_GO_HANDBACK_OFF` label.
Traffic reaches it only once the web client's Go transport (Flipt `feed-go-transport-donation-goal`) and
an exact-path edge route send `/api/trpc-go/modelVersion.donationGoal` here; nothing in this change does.

### 34.4 Parity evidence and known divergences

`testdata/golden/donation-goal/` (written by `gen-donation-goal.mjs`) holds per fixture the instant, the
viewer, the cache entries (packed as Node writes them), the rows each read answers with, the lookup
statements (text, arguments, rows) and Node's answer as superjson and devalue: a cached goal shown (an
early access version, settings null), no goal, a miss looked up (a null description, an opted-out owner
who is not a member, the gate read from its row), a debounce marker looked up with no donation and a
window ending exactly now, a goal hidden by its own user's opt-out (a truthy non-boolean) while a member,
a miss with no active goal (no SUM sent), and a permanent gate.
`src/server/services/__tests__/donation-goal.feed-go-golden.test.ts` runs the real gate and service over
the same entries and rows at the same instant and requires the same statements and bytes;
`TestDonationGoalGolden` requires the same of this route; `TestIntegrationServe` runs the reads on
Postgres.

Known divergences, each accepted:

- **No write-back.** A goal-cache miss served here is looked up and not cached, so with Node answering
  none of these calls the entries would expire within the hour and every call would send the lookup
  (three statements on one version). While Node still answers part of the traffic its fills keep the
  shared entries warm. Read the replica's statement rate before the switch serves most of the traffic;
  a write-back (Node's `{ ...entry, cachedAt }` EX an hour) is its own switch when needed;
- **One read of the version, not two.** Node reads the owner again after the gate; this port takes it
  from the gate's row. They differ only if the model changes owner between the two reads;
- **Fewer reads behind no goal.** Node reads the paid-access entry (and, behind a goal, the owner's
  settings) whatever the gate says; this port reads only what decides the answer. The answer is the same;
- a gate's edge and a release time: the answer is computed at this service's instant, Node's at its own,
  so a request within clock skew of either can differ;
- superjson's `meta.referentialEqualities` and the per-caller headers every Go-served tRPC route lacks
  (§9). The route has no shadow: the fallback ledger by reason is what reads the flip.

## 35. `user.checkNotifications` (tRPC; served only behind `FEED_GO_SERVE_CHECK_NOTIFICATIONS`, default off)

The user menu's badges: the unread notification counts per category, and the counts of unopened mystery
boxes, unclaimed prizes, pending sticker and remix placements and submissions waiting on the viewer's
review. Fetched once per page load for every signed-in user. Its Node CPU is the count call's client, the
four replica reads and the answer's serialization (in the 12-04 tRPC re-rank about 1.63% of the tRPC
pool's active-JS CPU, plus about 0.35% as its share of batches, at ~35 calls/s). It writes nothing. No
shadow: parity is pinned by fixtures the running Node handler is checked against (§35.4).

What decides the served share (read-only, 2026-12-05): by caller over an hour, sessions ~37.3 calls/s, API
keys ~0.03, signed-out callers under 0.004 (`civitai_app_trpc_caller_calls_total{path="user.checkNotifications"}`),
so sessions are over 99.9%. The `mystery-box` and `user-menu-v2` flags are on for every viewer (no rule
but the default), so every session call runs every part: the port has to serve them all. The held-box
count hands back an event's box (below); how many sessions hold one was not measured.

### 35.1 What the Node path does

Router `user.checkNotifications` (`protectedProcedure`, `.meta({ requiredScope: NotificationsRead })`, no
input) → `checkUserNotificationsHandler` (`src/server/controllers/user.controller.ts`), which runs
together:

1. `getUserNotificationCount({ userId, unread: true })` (`notification.service.ts`):
   `notifications.countNotifications` (`packages/civitai-notifications/src/client.ts`), `POST
   /notifications/count` with `{"userId":…,"unread":true}` and the shared token as a Bearer, its own
   `countConfig`: 1.5 s per attempt, one retry of a transport error, a timed-out attempt, an answer that
   is not JSON, a 429 or a 5xx, after `min(200 * 2^attempt, 2000) + random * 200` ms; a 4xx is final. A
   `NotificationsClientError` degrades to no rows; any other throw is a 500. The rows are mapped to
   `{ category, count: Number(count), floor? }` and summarized (`summarizeUnreadCounts`): `all` first,
   each category lower-cased, then `unreadCountsAreFloors` (1 when any row's `floor` is truthy);
2. `countHeldMysteryBoxes(mysteryBoxViewer(ctx))`, degraded to 0: with the `mysteryBox` flag off, 0;
   else `mysteryBoxesHiddenIn(countryCode)` (the `mysteryBox:blockedRegions` KeyValue row, read through a
   60 s per-process memo; a failed or malformed read hides the boxes; with a list, a country that is
   absent, not two letters or XX is blocked); then the held rows per box kind
   (`readHeldItemCountsViaKysely` with `kysely-hot-reads-7` on), and for any, the kinds' definitions
   (`itemDefinition.findMany`); a kind of an event passes only the event's gate (`getEventBoxViewer`);
3. `countUnclaimedPrizes(id)` only with the `userMenuV2` flag on, degraded to 0;
4. `getPendingPlacementCounts({ ownerId: id })`, degraded to zeros: pending placements per surface;
5. `getPendingCollectionReviewCounts({ userId, levels: requestServableLevels(ctx), views:
   credentialViews(ctx) })`, degraded to zeros: the exclusions `resolveImageFeedAddonExclusions` resolves
   at the levels (the browsing-settings addons), then one Prisma.sql statement over the viewer's
   collections and MANAGE contributions (`reviewQueueVisibleTargetSql`).

The answer is `{ ...summarizeUnreadCounts(rows), pendingPlacements, pendingStickerPlacements,
pendingRemixSubmissions, pendingCollectionReviews, unopenedBoxes, unclaimedPrizes }`. createContext's
cache policy applies (nothing in the chain changes it).

### 35.2 What is served, and what is handed back

Served (`internal/checknotifications`, `computeCheckNotifications`): an unbatched GET with no input or
any envelope the shared decoder reads (the procedure has no input schema; the client's `authed` is
read past), from a signed-in session that is not a moderator, an API key's user or banned, the
`mysteryBox` and `userMenuV2` flags read per viewer from Flipt. The five parts run together, each with
Node's statements and Node's degrade-to-zero; the notification service is called through
`checknotifications.CountClient`, whose only method is `Count` and only path `POST /notifications/count`
(redirects are not followed). The property holds by construction: the client's transport is wrapped in a
guard that refuses, before sending, any request that is not a POST to exactly the configured count URL
(`check-notifications-count-refused`, an error naming no URL), and `Config.NotificationsToken` has one
reader, the client's wiring in `main.go` (`TestNotificationsTokenReadersLedger`). The transport is a
clone of the default keeping 16 idle connections per host, as feed-go's other upstreams do (the count
runs once per page load; the default's 2 would re-dial inside the 1.5 s attempt). The endpoint and token are `NOTIFICATIONS_ENDPOINT` and
`NOTIFICATIONS_TOKEN`, read at startup and never logged; either unset, the route is unconfigured. Each
part that degrades is counted in `feed_go_check_notifications_degraded_total{part}` (§35.4).

| Reason | Why |
|---|---|
| `check-notifications-off` | the switch is off (nothing is read) |
| `check-notifications-unconfigured` | no count client (`NOTIFICATIONS_ENDPOINT` or `NOTIFICATIONS_TOKEN` unset), replica or resolver wired |
| `method`, `input-envelope` | not a GET; a batch or an envelope the app reads differently |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `check-notifications-signed-out` | the procedure is protected (Node's 401) |
| `check-notifications-banned`, `check-notifications-api-key` | a banned session's context and an API key's NotificationsRead scope check and credential views are not modelled |
| `check-notifications-moderator` | the moderator's box viewer (event gates) and review exclusions are not modelled |
| `check-notifications-mystery-box-flag-unknown`, `check-notifications-user-menu-flag-unknown` | the viewer's flag could not be read (the box or prize count depends on it) |
| `check-notifications-region-header` | `cf-ipcountry` or `x-isuk` sent more than once (Node joins the values) or not ASCII (Node upper-cases with the Unicode rules) |
| `check-notifications-event-box` | a held box kind of an event: Node counts it only through the event's gate (registry, access, team), which is not ported |
| `check-notifications-blocked-regions` | a blocked-regions entry that is not ASCII (Node's Unicode trim and upper-case) |
| `check-notifications-count-redirect` | the count answered a 3xx (fetch follows it; this client calls no other path) |
| `check-notifications-count-refused` | the client's transport guard refused a request that was not a POST to exactly the count URL (only a defect builds one; nothing is sent) |
| `check-notifications-count-answer` | an answer Node's client throws a TypeError on (a 500): an empty body, not an array, an element not an object; or past 1 MiB |
| `check-notifications-count-category` | a category not keyed as this port keys it: not a string, not printable ASCII, `all`, `__proto__`, an array index |
| `check-notifications-count-value` | a count `Number()` reads otherwise than as a safe non-negative integer (null, a boolean, a fraction, a spaced or empty string), or a total past 2^53 - 1 |

The request's own budget ending is the `deadline` fallback, never a degraded zero. Each part's own
failure degrades as Node's does: the count after its attempts, any replica read of a part.

### 35.3 Flags and settings

`FEED_GO_SERVE_CHECK_NOTIFICATIONS` (default off). Every other env name of this route starts
`FEED_GO_CHECK_NOTIFICATIONS_` (none yet; the deletion clock's `check-notifications` label); the
service's `NOTIFICATIONS_ENDPOINT` and `NOTIFICATIONS_TOKEN` are read under the Node app's names, which
the deployment already provides. The route shares the serve slots, `FEED_GO_FALLBACK_URL` and the request
budget with the other public routes, and `check-notifications` is a `FEED_GO_HANDBACK_OFF` label. Traffic
reaches it only once the web client's Go transport (Flipt `feed-go-transport-check-notifications`, web
flag `feedGoTransportCheckNotifications`) and an exact-path edge route send
`/api/trpc-go/user.checkNotifications` here; nothing in this change does.

### 35.4 Parity evidence and known divergences

`testdata/golden/check-notifications/` (written by `gen-check-notifications.mjs`) holds per fixture the
viewer's flags and host, the count's attempts, the Prisma reads, the statements (text, arguments, rows or
a failure), the parts degraded and Node's answer as superjson and devalue: every part answered with the
boxes counted through their definitions; a count retried after a 503 with both flags off on the SFW host;
a count degraded after two 5xx in a blocked country; a count degraded on a 401 with no country; repeated
categories and a UK request in a blocked list; every replica read failing; no held boxes with a lowercase
country; an answer that is not JSON twice.
`src/server/services/__tests__/check-notifications.feed-go-golden.test.ts` runs the real handler over the
same answers and rows (the service faked at fetch) and requires the same calls and bytes;
`TestCheckNotificationsGolden` requires the same of this route, the count's path, body and token included;
`TestCountClientCallsOnlyCountPath` pins the only path the client ever requests, and
`TestCountTransportRefusesAllButCount` the transport guard that makes it hold;
`TestIntegrationServe` runs every statement on Postgres.

Known divergences, each accepted:

- **The Prisma reads are this port's own text.** The blocked-regions KeyValue read and the box
  definitions read are Prisma model calls; this port sends its own statement for the same rows
  (`BlockedRegionsSQL`, `DefinitionsSQL`), and the golden holds their arguments, not the engine's text;
- `kysely-hot-reads-7` is not read: the held-box statement is the Kysely one (the flag is on everywhere);
  off, Node's Prisma groupBy counts the same rows;
- the blocked-regions memo is this process's, as Node's is each pod's: a list edited in the last minute
  can be read differently here and there;
- the count's backoff jitter and the replica's instant differ between the two runtimes;
- **degraded zeros are counted here.** Node logs a failed count once (`notifications-request-failed`)
  and swallows the rest; this route counts each degraded part in
  `feed_go_check_notifications_degraded_total{feed_endpoint="check-notifications", part}` (seeded at 0).
  A part degrading here more than Node's does (a statement this port cannot scan) zeroes badges without
  an error: **at the 10% transport step the release owner reads
  `sum by (part) (rate(feed_go_check_notifications_degraded_total[5m]))` against the route's served
  rate, and stops the ramp on any part degrading above Node's own failure rate**;

## 36. `image.getGenerationData` (tRPC; served only behind `FEED_GO_SERVE_GENERATION_DATA`, default off)

An image's generation data (its prompt and settings, the resources it used, its tools and techniques):
one call per image opened in the image detail view. On the 2026-12-03 ranking it was about 1.97% of the
tRPC pool's active-JS CPU at ~33.8 calls/s, ~1.6 ms CPU per call. Measured 2026-12-05 17:11-18:11Z
(`civitai_app_trpc_caller_calls_total{path="image.getGenerationData"}` by `caller`): 24.2/s `session`,
9.4/s `api_key`, 1.6/s anonymous. It is in the web client's `NEVER_BATCH_PROCEDURES`, so it arrives as
an unbatched GET. It writes nothing. No shadow: parity is pinned by fixtures the running Node procedure
is checked against (§36.4).

### 36.1 What the Node path does

Router `image.getGenerationData` (`publicProcedure`, `.meta({ requiredScope: MediaRead })`, input
`getByIdSchema`, `{ id: number }`, no cache middleware) → `assertGenerationDataAccess(ctx)` (UNAUTHORIZED
for a signed-out viewer while `generationDataRequiresLogin` is on) → `getImageGenerationData({ id,
viewer: ctx })`:

1. `assertImageVisibleToViewer` with the owner-or-moderator viewer, the credential's moderator view, the
   viewer's `music` flag (`canSeeSongs(ctx.user)`) and `ownerSeesHeld` for a session: the visibility
   statement (the one `commentv3` and `tag.getVotableTags` run), then `amIBlockedByUser` from the
   viewer's cached blocked-by list. No row or a block: NOT_FOUND;
2. `viewerCanSeeImageMedia`: a block marker (`blockedFor`, a Blocked scan) refuses the media to everyone
   but a moderator and, on an exempt block, the owner; otherwise the owner sees it, and anyone else when
   the domain caps nothing or the rating is within the cap, else when they manage the post's collection
   (a read);
3. `getImageGenerationFields` (Kysely on the replica): `hideMeta`, `generationProcess`, `meta` (jsonb),
   `type`, the tools (a json aggregate ordered by priority) and the techniques;
4. `imageResourcesCache` (`packed:caches:image-resources:<id>`, a createCachedObject: ttl 8 h with
   stale-while-revalidate, a 30 s per-pod L1): the resources; a miss is looked up (on the primary while
   the image's lag flag is set or `image-resource-use-write` is on) and written back;
5. `getServedModelNames` (unless no resource, or the red site for a viewer not shown the SFW face): the
   models' faces (`listModelFaces` through Kysely with `kysely-hot-reads-7` on, else Prisma's read of the
   same columns); a model served its .com face is named by its `sfwName`, one served neutral by its type
   and its listed versions (a Prisma read);
6. `imageMetaOutput.safeParse(meta)` (any failure: no meta), `Clip skip` folded into `clipSkip`, then,
   unless `hideMeta`, `removeEmpty`; the media references are withheld (`withoutMediaReferences`) when
   the viewer may not see the media or a recorded source image (`viewerCanSeeSourceMedia`, reads per
   source);
7. the process (`meta.process ?? meta.type` behind an `engine`, else the column with ` + ControlNet`),
   the on-site `displayKeys` (`getGenerationDisplayKeys`: the generation graph), a song's remix rule
   (`imageMetadataCache`), and the answer `{ type, onSite, process, meta, displayKeys, resources, tools,
   techniques, external, canRemix, remixOfId, remixOfIds }`.

createContext's cache policy applies; nothing in the chain changes it for a session.

### 36.2 What is served, and what is handed back

Served (`internal/generationdata`, `computeGenerationData`): an unbatched GET with `{ id }` (the
client's `authed` accepted and ignored), the id a positive int4, from a signed-in session that is not an
API key's user, banned or a moderator, its `music` flag read from Flipt per viewer (`fliptuser`). The
visibility statement, the blocked-by list and the resources entry are read together; then the media
rule, the fields statement and, where a resource's model may be served another face, the faces
statement. Only shapes the port reproduces exactly are answered:

| Reason | Why |
|---|---|
| `generation-data-off` | the switch is off (nothing is read) |
| `generation-data-unconfigured` | no cache, replica, blocked-by reader or resolver wired |
| `method`, `input-envelope`, `input-invalid`, `input-unknown-key` | not a GET, a batch or an envelope the app reads differently; the schema's 400; a key zod strips other than `authed` |
| `generation-data-id` | an id that is not a positive int4 (not modelled) |
| `verified-bot`, `bearer-*`, `crawler-*`, `region-blocked`, `origin` | the gates every public tRPC route shares |
| `generation-data-signed-out` | Node refuses it while `generationDataRequiresLogin` is on and otherwise gives it the public TTL; the client sends signed-out browsers to `/api/trpc` |
| `generation-data-api-key`, `generation-data-banned` | a key's MediaRead scope, owner view and media rule, and a banned session's context, are not modelled |
| `generation-data-moderator` | another visibility statement and every image's media |
| `generation-data-music-flag-unknown` | the `music` flag could not be read; the visibility statement depends on it |
| `generation-data-image-not-visible`, `generation-data-owner-blocked` | Node's NOT_FOUND |
| `generation-data-prefs-miss`, `generation-data-prefs-unread` | another user's image and the viewer's blocked-by list not cached or not readable (Node reads the database and fills it) |
| `generation-data-media-blocked` | a block marker: Node withholds the media references, or for an exempt block the owner keeps them; neither is modelled |
| `generation-data-media-capped` | another user's image rated outside the domain cap: Node asks the post's collection managers, else withholds the media references |
| `generation-data-resources-miss` | the image-resources cache does not answer and the miss is not looked up here: `FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP` off, or a lookup gate refuses it (`image-resource-use-write` not known off, a debounce marker or a failed read, the image's lag flag). Node looks it up (on the primary under a lag flag) and writes it back |
| `generation-data-resources-lookup-failed` | the replica lookup of a miss failed |
| `generation-data-cache-id`, `generation-data-cache-value` | an entry filed under another id, or a record Node reads with a coercion |
| `generation-data-image-gone` | the fields statement found no row after the visibility statement did (Node's NOT_FOUND) |
| `generation-data-audio` | a song: the remix rule reads its metadata cache |
| `generation-data-level-prefs-unread` | a face is read and the viewer's saved browsing level holds a value JS reads otherwise |
| `generation-data-model-neutral` | a resource's model served neutral: Node names its versions from a Prisma read |
| `generation-data-comfy` | ComfyUI meta with `FEED_GO_GENERATION_DATA_COMFY` off; with it on, only a value the port does not model: a string JSON.parse would reject after the two replacements (Node then reads `{}`), or one `comfyMetaSchema` refuses (null, a non-object, a prompt or workflow that is not an object, nodes that are not a list of objects) |
| `generation-data-external` | an external source, whose URLs zod validates |
| `generation-data-source-images` | recorded source images: Node reads each source's visibility to decide the media references |
| `generation-data-on-site` | an on-site generation: its `displayKeys` run the generation graph. A deliberate, permanent hand-back: `getGenerationDisplayKeys` parses the meta through `generationHub` (`src/shared/form-graph`, 73 files, about 10.5k lines, and the `form-graph` engine), which is not worth a port for this route |
| `generation-data-meta-value` | a meta value the parse reads with a coercion, a default or a failure (a number as a string, a null where a string or number is read, a malformed nested record), a non-ASCII key where the ControlNet rule lower-cases keys, `__proto__` |
| `generation-data-value` | an answer value superjson writes otherwise than the writer here |

A failed statement is an error (`error` hand-back), as Node's is a 500. Content safety: every branch in
which Node would answer a viewer less than the stored meta (a block, a capped rating, unseen source
images, a hidden meta's prompt) is either reproduced (`hideMeta`, the visibility statement, the owner
block) or handed back; nothing is answered with more than Node's answer.

What that leaves served, measured read-only on 2026-12-05: of 20,000 recent posted images, 40.9% carry
on-site meta, 21.8% ComfyUI meta, 6.6% `hideMeta`, 4.0% recorded source images, none an external source;
36.6% are off-site meta that is neither ComfyUI nor hidden (the served shape, with the hidden ones). The
image-resources cache answered 39.7% of the reads all its callers made over the hour to 18:11Z (34.4/s
hits and 7.1/s notFound markers against 63.0/s misses, `civitai_app_cache_{hit,miss}_total`); this
procedure's own share is read from `feed_go_generation_data_resources_cache_total` once it serves.

### 36.3 Flags and settings

`FEED_GO_SERVE_GENERATION_DATA` (default off). `FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP` (default off):
look an image-resources miss up on the replica (§36.4). `FEED_GO_GENERATION_DATA_COMFY` (default off):
answer ComfyUI meta (§36.4). Every other env name of this route starts
`FEED_GO_GENERATION_DATA_` (the deletion clock's `generation-data` label; `FEED_GO_GENERATION_` alone is
other knobs'). Flipt: the viewer's `music` flag decides the visibility statement. `kysely-hot-reads-7`
picks only which client reads the faces; this port always sends the Kysely statement (Prisma's reads the
same columns and rows). `image-resource-use-write` matters only to a cache miss: with the lookup on it is read from `FLIPT_URL`
(the switch the public images endpoint's computation reads, a 1-minute staleness bound), and a miss is
looked up only while it reads off.
`generationDataRequiresLogin` refuses only signed-out viewers, who are handed back. The route shares the
serve slots, `FEED_GO_FALLBACK_URL` and the request budget with the other public routes, and
`generation-data` is a `FEED_GO_HANDBACK_OFF` label. Traffic reaches it only once the web client's Go
transport (Flipt `feed-go-transport-generation-data`) and an exact-path edge route send
`/api/trpc-go/image.getGenerationData` here; nothing in this change does.

### 36.4 Parity evidence and known divergences

`testdata/golden/generation-data/` (written by `gen-generation-data.mjs`) holds per fixture the instant,
the viewer, the host, the image-resources entry and the blocked-by field (packed as Node writes them),
the statements (text, arguments, rows; the fields and faces statements compiled by kysely itself, the
jsonb as Postgres prints it) and Node's answer as superjson and devalue: off-site A1111 meta with
`Clip skip`, a ControlNet key and the Hi-Res process, faces read for a mature viewer; the viewer's own
image with three faces (renamed, a complete mature face renamed, an empty .com name kept) and an
`engine`'s process; a hidden meta with a notFound marker on the green domain; a NULL meta; a meta that is
not an object; an `engine` with only a `type`, falsy strings dropped and array-index keys first; and the
two NOT_FOUNDs. `src/server/services/__tests__/generation-data.feed-go-golden.test.ts` runs the real
procedure body over the same entries and rows at the same instant and requires the same statements and
bytes; `TestGenerationDataGolden` requires the same of this route; `TestIntegrationFieldsVisibilityAndFaces`
runs the statements on Postgres. Every fixture's viewer holds no `music` flag (the app test cannot set
it without mocking a module of its own); the statement with it on is held by the comment-section-route
and votable-tags goldens.

Known divergences, each accepted:

- **A miss is looked up, not written back** (`FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP`). Measured over
  the first two hours at the 1% transport step, 39-54% of the calls reaching the cache missed it
  (10-minute and hourly windows), and resources-miss was the largest hand-back. Node's write-back
  fills only the image it answered, so the miss share is not expected to fall on its own; two hours
  cannot show a trend either way. With the switch on, a miss Node would write back (no key, an
  undecodable value) for an image with no `imageResource` lag flag, while `image-resource-use-write`
  reads off, is read on the replica with hydrate's text of `imageResourcesQuery` (the public images
  endpoint's, held to Node's rows and order by `image-resources.sql.behavior.test.ts`), its rows in row
  order. Each miss is read only after every other hand-back has passed, and the outcome is
  `lookup`. Nothing is written back, so the next call for the image reads the replica again until Node
  fills the entry. A debounce marker or a failed read stays handed back. Goldens
  `resources-miss-lookup` and `resources-miss-no-rows` hold the answer; the Node test answers the
  lookupFn's `$queryRaw` on the replica client from the fixture and fails on a primary read;
- **ComfyUI meta is read, not handed back** (`FEED_GO_GENERATION_DATA_COMFY`). `comfy` is parsed as
  imageMetaOutput's preprocess does: a string has its first `"workflow": undefined` replaced by
  `"workflow": {}` and its first `[NaN]` by `[]`, then JSON.parse. Then `comfyMetaSchema`: prompt and
  workflow only, other keys stripped; the prompt's and each node's keys in JS order; the workflow's
  nodes first, then its other keys. The process is the engine's, else `comfy`, with ` + ControlNet`
  for a non-empty `controlNets`. A string JSON.parse would reject is handed back rather than answered
  as Node's `{}`, because Go's parser and JS's are not proven to reject the same strings. Goldens:
  `comfy-string-controlnet`, `comfy-workflow-undefined-nan`, `comfy-object-engine`;
- **Reads in parallel.** The visibility statement, the blocked-by list and the cache entry are read
  together; Node reads the cache after the visibility check. On a NOT_FOUND this port has read one cache
  entry Node would not have; nothing is answered from it;
- a stale entry: Node serves it and refreshes it behind the answer; this port serves it without the
  refresh;
- superjson's `meta.referentialEqualities` and the per-caller headers every Go-served tRPC route lacks
  (§9). The route has no shadow: the fallback ledger by reason is what reads the flip.
