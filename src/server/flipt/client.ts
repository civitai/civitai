import { createFliptClient } from '@civitai/flipt';
import { env } from '~/env/server';
import { logToAxiom } from '../logging/client';
import { createCachedFlagGate } from '~/server/utils/cached-flag-gate';

export enum FLIPT_FEATURE_FLAGS {
  // Brake for apps under moderator impersonation, evaluated for the moderator. Off, missing or
  // unreadable: refused.
  APP_BLOCKS_IMPERSONATION = 'app-blocks-impersonation',
  // Brake for the membership plan-change confirmation. On: an in-place plan change goes ahead
  // when the confirmed amount due is missing or does not match the preview. Off, missing or
  // unreadable: the change is refused.
  MEMBERSHIP_PLAN_CHANGE_CONFIRM_BYPASS = 'membership-plan-change-confirm-bypass',
  // Creator Program: Buzz bought from Civitai (purchases, membership Buzz, redeemed Buzz codes)
  // counts as bankable for the buyer. Off, missing or unreadable: it does not, the earlier rule.
  CREATOR_PROGRAM_BOUGHT_BUZZ_BANKABLE = 'creator-program-bought-buzz-bankable',
  // The Crucible starting-image check job. Off, or Flipt unreadable: the job pauses and entries
  // wait unchecked; an enforce crucible's entries are then not accepted until it resumes.
  CRUCIBLE_STARTING_IMAGES_JOB = 'crucible-starting-images-job',
  // Variant: which judges the starting-image check runs (STARTING_IMAGE_JUDGE_PRESETS). Unknown,
  // missing or unreadable: `qwen`, the self-hosted judge alone.
  CRUCIBLE_STARTING_IMAGES_JUDGE = 'crucible-starting-images-judge',
  // Crucible check review queue. EVALUATED PER CRUCIBLE: entityId = the crucible id, NO context, so
  // turn it on for one crucible with an ENTITY_ID segment. Read with `readFliptBoolean` where an
  // unreadable flag must not report a whole queue.
  CRUCIBLE_CHECK_REVIEW_QUEUE = 'crucible-check-review-queue',
  // Variant `shadow` runs the crucible abuse check, and its attachment is the thresholds
  // (crucible-abuse-check/config.ts). Any other answer, a missing or unreachable flag included, is off.
  CRUCIBLE_ABUSE_CHECK = 'crucible-abuse-check',
  // Mirrors the `knightsApp` fliptKey (KNIGHTS_APP_FLIPT_FLAG) and the Knights app's own access flag.
  // Read here with no user for the server-side cutover from the old in-app game.
  KNIGHTS_APP = 'knights-of-new-order-app',
  // App Assistant direct preview, per user (segment): on, the runner's preview opens a direct
  // session served by the sandbox service's preview gateway; off (or missing), the dev tunnel as
  // before. Evaluated with the user's context; fails closed.
  APP_ASSISTANT_DIRECT_PREVIEW = 'app-assistant-direct-preview',
  // App Assistant session tracing (`~/server/services/app-assistant/session-tracing.service`). On:
  // each finished server-runner turn upserts its chat ↔ app link row and emits one ClickHouse
  // event, and a submit snapshots the linked chats. Off, missing or unreachable: every one of those
  // writes is a no-op. Reads (moderator-only) do not depend on it. BOOLEAN ONLY: evaluated with no
  // entity and no context, so a segment rule matches nothing. Create the key in Flipt (disabled)
  // before this deploys: a missing key logs an error on every eval (once per finished turn).
  APP_ASSISTANT_TRACING = 'app-assistant-tracing',
  // Mirrors the `articleRatingDispute` fliptKey in feature-flags.service.ts so
  // background paths (no request context) can gate on the same Flipt flag the
  // tRPC `isFlagProtected('articleRatingDispute')` endpoints use.
  ARTICLE_RATING_DISPUTE = 'article-rating-dispute',
  // Mirrors `ratingDispute`, for the scan-completion auto-approve of every other entity.
  RATING_DISPUTE = 'rating-dispute',
  // Kill switch for minting review sheet batches; off answers 503.
  REVIEW_BATCHES_MINT = 'review-batches-mint',
  // Percentage rollout keyed on the image id: the share of scanned images sampled.
  SHADOW_SEXUAL_PROMPT = 'shadow-sexual-prompt',
  // Remix sweep and post scan: an age-check hit goes to the external classifier instead of
  // blocking. Off when Flipt is unreachable.
  SHADOW_AGE_PROMPT = 'shadow-age-prompt',
  // Percentage rollout keyed on the file id: the share of files whose mini response leads with
  // the content-hash download url. Each file's url changes once over the ramp. Create the key in
  // Flipt (disabled is fine) before this deploys: a missing key evaluates false but logs an error
  // on every mini request.
  DOWNLOAD_HASH_URLS = 'download-hash-urls',
  // On: mini serves an upscaler pickle's stored architecture and precision. Off or missing: null
  // for both. Create the key (disabled) before this deploys: a missing key logs on every eval.
  UPSCALER_PICKLE_ARCHITECTURE = 'upscaler-pickle-architecture',
  // On: "more like this" stops capping results at the anchor image's level. Off or missing, the cap
  // holds. Create the key in Flipt (disabled) before this deploys: a missing key logs on every eval.
  SEMANTIC_SIMILAR_ANCHOR_CAP_OFF = 'semantic-similar-anchor-cap-off',
  // Enabled: every non-moderator semantic search is held at the safe levels (the containment
  // clamp). DISABLED LIFTS THE CLAMP: non-moderators search at their own browsing level. A missing
  // key, an evaluation error or no Flipt client all keep the clamp ON (`isNonModClampOn`).
  // Evaluated per viewer (user id): segment rollouts only, never a percentage (threshold) rollout.
  SEMANTIC_SEARCH_NONMOD_CLAMP = 'semantic-search-nonmod-clamp',
  // On: semantic searches send the search service the request id and the viewer's levels and
  // moderator status, and key the candidate cache on the guard's mode and version. Create the key
  // (disabled) before this deploys: a missing key logs on every eval.
  SEMANTIC_SEARCH_AUDIT = 'semantic-search-audit',
  // On: the image feed's feed-service call runs behind a circuit breaker, and an anonymous first
  // page the feed fails to answer is served from that pod's last good copy (10 min) instead of a
  // 503 (`~/server/services/feed-primary-degrade`). DEFAULT-OFF: `isFliptSync` returns null for an
  // unknown flag or an uninitialised client, which keeps every call going to the feed, as before.
  // Global boolean, read at most once per 5s per process (`createCachedFlagGate`).
  FEED_SERVICE_DEGRADE = 'feed-service-degrade',
  REDIS_CLUSTER_ENHANCED_FAILOVER = 'redis-cluster-enhanced-failover',
  // Reads the viewer's image reactions (`getUserReactionsForImages`) through Kysely-over-pg instead
  // of the Prisma query engine — an A/B of the engine's per-query CPU on one high-volume read.
  // DEFAULT-OFF: `isFlipt` returns false for an unknown flag or an unreachable Flipt, which keeps
  // the Prisma path. Both paths read the same replica and return the same rows.
  //
  // 🔴 BOOLEAN ONLY. Evaluated once per call with no entityId and no context (a single cached key,
  // so the gate adds no per-user cache churn on a hot path); a percentage rollout hashes the literal
  // 'global' and is 0% or 100%, and a segment rule matches nothing.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false is fine) BEFORE THIS CODE SERVES TRAFFIC,
  // and must not be deleted while it does. A MISSING key makes `evaluateBoolean` throw; the throw
  // bypasses the eval cache and `onEvalError` logs an error record — on every call of a
  // read issued on every signed-in image feed page. It still answers false (Prisma), but the log
  // flood and the uncached wasm eval also inflate the "off" baseline this flag exists to measure.
  //
  // 🔴 ON MOVES THE READ OFF PRISMA'S POOL ONTO THE SHARED `pgDbRead` POOL (kyselyRead is built
  // over it, src/server/db/kyselyDb.ts). Two properties of the ON state to check before flipping:
  //  - That pool's acquire wait is `DATABASE_CONNECTION_TIMEOUT`, whose default is 0 = WAIT FOREVER
  //    (packages/civitai-db/src/env.ts). Prisma's pool times out instead. So the environment must
  //    set a non-zero DATABASE_CONNECTION_TIMEOUT, or a saturated pool hangs these requests.
  //  - Failures surface as pg errors, not Prisma P2024/P1008, so `prismaErrorToTrpcCode` no longer
  //    maps a pool timeout to TIMEOUT.
  // The ON window therefore also changes `pgDbRead` contention, not only query-engine CPU.
  KYSELY_IMAGE_REACTIONS = 'kysely-image-reactions',
  // The reads in packages/civitai-db-queries/src/hot-reads-7.db.ts, through Kysely instead of Prisma.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC. A missing
  // key makes `evaluateBoolean` throw, bypass the eval cache and log an error on every call — and
  // several of these reads run on most feed pages.
  //
  // 🔴 ON MOVES THESE READS OFF PRISMA'S POOLS ONTO `pgDbRead`. Its acquire wait is
  // `DATABASE_CONNECTION_TIMEOUT`, default 0 = WAIT FOREVER (packages/civitai-db/src/env.ts), so the
  // environment must set a non-zero value before flipping. Failures surface as pg errors, not
  // Prisma P2024/P1008.
  KYSELY_HOT_READS_7 = 'kysely-hot-reads-7',
  // The reads in packages/civitai-db-queries/src/hot-reads-8.db.ts, through Kysely instead of Prisma.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC. A missing
  // key makes `evaluateBoolean` throw, bypass the eval cache and log an error on every call, and
  // the storyline read runs on most feed pages.
  //
  // 🔴 ON MOVES THESE READS OFF PRISMA'S POOLS ONTO `pgDbRead`. Its acquire wait is
  // `DATABASE_CONNECTION_TIMEOUT`, default 0 = WAIT FOREVER (packages/civitai-db/src/env.ts), so the
  // environment must set a non-zero value before flipping. Failures surface as pg errors, not
  // Prisma P2024/P1008.
  KYSELY_HOT_READS_8 = 'kysely-hot-reads-8',
  // The user profile read (`getUserWithProfile`, userProfile.get) through
  // packages/civitai-db-queries/src/hot-reads-9.db.ts: one Kysely statement in place of Prisma's
  // one per relation. Evaluated with no entity id, once per call.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC. A missing
  // key makes `evaluateBoolean` throw, bypass the eval cache and log an error on every call, and
  // this read runs on every profile page view.
  //
  // 🔴 ON MOVES THIS READ OFF PRISMA'S PRIMARY POOL ONTO `pgDbWrite` (kyselyWrite), keeping it on
  // the primary as the Prisma read is. That pool's acquire wait is `DATABASE_CONNECTION_TIMEOUT`,
  // default 0 = WAIT FOREVER (packages/civitai-db/src/env.ts), so the environment must set a
  // non-zero value before flipping. Failures surface as pg errors, not Prisma P2024/P1008; a
  // missing user still rejects with P2025 (NOT_FOUND).
  KYSELY_HOT_READS_9 = 'kysely-hot-reads-9',
  // The collection read (`getCollectionById`: collection.getById, the collection pages, home
  // blocks, the v1 collection endpoints) through packages/civitai-db-queries/src/hot-reads-10.db.ts:
  // one Kysely statement in place of Prisma's one per relation. Evaluated with no entity id, once
  // per call.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC. A missing
  // key makes `evaluateBoolean` throw, bypass the eval cache and log an error on every call, and
  // this read runs on every collection page view.
  //
  // 🔴 ON MOVES THIS READ OFF PRISMA'S POOLS ONTO `pgDbRead` (kyselyRead), or `pgDbWrite`
  // (kyselyWrite) when the replication-lag check sent the Prisma read to the primary. Those pools'
  // acquire wait is `DATABASE_CONNECTION_TIMEOUT`, default 0 = WAIT FOREVER
  // (packages/civitai-db/src/env.ts), so the environment must set a non-zero value before
  // flipping. Failures surface as pg errors, not Prisma P2024/P1008; a missing collection still
  // throws NOT_FOUND.
  KYSELY_HOT_READS_10 = 'kysely-hot-reads-10',
  // `getModelsWithVersions`' four per-page reads as one Kysely statement (hot-reads-11.db.ts).
  //
  // 🔴 ON MOVES THESE READS OFF PRISMA'S REPLICA POOL ONTO `pgDbRead` (kyselyRead), still the
  // replica. That pool's acquire wait is `DATABASE_CONNECTION_TIMEOUT` (default 0); with
  // IS_DATAPACKET set, getClient (src/server/db/db-helpers.ts) turns 0 into 5s, and without it 0
  // means WAIT FOREVER, so such an environment must set a non-zero value before flipping.
  // Failures surface as pg errors, not Prisma P2024/P1008.
  KYSELY_HOT_READS_11 = 'kysely-hot-reads-11',
  // `userWithCosmeticsSelect` (the user, profile picture and equipped cosmetics) as one Kysely
  // statement on `model.getSimple` and `resourceReview.getInfinite` (hot-reads-12.db.ts).
  //
  // 🔴 ON MOVES THESE READS OFF PRISMA'S POOLS ONTO `pgDbRead` (kyselyRead), or `pgDbWrite`
  // (kyselyWrite) when the replication-lag check sent `model.getSimple` to the primary. Those
  // pools' acquire wait is `DATABASE_CONNECTION_TIMEOUT` (default 0); with IS_DATAPACKET set,
  // getClient (src/server/db/db-helpers.ts) turns 0 into 5s, and without it 0 means WAIT FOREVER,
  // so such an environment must set a non-zero value before flipping. Failures surface as pg
  // errors, not Prisma P2024/P1008.
  KYSELY_HOT_READS_12 = 'kysely-hot-reads-12',
  // Hot raw `$queryRaw` reads run unchanged through `queryPrismaSql` (the same statement and
  // parameters, executed over the pg pools instead of the Prisma query engine); the switch, and
  // what differs between the executors, are in `~/server/services/hot-reads-13.reads`. Boolean,
  // evaluated with no entity id; a missing key reads as off.
  //
  // 🔴 ADD THE KEY TO FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC, so the Flipt
  // client does not log an unknown-key error on every evaluation.
  //
  // 🔴 ON MOVES THESE READS OFF PRISMA'S POOLS ONTO `pgDbRead` (kyselyRead), or `pgDbWrite`
  // (kyselyWrite) where the Prisma read used dbWrite. Those pools' acquire wait is
  // `DATABASE_CONNECTION_TIMEOUT` (default 0); with IS_DATAPACKET set, getClient
  // (src/server/db/db-helpers.ts) turns 0 into 5s, and without it 0 means WAIT FOREVER, so such an
  // environment must set a non-zero value before flipping. Failures surface as pg errors, not
  // Prisma P2024/P1008.
  KYSELY_HOT_READS_13 = 'kysely-hot-reads-13',
  // The hot raw reads listed in `~/server/services/hot-reads-14.reads` run through `queryPrismaSql`,
  // as KYSELY_HOT_READS_13's do. Boolean, evaluated with no entity id; a missing key reads as off.
  //
  // 🔴 ADD THE KEY TO FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC, so the Flipt
  // client does not log an unknown-key error on every evaluation.
  //
  // 🔴 ON MOVES THESE READS OFF PRISMA'S POOLS ONTO `pgDbRead` (kyselyRead), or `pgDbWrite`
  // (kyselyWrite) where the Prisma read used dbWrite (the two entity cache fills always do, and the
  // content counts do on a refresh). The same acquire-wait note as KYSELY_HOT_READS_13 applies.
  KYSELY_HOT_READS_14 = 'kysely-hot-reads-14',
  // The review list reads listed in `~/server/services/hot-reads-15.reads` run through
  // `queryPrismaSql`, as KYSELY_HOT_READS_13's do. Boolean, evaluated with no entity id; a missing
  // key reads as off.
  //
  // 🔴 ADD THE KEY TO FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC, so the Flipt
  // client does not log an unknown-key error on every evaluation.
  //
  // 🔴 ON MOVES THESE READS OFF PRISMA'S POOLS ONTO `pgDbRead` (kyselyRead): all four read the
  // replica. The same acquire-wait note as KYSELY_HOT_READS_13 applies.
  KYSELY_HOT_READS_15 = 'kysely-hot-reads-15',
  // ON skips `getImagesForModelVersionCache`'s per-entry tag lookup, which is keyed by model
  // version ids as if they were image ids (so a hit attaches an unrelated image's tags) and whose
  // result no consumer reads. Evaluated without a user id on every call.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC — a missing
  // key makes `evaluateBoolean` throw and log on every call.
  MODEL_VERSION_IMAGES_SKIP_TAGS = 'model-version-images-skip-tags',
  // ON skips `getModelHandler`'s read of the owner's posts on the versions (`modelVersions[].posts`)
  // when the viewer is neither the owner nor a moderator, returning `posts: []` on every version —
  // what an owner with no posts gets. Every client reader of that field is owner- or
  // moderator-only (the publish/republish buttons, the version list's problem icons and menu, the
  // model wizard). Owners and moderators are unchanged. Boolean, evaluated with no entityId, and
  // only for a viewer who is neither.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC — a missing
  // key makes `evaluateBoolean` throw and log on every call.
  MODEL_GETBYID_SKIP_OWNER_POSTS = 'model-getbyid-skip-owner-posts',
  // On: model descriptions are served as stored. Off: images not linked to the model and cleared
  // by a scan, and off-site images, are removed for readers (`servedModelDescriptions`; feed-go
  // `v1models` reads the same key). Fails closed: an unknown key or an unreachable Flipt reads off.
  // Create it ON before the code deploys; turn it off only once the description backfill is read back.
  MODEL_DESCRIPTION_MEDIA_RAW = 'model-description-media-raw',
  // ON caches "this entity wears no frame" in the per-entity frame caches (`cosmeticEntityCaches`
  // in ~/server/redis/caches) for an hour, instead of re-querying the primary for every frameless
  // id on every page. OFF reads them uncached, as before, and ignores any marker
  // written while it was on. Boolean, evaluated with no entity id, once per frame-cache fetch.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC — a missing
  // key makes `evaluateBoolean` throw and log on every call, on every feed page.
  FRAME_CACHE_NEGATIVE = 'frame-cache-negative',
  // ON caches "user has none" for the profile counters (bounty, bounty entry, 3D model, comic,
  // has-received-reviews) for an hour. OFF ignores any marker written while on.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC — a missing
  // key makes `evaluateBoolean` throw and log on every call, on every profile view.
  USER_CONTENT_COUNT_CACHE_NEGATIVE = 'user-content-count-cache-negative',
  // ON caches a signed-in user's targeted-announcement membership ("member of none" included),
  // versioned by the live targeted announcements, so a target change reads fresh. OFF queries it
  // on every request while a targeted announcement is live.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC — a missing
  // key makes `evaluateBoolean` throw and log on every call while a targeted announcement is live.
  ANNOUNCEMENT_MEMBERSHIP_CACHE = 'announcement-membership-cache',
  // ON serves `getImageContestCollectionDetails` from the shared Redis cache instead of the per-pod
  // LRU. Boolean, evaluated with no entityId, so a per-user or percentage rollout is all-or-nothing.
  //
  // Needs its key in flag state (enabled: false) BEFORE this code serves traffic: a missing key
  // makes evaluateBoolean throw and log on every call.
  CONTEST_COLLECTION_ITEMS_REDIS_CACHE = 'contest-collection-items-redis-cache',
  // Per-process (L1) cache switches, one per cache, so each can be A/B'd and rolled back alone.
  // Read through `~/server/redis/l1-switches`, which holds their TTL values; a missing key reads as
  // off. Add each key (enabled: false) to flag state before flipping it.
  //
  // Gates the longer `basic-tags` (tagCache) L1 TTL.
  BASIC_TAGS_L1_LONG_TTL = 'basic-tags-l1-long-ttl',
  // Gates an L1 in front of the `cosmetics2` catalog cache (cosmeticCache).
  COSMETICS_L1 = 'cosmetics-l1',
  // Gates the larger `tag-ids-for-images` (tagIdsForImagesCache) L1 tier: longer TTL AND more entries.
  TAG_IDS_FOR_IMAGES_L1_LARGE = 'tag-ids-for-images-l1-large',
  // Batches the per-command `redis_command_duration_seconds` observations into a local accumulator
  // flushed at scrape (same series, same values; see @civitai/telemetry/redis-command-metrics).
  // Boolean, no entity, read at most once per 5s per process. A missing key reads as off.
  REDIS_COMMAND_METRICS_BATCHED = 'redis-command-metrics-batched',

  GIFT_CARD_VENDOR_WAIFU_WAY = 'gift-card-vendor-waifu-way',
  GIFT_CARD_VENDOR_LEWT_DROP = 'gift-card-vendor-lewt-drop',
  GIFT_CARD_VENDOR_CRYPTO = 'gift-card-vendor-crypto',
  // The stop button for `delete-old-training-data`'s S3 deletes. Default-OFF by
  // construction: isFlipt returns false for an unknown flag or an unreachable Flipt,
  // so the purge stays dormant until someone turns it on deliberately.
  TRAINING_DATA_PURGE = 'training-data-purge',
  // Resolve every row and log what WOULD be deleted, without deleting it. Also default-off, which
  // means it cannot make the purge safer on its own — the operator procedure is to turn this ON
  // FIRST, then the purge, read a night's output, and only then turn this off. Written down on
  // DELETE_OLD_TRAINING_DATA_MAX_ROWS_PER_PASS because a two-flag order that nobody records is a
  // trap rather than a safeguard.
  TRAINING_DATA_PURGE_DRY_RUN = 'training-data-purge-dry-run',
  // A variant flag whose key is the row count for one pass (e.g. "20"); unset, the full cap.
  TRAINING_DATA_PURGE_CAP = 'training-data-purge-cap',
  // Both default off and must exist in Flipt (disabled) before deploy. Locate: the storage resolver's
  // `/locate` lookup, turned on once that route is live. Delete: deletes in purge-replaced-files'
  // deleted-files branch; off, that branch only reports what it would delete. A row a person confirmed
  // deleting by hand is still dropped once the lookup finds every place empty.
  STORAGE_RESOLVER_LOCATE = 'storage-resolver-locate',
  DELETED_FILE_PURGE_DELETE = 'deleted-file-purge-delete',
  AI_TOOLKIT_SD15 = 'ai-toolkit-sd15',
  AI_TOOLKIT_SDXL = 'ai-toolkit-sdxl',
  AI_TOOLKIT_FLUX = 'ai-toolkit-flux',
  AI_TOOLKIT_HUNYUAN = 'ai-toolkit-hunyuan',
  AI_TOOLKIT_WAN = 'ai-toolkit-wan',
  FLUX2_TRAINING = 'flux2-training',
  ZIMAGE_TURBO_TRAINING = 'zimage-turbo-training',
  ZIMAGE_BASE_TRAINING = 'zimage-base-training',
  FLUX2_KLEIN_TRAINING = 'flux2-klein-training',
  LTX2_TRAINING = 'ltx2-training',
  LTX23_TRAINING = 'ltx23-training',
  LTX25_TRAINING = 'ltx25-training',
  CHALLENGE_PLATFORM_ENABLED = 'challenge-platform-enabled',
  // Gates every non-legacy judging engine. Default-off, so a challenge whose `judgingEngine`
  // column points at the pairwise ladder still runs the legacy absolute path until this is on.
  CHALLENGE_PAIRWISE_JUDGING = 'challenge-pairwise-judging',
  // Daily challenge plan (daily-plan.ts). Both default-off: off/unknown/unreachable gives the fixed
  // rubric and default judge. SCHEDULE enables calendar entries; ROTATION picks a rubric set by
  // date for any day without an applied entry.
  DAILY_CHALLENGE_SCHEDULE = 'daily-challenge-schedule',
  DAILY_CHALLENGE_RUBRIC_ROTATION = 'daily-challenge-rubric-rotation',
  // Generated covers for system dailies (challenge-cover-gen.ts). Default-off: off, unknown or
  // unreachable leaves the showcase copy as the cover and the cover job idle.
  DAILY_CHALLENGE_GENERATED_COVER = 'daily-challenge-generated-cover',
  // Streams the two large evidence archives straight to object storage instead of staging them
  // on the container's local scratch volume first. DEFAULT-OFF — `isFlipt` returns false for an
  // unknown flag or an unreachable Flipt, which leaves the long-standing disk-staging path in
  // charge. Evaluated ONCE per report, never per archive, so a mid-report flip cannot produce a
  // bundle assembled two different ways. Flip OFF to roll back without a deploy; the disk path
  // is kept intact and reachable for exactly that reason.
  CSAM_ARCHIVE_STREAM_UPLOAD = 'csam-archive-stream-upload',
  // Where the evidence archive job runs. ON: in the app's hourly job. OFF: in the separate
  // archiver, so the app job only stamps reports with no user. 🔴 NOT default-off: read with
  // `isFliptSync`, an unreadable flag (no client yet, an evaluation error, a missing key) counts as ON.
  // Created ON in Flipt before the deploy that reads it.
  EVIDENCE_ARCHIVE_IN_APP = 'evidence-archive-in-app',
  // Preserving generator evidence: a blob the generator withholds is copied by the orchestrator to a
  // presigned upload on the evidence store, then read back. DEFAULT-OFF: `isFlipt` returns false for an
  // unknown flag or an unreachable Flipt, which records such a blob as unreadable.
  GENERATOR_EVIDENCE_COPY_WITHHELD = 'generator-evidence-copy-withheld',
  COMIC_CREATOR = 'comic-creator',
  GENERATION_PRESETS = 'generation-presets',
  GENERATION_TESTING = 'generation-testing',
  GENERATION_EXPERIMENTAL = 'generation-experimental',
  AI_TOOLKIT_DEFAULT_SD = 'ai-toolkit-default-sd',
  ENHANCED_COMPATIBILITY_SDCPP = 'enhanced-compatibility-sdcpp',
  IMAGE_INDEX_FEED = 'image-index-feed',
  // Takedown CDN sync: the `cdn-access-sync` and `cdn-access-reconcile` jobs. Ships dark.
  CDN_ACCESS_SYNC = 'cdn-access-sync',
  // Within it, the retraction of hard-deleted urls' derived public copies. Ships dark; off, the
  // deletes are still recorded and retracted once it is on.
  CDN_ACCESS_RETRACT_HARD_DELETES = 'cdn-access-retract-hard-deletes',
  // A deleted image's ingestion scan workflow is deleted with it. Ships dark.
  IMAGE_DELETE_SCAN_WORKFLOW = 'image-delete-scan-workflow',
  // `update-nsfw-levels` re-rates the articles of an image deleted or blocked outside the editor
  // (JobQueueType.UpdateArticleImages). Off, or Flipt unreadable: those rows wait.
  ARTICLE_RERATE_ON_IMAGE_CHANGE = 'article-rerate-on-image-change',
  // The data platform's signed author erasures (/api/webhooks/feature-pages-author-erase). Read with
  // no user: on is `enabled` true. Off, or missing: the endpoint answers 503.
  FEATURE_PAGES_AUTHOR_ERASE = 'feature-pages-author-erase',
  // The recipe runner loop job and its reconciler mirror (shadow recipe runs on data.civitai.com).
  // Read with no user, so on is `enabled` true; unknown or unreachable reads as off.
  RECIPE_RUNNER_LOOP = 'recipe-runner-loop',
  // The weekly missed-notification digest email (`missed-notification-digest` job), evaluated per user.
  MISSED_NOTIFICATION_DIGEST = 'missed-notification-digest',
  // Percentage by user id: which accounts created before `MISSED_DIGEST_DEFAULT_ON_FROM` get the digest
  // without opting in. Create it (disabled) before the deploy: a missing key logs an error per user.
  MISSED_NOTIFICATION_DIGEST_OLDER_ACCOUNTS = 'missed-notification-digest-older-accounts',
  // The `tree-farm-post-event` job; off, missing or unreadable: it does nothing. Leave it on until
  // claims close: grants still write unlimited copies, and only a later run gives them their 100.
  TREE_FARM_2026_POST_EVENT = 'tree-farm-2026-post-event',
  // The "see it on civitai.red" pointer for a training dataset .com refuses for its rating
  // (`trainingDataPublicView`). Off, missing or unreachable: no pointer, the dataset is absent as
  // before. BOOLEAN ONLY: evaluated with no entity and no context.
  TRAINING_DATA_RED_POINTER = 'training-data-red-pointer',
  // Routes ImageResourceNew reads to the writer (primary) instead of the read
  // replica while the DataPacket replica is missing historical backfill rows
  // for imageId < ~110M. Flip off once backfill is complete.
  IMAGE_RESOURCE_USE_WRITE = 'image-resource-use-write',
  // Global kill-switch: when on, getDbWithoutLag routes every lag-aware read to
  // primary regardless of per-id Redis flags. Use during an elevated rep-lag
  // incident so RAW reads (e.g. reaction toggles) stay consistent without
  // paying the per-flag Redis write/read cost.
  HIGH_REPLICATION_LAG_MODE = 'high-replication-lag-mode',
  LICENSING_FEE = 'licensing-fee',
  WILDCARDS = 'wildcards',
  // OFF switch for the anti-hang deadlines on server-side outbound fetches
  // (`fetchTimeoutSignal` / `outboundFetch`). The deadlines are ON unless this
  // reads explicitly true; null (absent flag, uninitialised client) keeps them.
  // Replaces the retired opt-in `hot-path-fetch-timeouts`, whose value no longer
  // has any effect.
  OUTBOUND_FETCH_TIMEOUTS_OFF = 'outbound-fetch-timeouts-off',
  // Upload bytes check OFF switch; unknown flag or unreachable Flipt keeps the check on. Create the
  // key (enabled: false) first, or every check logs an eval error.
  UPLOAD_BYTES_CHECK_OFF = 'upload-bytes-check-off',
  // getAvailableOAuthProviders: serve an expired provider list at once and refresh it in the
  // background, and skip the hub for 30s after a failed fetch. DEFAULT-OFF: null (absent flag,
  // uninitialised client) keeps the plain behaviour, a bounded refetch that falls back to the last
  // list on failure.
  OAUTH_PROVIDERS_SERVE_STALE = 'oauth-providers-serve-stale',
  // Offline access as a separate OAuth grant. Also read by the auth hub (apps/auth
  // OFFLINE_GRANT_FLAG, same key). Here: an OAuth token's orchestrator work is held to its consent's
  // Buzz cap, whichever grant minted the token (orchestrator/offline-spend-cap.ts). Global boolean,
  // DEFAULT-OFF: a missing key or an unreachable Flipt reads false, today's behaviour.
  OAUTH_OFFLINE_GRANT = 'oauth-offline-grant',
  // An OAuth app whose consent sets no Buzz cap is held to a default daily cap: the user's
  // `apps.buzz-daily` plan cap. Global boolean, DEFAULT-OFF: a missing key or an unreachable Flipt
  // reads false, which serves no default (today's behaviour).
  OAUTH_DEFAULT_CAP = 'oauth-default-cap',
  // Delegated agent access to one App Block, per user. DEFAULT-OFF: a missing key or an unreachable
  // Flipt refuses.
  BLOCK_DELEGATE_MINT = 'block-delegate-mint',
  // A personal API key with a Buzz limit, used by its own user, is sent to the orchestrator as itself
  // instead of the user's System token, so its limit also applies to generation through civitai.com
  // (orchestrator/offline-spend-cap.ts). Global boolean, DEFAULT-OFF: a missing key or an unreachable
  // Flipt reads false, today's behaviour.
  USER_KEY_BUZZ_LIMIT_PROXY = 'user-key-buzz-limit-proxy',
  // Counts personal API key authentications by transport, key format, route group and client family
  // (civitai_personal_key_auth_total), and adds query-transport keys and users to the daily
  // HyperLogLogs (src/server/auth/personal-key-auth-metrics.ts). Measurement only: authentication is
  // the same either way. Also read by the Go feed service (apps/feed-go, same key). Global boolean,
  // read at most once per 5s per process; DEFAULT-OFF: a missing key or an unreachable Flipt reads
  // false.
  PERSONAL_KEY_AUTH_METRICS = 'personal-key-auth-metrics',
  // Variant: `shadow` | `enforce`; any other answer, a missing flag or an error included, is off (no
  // Redis work). Throttles repeated failed API-key authentication per client address and network:
  // `shadow` counts and records what it would throttle, `enforce` answers 429 to a throttled source's
  // API-key requests. Read by src/server/auth/api-key-auth-throttle.ts; limits in the
  // API_KEY_AUTH_FAILURE_* env settings.
  API_KEY_AUTH_THROTTLE = 'api-key-auth-throttle',
  // Writes superjson tRPC responses with `fastSuperjsonSerialize` (same output, cheaper walk)
  // instead of `superjson.serialize`. DEFAULT-OFF: `isFliptSync` returns null for an unknown flag
  // or an uninitialized client, which keeps `superjson.serialize`. Global boolean, evaluated with
  // no entity or context. See `responseWriteSerialize`.
  TRPC_FAST_SUPERJSON_WRITE = 'trpc-fast-superjson-write',
  // With TRPC_FAST_SUPERJSON_WRITE on, lets the fast walk handle a shared (non-circular) object
  // reference instead of bailing to `superjson.serialize` (same output either way). DEFAULT-OFF.
  // Global boolean, read at most once per 5s per process (`createCachedFlagGate`).
  TRPC_FAST_SUPERJSON_SHARED_REFS = 'trpc-fast-superjson-shared-refs',
  // One shared `user` object per creator in the image.getInfinite / image.getImagesAsPostsInfinite
  // responses, so devalue writes each creator once (decoded shape unchanged). DEFAULT-OFF. Global
  // boolean, read at most once per 5s per process. A no-op unless TRPC_FAST_SUPERJSON_SHARED_REFS
  // is on too (the fast walk would bail on the shared users). See `feed-shared-users.ts`.
  IMAGE_FEED_SHARED_USERS = 'image-feed-shared-users',
  // NO READER: mirrored image.getImagesAsPostsInfinite, whose Node implementation is deleted (the Go
  // feed service computes it; the procedure forwards there). Declared only because ports/manifest.json
  // still names it as that port's shadow flag (status `ramp` requires one); the sign-off edit that
  // moves the port to `go-only` removes this entry with it. Turning it on does nothing.
  FEED_GO_SHADOW = 'feed-go-shadow',
  // NO READER: mirrored the public REST `GET /api/v1/images`, whose Node implementation is deleted
  // (the Go feed service computes it; the route forwards there). Declared only because
  // ports/manifest.json still names it as that port's shadow flag; the sign-off edit that moves the
  // port to `go-only` removes this entry with it. Turning it on does nothing.
  FEED_GO_SHADOW_V1_IMAGES = 'feed-go-shadow-v1-images',
  // Mirror sampled `image.getInfinite` requests (raw input, the headers the answer depends on,
  // Node's superjson envelope) to feed-go's `/internal/shadow/image.getInfinite`. Its own flag so
  // this procedure is enabled separately; shares FEED_GO_SHADOW_URL, the sample rate and the
  // in-flight cap with the other mirrored routes, with its own per-second bucket. Default OFF.
  // See `src/server/trpc/feed-go-shadow.ts`.
  FEED_GO_SHADOW_INFINITE = 'feed-go-shadow-infinite',
  // NO READER: mirrored model.getAll, whose Node implementation is deleted (the Go feed service
  // computes it; the procedure forwards there). Declared only because ports/manifest.json still names
  // it as that port's shadow flag; the sign-off edit that moves the port to `go-only` removes this
  // entry with it. Turning it on does nothing.
  FEED_GO_SHADOW_MODEL_GET_ALL = 'feed-go-shadow-model-getall',
  // The model and post pages' getServerSideProps ask feed-go's internal SSR serve endpoint for
  // their `image.getInfinite` prefetch and seed the dehydrated state with its answer, running Node's
  // resolver only when feed-go hands the request back, times out or fails. DEFAULT-OFF: `isFliptSync`
  // returns null for an unknown flag or an uninitialized client, which keeps Node's resolver.
  // Evaluated per request (user id, or one of a fixed set of anonymous buckets) so a percentage
  // rollout splits traffic; the only serving gate (also needs FEED_GO_SHADOW_URL on the pool).
  // See `src/server/trpc/feed-go-ssr-prefetch.ts`.
  FEED_GO_SSR_PREFETCH_INFINITE = 'feed-go-ssr-prefetch-infinite',
  // Boolean, default off: a page's `user.getCreator` prefetch (the model page's creator card) asks
  // feed-go's internal SSR serve endpoint first, per request entity (the user id or an anonymous
  // bucket). Also needs FEED_GO_SHADOW_URL on the pool and FEED_GO_USER_CREATOR_SERVE_SSR on feed-go
  // (off there, every call is handed back). See `src/server/trpc/feed-go-ssr-prefetch.ts`.
  FEED_GO_SSR_PREFETCH_USER_CREATOR = 'feed-go-ssr-prefetch-user-creator',
  // Boolean, default off: a page's `hiddenPreferences.getHidden` prefetch asks feed-go's internal SSR
  // serve endpoint first, per request entity. Also needs FEED_GO_SHADOW_URL on the pool and
  // FEED_GO_HIDDEN_PREFS_SERVE_SSR on feed-go. See `src/server/trpc/feed-go-ssr-prefetch.ts`.
  FEED_GO_SSR_PREFETCH_HIDDEN_PREFS = 'feed-go-ssr-prefetch-hidden-prefs',
  // Boolean, default off: the image page's `image.getGenerationData` prefetch (/images/[imageId] and
  // /api/page-data/images/[imageId]) asks feed-go's internal SSR serve endpoint first, per request
  // entity, for a signed-in non-moderator page only. Also needs FEED_GO_SHADOW_URL on the pool and
  // FEED_GO_GENERATION_DATA_SERVE_SSR on feed-go (off there, every call is handed back). See
  // `src/server/trpc/feed-go-ssr-prefetch.ts`.
  FEED_GO_SSR_PREFETCH_GENERATION_DATA = 'feed-go-ssr-prefetch-generation-data',
  // The store grid's and the public REST list's reads of the app store's listings read model
  // (app-index-go `GET /listings`). Variant: `shadow` (serve the database, compare off the response
  // path) | `serve` (serve the read model where it can answer, the database otherwise); any other
  // answer, a missing flag included, is the database alone. Evaluated for the global entity with
  // the context `surface` (`grid` | `rest_list`), at most once per 5s per process; also needs
  // APP_INDEX_URL and APP_INDEX_VIEWER_KEY. See `readReadModelMode` in
  // `src/server/services/blocks/app-listings-read-model-shadow.service.ts`.
  APP_LISTINGS_READ_MODEL = 'app-listings-read-model',
  // Shadow reads of App Storage lists through the shared app-data service (apps/app-data-go): a
  // sampled own-collection private list an app block reads is also asked of app-data-go
  // (registry-only), off the response path, and the two answers are compared
  // (`app_data_shadow_*`). The REST answer is always the one served. DEFAULT-OFF. EVALUATED PER
  // APP: entityId = the app block id (`apb_…`), context `{ blockId }` (the app's slug), so a
  // segment can name apps by either. Also needs APP_DATA_SHADOW_URL. See
  // `src/server/services/apps/app-data-shadow.service.ts`.
  //
  // 🔴 THE KEY MUST EXIST IN FLAG STATE (enabled: false) BEFORE THIS CODE SERVES TRAFFIC WITH
  // APP_DATA_SHADOW_URL SET. A missing key makes `evaluateBoolean` throw, bypass the eval cache and
  // log an error on every call, and with the URL set every eligible App Storage list reads it.
  APP_DATA_REGISTRY_SHADOW = 'app-data-registry-shadow',
  // The App Storage writes cutover: while on for an app, the page-run block token mint answers
  // with `appData: { url, slug }`, which the run host forwards in BLOCK_INIT, and the app's SDK
  // then sends its own collections and `info()` to the app-data service instead of the site.
  // EVALUATED PER APP like the shadow flag above: entityId = the app block id (`apb_…`), context
  // `{ blockId }`. Also needs APP_DATA_SERVICE_PUBLIC_URL; unset, the flag is never read. See
  // `src/server/services/apps/app-data-writes-routing.ts` (which spells the key as
  // APP_DATA_WRITES_VIA_SERVICE_FLAG; a test pins the two equal).
  //
  // DEFAULT-OFF and SILENT: read with `getFliptBoolean` (after any local override), so a missing
  // key, an evaluation error or an unreachable Flipt all read as off WITHOUT an error log. It is
  // read on every page-run mint, and a log line per mint would be a storm. Create the key
  // (enabled: false) anyway: a missing key also skips the eval cache.
  APP_DATA_WRITES_VIA_SERVICE = 'app-data-writes-via-service',
  // Mirror sampled `model.getAssociatedResourcesCardData` requests (raw input, the headers the answer
  // depends on, Node's superjson envelope) to feed-go's
  // `/internal/shadow/model.getAssociatedResourcesCardData`. Its own flag; shares FEED_GO_SHADOW_URL,
  // the sample rate and the in-flight cap with the other mirrored routes, with its own per-second bucket.
  // Default OFF. See `src/server/trpc/feed-go-shadow.ts`.
  FEED_GO_SHADOW_MODEL_ASSOCIATED = 'feed-go-shadow-model-associated',
  // The Go-first cache-presence probe: for a request the feed-go shadow sampler sampled, a POST at
  // the START of the request (before the handler fills the caches) to feed-go's
  // `/internal/probe/<procedure>` (image.getInfinite, model.getAll; GET /api/v1/images at its own
  // rate), which records the serve-time cache misses a
  // Go-first serve would meet. DEFAULT-OFF. Global boolean, read at most once per 5s per process;
  // also needs FEED_GO_SHADOW_URL and FEED_GO_GOFIRST_PROBE_SAMPLE_RATE > 0 (a fraction of the shadow
  // samples). See `src/server/trpc/feed-go-shadow.ts`.
  FEED_GO_GOFIRST_PROBE = 'feed-go-gofirst-probe',
  // Mirrors a sampled fraction of the /api/internal/ping and /api/internal/pulse beacons (the
  // request, Node's response AND the tracker rows it wrote) to the beacon-go shadow comparator,
  // after the response is written. DEFAULT-OFF. Global boolean, read at most once per 5s per
  // process; also needs BEACON_GO_SHADOW_URL and BEACON_GO_SHADOW_SAMPLE_RATE > 0. See
  // `src/server/beacon/beacon-go-shadow.ts`.
  BEACON_GO_SHADOW = 'beacon-go-shadow',
  // The same mirror for the public REST `GET /api/v1/models` and `GET /api/v1/models/[id]`, to
  // feed-go's `/internal/shadow/api/v1/models` and `/internal/shadow/api/v1/models/id`. One flag for
  // both routes. DEFAULT-OFF. Global boolean, read at most once per 5s per process; shares
  // FEED_GO_SHADOW_URL and the rate / in-flight knobs with the other mirrored routes, with a per-second bucket
  // per route. See `src/server/trpc/feed-go-shadow.ts`.
  FEED_GO_SHADOW_V1_MODELS = 'feed-go-shadow-v1-models',
  // NO READER: mirrored `POST /api/search/*`, whose Node implementation is deleted (the Go feed
  // service computes it; the route forwards there). Declared only because ports/manifest.json still
  // names it as that port's shadow flag; the sign-off edit that moves the port to `go-only` removes
  // this entry with it. Turning it on does nothing.
  FEED_GO_SHADOW_SITE_SEARCH = 'feed-go-shadow-site-search',
  // Hands a full page load's server render the prefetched state it serialised into `trpcState`
  // instead of letting `withTRPC` parse it again (see `createServerSideProps`). DEFAULT-OFF:
  // `isFliptSync` returns null for an unknown flag or an uninitialized client, which keeps the
  // parse. Evaluated per request (user id, or one of a fixed set of anonymous buckets) so a
  // percentage rollout splits traffic.
  SSR_SKIP_TRPCSTATE_REPARSE = 'ssr-skip-trpcstate-reparse',
  // Kill switch for the same-URL reload-loop guard (`~/server/utils/ssr-loop-guard.server`), which
  // answers 429 to a viewer re-rendering one page faster than a person can. 🔴 NOT default-off: an
  // unreadable flag (no client yet, an evaluation error, a missing key) counts as ON, so the guard
  // runs before the key exists. Global boolean, evaluated with no entity or context, read at most
  // once per 5s per process. Set it to `enabled: false` to turn the guard off without a deploy.
  SSR_SAME_URL_LOOP_GUARD = 'ssr-same-url-loop-guard',
  // Kill switch for the crawler budget (`~/server/utils/crawler-budget.server`), which answers 429
  // to a known crawler family past its site-wide page-render or tRPC budget. 🔴 NOT default-off,
  // same as `ssr-same-url-loop-guard`: an unreadable flag (no client yet, an evaluation error, a
  // missing key) counts as ON. Global boolean, evaluated with no entity or context, read at most
  // once per 5s per process. Set it to `enabled: false` to turn the budget off without a deploy.
  CRAWLER_BUDGET = 'crawler-budget',
  // Lets `withSpan` (@civitai/telemetry/otel-helpers) run its work without opening a span when the
  // active parent is a local, unsampled span — that span could never be recorded or exported.
  // DEFAULT-OFF: `isFliptSync` returns null for an unknown flag or an uninitialized client, which
  // keeps today's behaviour. Global boolean, evaluated with no entity or context, and read at most
  // once per refresh interval per process. See `src/server/utils/otel-withspan-gate.ts`.
  //
  // Add the key (enabled: false) to flag state before flipping it. A missing key just reads as off:
  // `evaluateBoolean` throws and `isFliptSync` swallows it, at most once per refresh per process.
  OTEL_WITHSPAN_SKIP_UNSAMPLED = 'otel-withspan-skip-unsampled',
  // Lets the inbound HTTP instrumentation make the head-sampling decision BEFORE it does any span
  // work, for a request with no `traceparent`: unsampled requests then run with tracing suppressed
  // (no span built at all), sampled ones are recorded exactly as before, at the same ratio. See
  // `src/server/otel-root-presample.ts`. DEFAULT-OFF: `isFliptSync` returns null for an unknown flag
  // or an uninitialized client, which keeps today's behaviour. Global boolean, evaluated with no
  // entity or context, read at most once per 5s per process. A flip reaches each process after the
  // Flipt config poll, the eval cache and the gate's 5s cache.
  //
  // Add the key (enabled: false) to flag state before flipping it. A missing key just reads as off.
  OTEL_ROOT_PRESAMPLE = 'otel-root-presample',
  // Picks how `getFeatureFlagsLazy` (feature-flags.service.ts) builds the per-request flag
  // object: ON = one small instance of a class whose prototype carries the per-key getters,
  // defined once at module load; OFF = a fresh object with one getter defined per flag key on
  // every call, as before. Same value per key either way. DEFAULT-OFF: `isFliptSync` returns null
  // for an unknown flag or an uninitialized client, which keeps the old object. Global boolean,
  // evaluated with no entity or context, at most once per 5s per process.
  //
  // Add the key (enabled: false) to flag state before this code serves traffic. A missing key
  // reads as off: `evaluateBoolean` throws (skipping the eval cache) and `isFliptSync` swallows it,
  // at most once per 5s per process.
  FEATURE_FLAGS_LAZY_PROTO = 'feature-flags-lazy-proto',
  // `getFeatureFlags` result cache: ON = keep a whole-registry result until the Flipt state version
  // moves (or 10 min); OFF/unknown = the 10-second cache. Global boolean, read at most once per 5s.
  //
  // The key exists in flag state, enabled: false. Were it missing it would read as off:
  // `evaluateBoolean` throws (skipping the eval cache) and `isFliptSync` swallows it, at most once
  // per 5s per process.
  FEATURE_FLAGS_STATE_VERSION_CACHE = 'feature-flags-state-version-cache',
  // Eval-cache keys for boolean flags: ON = keyed on the inputs the flag's rollouts read, so a flag
  // answered the same for everyone has one cached answer per process instead of one per user
  // (`projectEvalCacheKeys` in @civitai/flipt); OFF/unknown = keyed on (flag, entity, whole
  // context), as before. Same answers either way. Global boolean, evaluated with no entity or
  // context, at most once per 5s per process.
  //
  // Add the key (enabled: false) to flag state before flipping it. A missing key reads as off:
  // `evaluateBoolean` throws and `isFliptSync` swallows it, at most once per 5s per process.
  FLIPT_EVAL_KEY_PROJECTION = 'flipt-eval-key-projection',
  // Kill switch for BOTH unattended paths that flag a model minor by SHA256
  // match: the scan-time hook and the nightly sweep job. DEFAULT-OFF — isFlipt
  // returns false for an unknown flag or an unreachable Flipt, and for a path
  // that auto-restricts other people's models, not flagging is the safe
  // failure. Deliberately does NOT gate /api/admin/temp/minor-hash-sweep, so
  // rollback stays usable after the switch is thrown.
  MINOR_HASH_AUTO_FLAG = 'minor-hash-auto-flag',
  // The real-person counterpart of MINOR_HASH_AUTO_FLAG: the scan hook and the nightly sweep that
  // flag or queue a model whose weights match a real-person model. DEFAULT-OFF, and separate so
  // either can be thrown without the other.
  POI_HASH_AUTO_FLAG = 'poi-hash-auto-flag',
  // Lets the hourly CSAM blocklist self-heal write. DEFAULT-OFF: while off (or Flipt is
  // unreachable) each run logs its counts and writes nothing.
  CSAM_BLOCKLIST_SELF_HEAL = 'csam-blocklist-self-heal',
  // Kill switch for unpublishing (at scan) and refusing to publish a model whose primary file is a
  // byte-identical copy of another creator's published one. DEFAULT-OFF: while off, matches are only
  // logged to Axiom (name 'duplicate-model-hash', message 'would-block') so the volume can be sized.
  DUPLICATE_MODEL_HASH_BLOCK = 'duplicate-model-hash-block',
  // Turns on the bounty entry file check: the job that hashes model-bounty entry files, and the
  // award and download gates that read its result. DEFAULT-OFF; all three ship dark together,
  // since the award gate refuses files the job has not hashed yet.
  BOUNTY_ENTRY_FILE_CHECK = 'bounty-entry-file-check',
  // Gates SUBMISSION of model name+description to XGuard from upsertModel. Keyed on
  // modelId so a percentage rollout picks a deterministic, sticky subset of content.
  // DEFAULT-OFF — isFlipt returns false for an unknown flag or an unreachable Flipt.
  MODEL_TEXT_MODERATION_XGUARD = 'model-text-moderation-xguard',
  // Gates APPLYING the verdict (the `nsfw` write). Separate from the submit flag so the
  // scan can run in shadow — verdicts recorded to EntityModeration and the audit log while
  // the profanity filter stays solely in charge of the column. For a path that
  // auto-restricts other people's models, not flagging is the safe failure.
  MODEL_TEXT_MODERATION_XGUARD_APPLY = 'model-text-moderation-xguard-apply',
  // LOCAL moderation of App Blocks shared-storage `data` leaves and counter keys — the legacy
  // shared-storage surface and the document store's shared writes alike — in SHADOW: scan after
  // the write commits and record what would have been blocked, without rejecting anything.
  // Same submit/apply split as the XGuard pair above. DEFAULT-OFF.
  //
  // 🔴 EVALUATED PER APP — entityId = the app block id, NO context — so ramp by boolean, by
  // percentage (a sticky subset of apps), or by an ENTITY_ID segment listing app block ids. A
  // context-reading segment (moderators, testers, any cohort) matches nothing here and returns the
  // base value. See `shared-data-moderation.ts`.
  APP_BLOCKS_SHARED_DATA_MODERATION = 'app-blocks-shared-data-moderation',
  // ENFORCE: reject a hit inline (legacy surface: with the title/body belt's consequences; document
  // store: the refusal and the block alert, no Report). Implies the scan — with
  // this on, the shadow flag no longer changes anything. Same evaluation as above. DEFAULT-OFF.
  APP_BLOCKS_SHARED_DATA_MODERATION_ENFORCE = 'app-blocks-shared-data-moderation-enforce',
  // CONTENT LEVELS of App Blocks shared documents: while on for an app, a shared write marks its
  // document `pending`, and every read of that app's shared documents by anyone but their author
  // leaves out the unrated ones and those above the viewer's level (`doc-levels.ts`). Needs the
  // manual migration `20261116120000_appdata_doc_levels.sql` first. Same evaluation as the two
  // above (entityId = the app block id, NO context). Off when the key reads `false`, but 🔴 NOT
  // default-off: read with `readFliptBoolean`, an UNREADABLE flag (Flipt unreachable with no
  // snapshot, or a missing key) counts as ON, so levels fail closed (`isSharedDocLevelsOn`). The key
  // must exist in flag state (enabled: false) before the code that reads it serves traffic.
  APP_BLOCKS_SHARED_DOC_LEVELS = 'app-blocks-shared-doc-levels',
  // OPERATOR HOLD on App Storage schema-migration runs: while on for an app, its reserved runs stay
  // `pending` (the start at approve and the resume job both skip them) and keep counting as open for
  // the approve gate. Turning it off lets the job's next run take them. EVALUATED PER APP like the
  // two above (entityId = the app block id, NO context): hold specific apps with an ENTITY_ID
  // segment. DEFAULT-OFF — absent or Flipt unreachable holds nothing. See
  // `storage-migration-run.service.ts`.
  APP_BLOCKS_STORAGE_MIGRATION_HOLD = 'app-blocks-storage-migration-hold',
  // App Storage REINDEX RUNS: while on for an app, approving a version that adds or re-types a
  // declared index plans a run that rebuilds the collection's index rows over its stored
  // documents; until it completes, a list filtering or sorting on an index it builds answers
  // `409 index_building` (info reports it `building`). EVALUATED PER APP (entityId = the app block
  // id whose documents are listed, NO context). DEFAULT-OFF — absent or Flipt unreachable: nothing
  // is planned and every declared index is served as before. 🔴 Turn it on only after every pod
  // runs the code that reads it; never roll back past that code while a reindex run is open (older
  // code reads the reindex op as a remove). See `storage-migration-run.service.ts`.
  APP_BLOCKS_STORAGE_INDEX_BACKFILL = 'app-blocks-storage-index-backfill',
  // App Storage ERASE (migration op `erase`). EVALUATED PER APP (entityId = the app block id, NO
  // context). DEFAULT-OFF: absent or Flipt unreachable reads as off. 🔴 Enable only after every pod
  // parses `erase`, and never roll back past that code once an `erase` is approved. Needs the
  // hand-applied migration `20271213120000_app_storage_erase_runs`. Everything else (what off
  // refuses and pauses): `storage-erase-run.service.ts`.
  APP_BLOCKS_STORAGE_ERASE = 'app-blocks-storage-erase',
  // App Storage SERVE-TIME MIGRATIONS (`storage-serve-time.ts`). Evaluated per app by the SOURCE
  // app block id (NO context). 🔴 The key must exist in flag state before this code serves traffic.
  // 🔴 One-way per app. 🔴 Never roll back past this code once the migration hold is lifted.
  APP_BLOCKS_STORAGE_SERVE_TIME = 'app-blocks-storage-serve-time',
  // App Storage STAMP BACKFILL. EVALUATED PER APP (entityId = the app block id, NO context), read
  // fail-closed: absent, off or unreadable runs nothing. On, the `run-storage-stamp-backfill` job
  // stamps the app's unstamped production documents with the major inferred from their last write
  // (`storage-stamp-backfill.service.ts`); `app-blocks-storage-serve-time` goes on only after.
  // Needs the hand-applied table `app_storage_stamp_backfill_runs`.
  APP_BLOCKS_STORAGE_STAMP_BACKFILL = 'app-blocks-storage-stamp-backfill',
  // A shared document PUT that would change no stored row is free of the shared-write budget:
  // when the body's content hash and index rows equal the stored document's (the caller's own,
  // visible, at the version any `ifVersion` names), the route answers with the stored document
  // and spends no shared-write budget token, runs no moderation scan and writes nothing (no
  // version bump, so its content-level rating stands). While on, every shared PUT also spends one
  // per-viewer `write` token first, changed or not, so identical PUTs stay bounded.
  // EVALUATED PER APP like the publish flag above: entityId = the REQUESTING app's block id (the
  // block token's `appBlockId`, also through an import or a review preview), NO context.
  // DEFAULT-OFF — absent or Flipt unreachable, every shared write spends and scans as before. See
  // `putIfUnchanged` in `doc-store.ts`.
  APP_BLOCKS_STORAGE_UNCHANGED_WRITES_FREE = 'app-blocks-storage-unchanged-writes-free',
  // Viewer-keyed collection writes (see `isViewerKeyedOpen`): create DEFAULT ON, with a closed segment
  // (app block id = SOURCE app through an import, context { collection }) per migration target.
  // Absent or unreachable reads as closed.
  APP_BLOCKS_STORAGE_VIEWER_KEYED_OPEN = 'app-blocks-storage-viewer-keyed-open',
  // Who may DECLARE an App Storage permission hook (`storage.collections.<c>.hook`) or read hook
  // (`.readHook`, once the `readHooks` storage switch is on): checked at
  // submit, on the git-push path and at approve, for a hook that is new or changed against the
  // approved manifest, on the actor who introduced it (the submitter, or the pusher on the git-push
  // path). EVALUATED PER AUTHOR — entityId = the user id, context = `buildFliptContext(user)` — so
  // ramp it with a cohort segment. DEFAULT-OFF: absent or Flipt unreachable refuses every hook
  // declaration. 🔴 It gates declaring a hook and nothing else: no flag may skip a hook an approved
  // version declares (that would fail open). See `storage-hooks.ts`.
  APP_BLOCKS_STORAGE_HOOKS = 'app-blocks-storage-hooks',
  // Who may DECLARE an App Storage extension (`storage.collections.<c>.extends`): checked at submit
  // and at approve, for an `extends` that is new or changed against the approved manifest, on the
  // submitter. EVALUATED PER AUTHOR, like APP_BLOCKS_STORAGE_HOOKS. DEFAULT-OFF: absent or Flipt
  // unreachable refuses every new or changed `extends`. Only reached once the compile-time
  // `extensions` storage feature is on. See `storage-extends.ts`.
  APP_BLOCKS_STORAGE_EXTENSIONS = 'app-blocks-storage-extensions',
  // OPERATOR LEVER: while on for an app, every write to one of its collections with a permission
  // hook is refused `hook_unavailable` without calling the storage-hook-runner, exactly as a
  // runner outage would refuse it. EVALUATED PER APP like the migration hold above (entityId = the
  // app block id, NO context): switch specific apps with an ENTITY_ID segment. DEFAULT-OFF —
  // absent or Flipt unreachable takes the normal path (which still fails closed on its own).
  // 🔴 It can only REFUSE writes: never add the inverse (a flag that skips a hook), which would
  // fail open. See `doc-store-hook.ts`.
  APP_BLOCKS_STORAGE_HOOK_RUNNER_OFFLINE = 'app-blocks-storage-hook-runner-offline',
  // An App submit may carry a GitHub Actions OIDC token (the `civitai/app-submit-action` Action
  // sends one on a tag push). On: the submit verifies it and records the run's repository, tag
  // and commit on the publish request; a token that fails verification refuses the submit.
  // EVALUATED PER SUBMITTER — entityId = the user id, context = `buildFliptContext(user)`.
  // DEFAULT-OFF: off, absent or Flipt unreachable, the token is ignored and nothing is stored.
  // See `github-actions-oidc.service.ts`.
  APP_BLOCKS_OIDC_VERIFIED_SUBMIT = 'app-blocks-oidc-verified-submit',
  // Staff platform updates: a moderator commits a change to another developer's app on a branch of
  // its source repo, and the owner's CLI / App Assistant lists and merges it
  // (`app-platform-update.service.ts`, router `appPlatformUpdates`). Evaluated with no entity (a
  // global switch). DEFAULT-OFF: off, absent or Flipt unreachable, the moderator procedures refuse
  // and the owner procedures answer "no updates". Needs migration
  // `20271205140000_app_platform_updates` applied first.
  APP_BLOCKS_PLATFORM_UPDATES = 'app-blocks-platform-updates',
  // App Blocks "Request access" (`submitAppAccessRequest`). On for a requester whose account
  // passes `isEligibleForAutoApproval`: the request is written APPROVED, which is the builder
  // grant, instead of waiting in the moderator queue. EVALUATED PER REQUESTER — entityId = the
  // user id, context = `buildFliptContext(user)`. DEFAULT-OFF: off, absent or Flipt unreachable,
  // every request lands pending, as before.
  APP_ACCESS_AUTO_APPROVE = 'app-access-auto-approve',
  // App Block host media serving, per viewer. See `decideBlockMediaServing` in
  // `block-media-serving.ts`, including what happens with no flag answer.
  APP_BLOCKS_WORKFLOW_MEDIA_SERVE = 'app-blocks-workflow-media-serve',
  // Text scan's kill switch. Off (or Flipt unreachable) puts every entity type back on XGuard,
  // Clavata and the profanity filter, whatever the per-entity rollout in sysRedis says.
  TEXT_SCAN = 'text-scan',
  // Arms the reaction reconciliation audit's repair path to WRITE compensating
  // events to ClickHouse. Default-off — isFlipt returns false for an unknown flag
  // or an unreachable Flipt, and for a path that mutates production metrics that
  // is the safe failure. Off, the hourly path does nothing at all and the nightly
  // one runs its diff as a dry run for visibility.
  METRIC_REACTION_REPAIR = 'metric-reaction-repair',
  // On, with the CLICKHOUSE_METRICS_WRITER_* env all set: dual-write to the secondary metrics
  // ClickHouse (~/server/services/metrics-secondary-dual-write). Off, unknown or unreachable:
  // primary only. Kill: disable.
  METRICS_SECONDARY_DUAL_WRITE = 'metrics-secondary-dual-write',
  // Arms the nightly Hot rank snapshot into ClickHouse. A missing key reads as off; add the key ON
  // only after the snapshot tables exist.
  MODEL_HOT_RANK_SNAPSHOT = 'model-hot-rank-snapshot',
  // On: the message-as-civitai, headless-post and Stripe AIR idempotency keys are claimed in the
  // Postgres `IdempotencyKey` table (still written to sysRedis too), so a sysRedis eviction cannot
  // repeat a DM, a post or an AIR notice. Off, missing, or Flipt unreachable: sysRedis only, as
  // before. Create the key DISABLED before the deploy (a missing key logs on every eval), and turn it
  // on only after the hand-applied `20271119120000_idempotency_key` migration: with it on and the
  // table missing, those three paths refuse (`idempotency-key.service.ts`).
  IDEMPOTENCY_KEYS_PG = 'idempotency-keys-pg',
  // Lets the auto-feature job top up the Featured Images collection from the featured
  // collections pool. Default-off, and the job's config carries its own `dryRun` on top,
  // so the homepage cannot change until both are deliberately turned on.
  AUTO_FEATURE_IMAGES = 'auto-feature-images',
  // Keeps images with an active "CurationExclusion" row out of the auto-feature candidate pool.
  // Kill = read false: a boolean answers with its first matching rollout, else `enabled`, so delete
  // the rollouts AND disable. Unreadable keeps filtering. Create the key disabled with no rollouts,
  // and apply migration `20271231184217_curation_exclusion`, before the release.
  CURATION_EXCLUSION_AUTO_FEATURE = 'curation-exclusion-auto-feature',
  // Arms the placement Buzz sweep (placement-metrics.service.ts). Default-off. Turn it on only
  // after the event-engine release that handles `placement.counted`, and never re-run the
  // migration's stamping backfill first: no placement has been counted yet, so a stamp now loses it.
  PLACEMENT_METRIC_SWEEP = 'placement-metric-sweep',
  /** Turns on the deal-file retention sweep; off, or missing, it marks nothing for deletion. */
  SERVICE_DEAL_FILE_RETENTION = 'service-deal-file-retention',
  // Variant: `log` | `enforce`; any other answer is off. Read by mini-epoch-caller.ts, which also
  // still handles an `enforce-anon` variant should the flag define one.
  MINI_EPOCH_CALLER_GATE = 'mini-epoch-caller-gate',
  // Variant: `log` | `enforce`; any other answer is off. Read by download-credential-gate.ts.
  DOWNLOAD_SCOPE_GATE = 'download-scope-gate',
  // Variant: `log` | `enforce`; any other answer, a missing flag or an error included, is off.
  // Read by bearer-scope-tighten.ts.
  BEARER_SCOPE_TIGHTEN = 'bearer-scope-tighten',
  // Variant: `off`/`off-…` | `enforce`/`enforce-…`; any other answer (`log`, a disabled or missing
  // flag, an uninitialized client, an error) is log-only: counted and logged, never refused. The
  // matched variant's attachment may set the limits (`callerRateLimitsFromAttachment`); none, or a
  // malformed one, is the CALLER_RATE_LIMITS defaults. EVALUATED PER CALL with entityId = the
  // caller's user id and context = `buildFliptContext(user, host)`, so a rule may pick a site
  // (`domain-red`, `domain-green`), a group (any context segment) or a percentage of users. Read
  // by src/server/trpc/caller-rate-limit.ts. Turning it off takes an `off` variant, not disabling.
  // A site rule changes the ceiling, not the counters (they are per caller and account across
  // sites), and the caller picks the site by host: see the module comment there.
  TRPC_CALLER_RATE_LIMIT = 'trpc-caller-rate-limit',
  // Variant: `log` | `enforce`; any other answer is off. Read by pass-through-prompt-audit.ts.
  APP_BLOCK_PASS_THROUGH_PROMPT_AUDIT = 'app-block-pass-through-prompt-audit',
  // Variant: `off` | `log`; any other answer, a missing flag included, enforces. Read by
  // app-step-positions.ts.
  APP_BLOCK_STEP_POSITIONS = 'app-block-step-positions',
  // Variant: `shadow` | `enforce`; any other answer, a missing flag or an error included, is off.
  // The App Block review boot check; read by review-boot-check.service.ts.
  APP_BLOCKS_REVIEW_BOOT_CHECK = 'app-blocks-review-boot-check',
  // App release notes (`app-release-notes.service.ts`). On: a submit generates "What's new" notes from the version's diff in the background, the agent
  // review checks the notes against the diff, and the store page shows approved versions' notes.
  // Global boolean, no entity. DEFAULT-OFF: off, absent or Flipt unreachable, nothing generates,
  // nothing is checked and the store shows no notes; typed notes are still accepted and stored.
  // Needs migration `20280110120000_app_release_notes` applied first.
  APP_RELEASE_NOTES = 'app-release-notes',
  // Serves the public `placement.getSpace` read with its per-level space rows from a Redis cache,
  // filled from the primary on a miss. The target (owner, post, media type) is not cached: it is
  // read from the primary, uncached, as on the flag-off path. DEFAULT-OFF:
  // `isFliptSync` returns null for an unknown flag or an uninitialized client, which keeps the
  // uncached primary read. Global boolean, evaluated with no entity or context. Every other
  // caller of the space (anything that decides or charges) stays on the primary regardless. See
  // `resolvePlacementSpaceForDisplay`.
  //
  // Add the key (enabled: false) to flag state before flipping it.
  PLACEMENT_SPACE_READ_CACHE = 'placement-space-read-cache',
  // ON keeps the shared, viewer-independent home block entry (the one `getHomeBlockCached` reads
  // from Redis) in a per-process LRU for 10s, so `homeBlock.getHomeBlock` skips the Redis read and
  // its decode on a hit. It also keeps the HomeBlock row `getHomeBlockById` reads, per block id,
  // for 10s (`readHomeBlockRowThrough`). The viewer gates and the per-row identity still run on
  // every request. DEFAULT-OFF: `isFliptSync` returns null for an unknown flag or an uninitialized
  // client, which keeps the Redis-only path. Global boolean, read at most once per 5s per process.
  // See `home-block-cache.service.ts`.
  //
  // Add the key (enabled: false) to flag state before flipping it. A missing key reads as off.
  HOME_BLOCK_SERVER_CACHE = 'home-block-server-cache',
  // Early-adopter cohort gate. Segments on the `isEarlyAdopter` Flipt context property
  // that `buildFliptContext` emits from the user's opt-in setting, so background paths
  // (no request context) can gate on the same flag the request path does.
  //
  // 🔴 NOT default-off in the usual sense. `isFlipt` returns false for an UNKNOWN flag, but
  // once this flag exists its answer for a non-matching entity is the flag's own `enabled`
  // value, which Flipt returns when no rollout matches. So a caller that evaluates this
  // WITHOUT the `isEarlyAdopter` context — which is every background path, since there is
  // no request user to build a context from — gets that default, not false. It is false
  // only because flipt-state pins the flag `enabled: false`. Pass a real context, or treat
  // a bare `isFlipt(EARLY_ADOPTER)` as "is the programme switched on at all", never as
  // "is this user an early adopter".
  EARLY_ADOPTER = 'early-adopter',
  // Gates the blurb editor control and the save-path expansion — NOT the fan-out job, which
  // stays ungated so a creator who leaves the rollout keeps their existing references maintained.
  // DEFAULT-OFF — isFlipt returns false for an unknown flag, and not expanding is
  // the safe failure for a feature that rewrites published content.
  //
  // 🔴 RAMP BY PERCENTAGE OR BOOLEAN ONLY — A SEGMENT ROLLOUT MATCHES NOTHING. The server-side
  // gate (blurb-materialize.service.ts) evaluates this with an entityId and NO context, because
  // the entity is the content OWNER and no SessionUser for the owner is on hand there. Every
  // identity/tier/cohort segment in flipt-state is a STRING_COMPARISON constraint that reads the
  // context, so a segment rule here returns the flag default and looks exactly like "blurbs are
  // off". Nothing checks that automatically.
  TEXT_BLURBS = 'text-blurbs',

  // 🔴 BOOLEAN ONLY — neither a segment NOR a percentage rollout works on this one.
  // `throwOnBlockedUserContent` evaluates it with no context AND no entityId, because several of
  // its call sites are content fan-outs with no session in scope. A segment rollout reads the
  // context and so matches nothing; a threshold rollout buckets on `hash(entityId + flagKey)` and
  // the entityId defaults to the literal `'global'`, so every evaluation in production hashes one
  // constant and the flag is 0% or 100% with nothing in between. Set the boolean, not a ramp.
  //
  // OFF is the shipped default and means the pattern list is recorded but not enforced on these
  // surfaces. The link-domain half throws either way — this flag has never governed it.
  USER_CONTENT_PATTERN_ENFORCE = 'user-content-pattern-enforce',

  // Kill switch for the event points engine (src/server/events/points). DEFAULT-OFF: an unknown
  // flag, or a client that never initialised, stops every award, removal, hat sync, signals tick
  // and referee run. Evaluated with no context and one fixed entity, so set the boolean and add no
  // rules: a ramp is all or nothing, and a rule can override the boolean.
  EVENT_POINTS_ENGINE = 'event-points-engine',

  // Submits image ingestion as one imageScanning step instead of wdTagging + mediaRating.
  // DEFAULT-OFF — an unknown flag or unreachable Flipt keeps the two-step path. Evaluated
  // with the imageId and no context, so ramp by percentage or boolean; a segment matches nothing.
  IMAGE_INGESTION_IMAGE_SCANNING = 'image-ingestion-image-scanning',

  // Submits a separate shadow audio-scan workflow for each ingested video. DEFAULT-OFF: leave it off
  // until the ImageAudioScan migration is applied and the orchestrator owners OK the worker load.
  // Evaluated with the imageId, so ramp by percentage or boolean. Never changes the visual verdict.
  VIDEO_AUDIO_SCAN = 'video-audio-scan',

  // Records image-scan flags in the moderator label queue. DEFAULT-OFF: leave it off until the queue's
  // tables exist. Labels only; it never changes an image's visibility. Evaluated with the imageId.
  SCAN_LABEL_QUEUE_WRITER = 'scan-label-queue-writer',

  // Stores the rating axes an imageScanning result already carries in Image.nsfwAxes. DEFAULT-OFF:
  // apply the nsfwAxes migration first. Shadow only: never changes the verdict. Evaluated with the
  // imageId, so ramp by percentage or boolean.
  IMAGE_AXIS_SHADOW_WRITE = 'image-axis-shadow-write',

  // The image scan's minor decision reads the age classifier's verdict. DEFAULT-OFF: created
  // disabled; turning it on is a product decision. Evaluated with the imageId; read as off when
  // unreadable.
  SCAN_AGE_VERDICT = 'scan-age-verdict',

  // Adds a rule to the image scan's minor review: see readRealisticFlagMatch. It only ever adds
  // images to that review. DEFAULT-OFF: created disabled; turning it on is a product decision.
  // Evaluated with the imageId; read as off when unreadable.
  SCAN_REALISTIC_FLAG_REVIEW = 'scan-realistic-flag-review',

  // Submits a second, shadow-only scan of an ingested image on the v2 rater and stores its axes in
  // Image.nsfwAxes. DEFAULT-OFF: apply the nsfwAxes migration first. Never changes the verdict.
  // Evaluated with the imageId, so ramp by percentage.
  IMAGE_AXIS_SHADOW_SCAN = 'image-axis-shadow-scan',

  // Runs sync-generator-loaded-resources. DEFAULT-OFF: while off, ModelVersion.generatorLoaded
  // freezes at its last value — once a UI reads it, clear it if this stays off. Boolean only.
  SYNC_GENERATOR_LOADED_RESOURCES = 'sync-generator-loaded-resources',

  // Runs build-resource-intent-cooc (the weekly co-occurrence index build). DEFAULT-OFF. Turn it on
  // only after the ResourceIntentCoocSnapshot migration is applied in that environment, or every
  // run fails at the insert. Boolean only.
  RESOURCE_INTENT_COOC_BUILD = 'resource-intent-cooc-build',

  // Whether a co-occurrence build (the weekly job AND scripts/build-resource-intent-cooc.ts)
  // writes checkpoint mode's attachment section into the snapshot payload. DEFAULT-OFF: off, an
  // unknown flag or an unreachable Flipt writes the 11-element payload older decoders read.
  // 🔴 Turn it on only after the release carrying the section reader has fully rolled out AND its
  // rollback window has passed: a decoder from before that release refuses a payload carrying
  // the section, so a rolled-back pod would find the production snapshot unservable.
  // Boolean only.
  RESOURCE_INTENT_COOC_CHECKPOINT_SECTION = 'resource-intent-cooc-checkpoint-section',

  // Runs build-resource-intent-tag-index (the weekly v1 content-tag index build). DEFAULT-OFF. Turn
  // it on only after the ResourceIntentVocabulary and ResourceIntentTagIndexSnapshot migrations, and
  // 20261106120000_resource_intent_tag_index_snapshot_payload_cap (without it every production build
  // refuses before reading anything), are applied in that environment, a vocabulary is frozen, and the
  // build's env and grants are in place (docs/resource-intent-primitive.md, "v1 content tags").
  // Boolean only.
  RESOURCE_INTENT_TAG_INDEX_BUILD = 'resource-intent-tag-index-build',

  // Lets a pod hold the v1 tag index in memory (resource-intent-tags/holder.ts). DEFAULT-OFF: off,
  // an unknown flag or an unreachable Flipt holds nothing, reads no snapshot, and drops one already
  // held. On, each pod whose request path asks for the index downloads and keeps the newest ready
  // snapshot (about 780 MiB per pod decoded at full coverage, October 2026, and about twice that
  // while reloading; docs/resource-intent-primitive.md, "Holder"), so turn it
  // on only once a ready snapshot exists and the pods that will serve it have
  // RESOURCE_INTENT_TAG_INDEX_BUCKET, its RESOURCE_INTENT_TAG_INDEX_B2_* credentials and the memory.
  // Boolean only.
  RESOURCE_INTENT_TAG_INDEX_HOLDER = 'resource-intent-tag-index-holder',

  // Which of GenerationCoverage's two columns answers "can this generate": ON = `coveredNext`
  // (community checkpoints, downloaded on demand); OFF = `covered` (the weekly auction's list only).
  //
  // 🔴 BOOLEAN ONLY, and global. The orchestrator reads /api/v1/model-versions/mini/[id] with no
  // user to decide what it may load, and the coverage answer is cached and indexed for everyone —
  // so a percentage or segment rollout would have the orchestrator, the cache and the viewer
  // disagreeing about the same model.
  //
  // DEFAULT-OFF is the safe failure: an unreachable Flipt narrows generation to what the cluster
  // already holds rather than opening on-demand loading nobody is watching.
  GENERATION_COVERAGE_NEXT = 'generation-coverage-next',

  // Who may START a download by generating with a checkpoint only the EXPANSION covers. Named for
  // the OPEN state: `isFlipt` answers false for an unknown flag or an unreachable Flipt, so the
  // default and the failure both land on the narrower audience. Evaluate with the user id as
  // entity, or a percentage hashes the literal 'global' and answers the same for everyone. Read it
  // through `coverageAudience`, which is where it meets the tier.
  // docs/features/paid-model-loading-members-gate.md
  GENERATION_LOADING_OPEN_TO_ALL = 'generation-loading-open-to-all',
  // On: a non-member may load a cold checkpoint by paying for a Download Boost, if the generator
  // opts in (`acceptBoostRequired`). Off, unknown or unreachable: the members gate holds. Entity is
  // the user id; read through `coverageAudience`.
  GENERATION_LOADING_BOOST_FOR_FREE = 'generation-loading-boost-for-free',
  // On: generateFromGraph / whatIfFromGraph refuse input urls on external hosts. Off (and unknown
  // or unreachable): they are allowed and counted in generation_input_url_refusals_total{mode="log"}.
  GENERATION_INPUT_REFUSE_EXTERNAL_HOSTS = 'generation-input-refuse-external-hosts',
  // On: App Blocks generation sources must be scanned Image rows, so orchestrator blob urls from
  // apps are refused. Off: blob urls are accepted as before. Unreadable: answers on (refused).
  // EVALUATED PER APP like `app-blocks-shared-data-moderation` (entityId = the app block id, NO context):
  // ramp it with an ENTITY_ID segment of app block ids. Read ONLY through
  // `appUsesScannedSourceRows` (`services/blocks/source-scanned-rows.ts`), so the host's picker,
  // the copy and the generation gate answer the same for one app.
  APP_BLOCK_SOURCE_SCANNED_ROWS = 'app-block-source-scanned-rows',
  // On: App Blocks generation inputs on an external host are refused. Off: they are allowed and
  // each one is logged as `app-block-source-refusal`. Unreadable: answers on (refused), read
  // through `readAppBlockSourceFlag`.
  APP_BLOCK_REFUSE_EXTERNAL_SOURCES = 'app-block-refuse-external-sources',

  // On: the followed creator-announcements feed first narrows to authors this viewer follows who
  // have a live announcement, and makes no feed query when there are none
  // (`creator-announcement.service.ts`). Off (and unknown or unreachable): the feed query runs as
  // before for every call. Same rows either way, except that an author who newly goes live can
  // reach followers up to the live-author cache's TTL (30 s) later.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId on every bell load. The key must exist in
  // flag state (enabled: false is fine) before this code serves traffic, for the reason given at
  // KYSELY_IMAGE_REACTIONS.
  CREATOR_FEED_SHORTCIRCUIT = 'creator-feed-shortcircuit',

  // On: a verified crawler's page render may be stored by the origin cache and served to other
  // crawlers (`~/server/bot-cache/bot-cache`). Off (and unknown, or a client that has not
  // initialised): nothing is stored or served, as before. The key keeps its original name.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId, at most once per 5s per process
  // (`createCachedFlagGate`). The key must exist in flag state (enabled: false) before this code
  // serves traffic.
  BOT_HTML_EDGE_CACHE = 'bot-html-edge-cache',

  // On: `getImageMetricsObject` serves an image's cached `metrics:Image:<id>` hash straight from
  // Redis, and hands entries past their refresh age to a per-pod, de-duplicated, concurrency-capped
  // background refresher instead of reading through MetricService.fetch on the request
  // (`~/server/services/image-metrics-swr`). Ids with no cached hash, or one older than the
  // max-staleness bound, still take the MetricService read inline, as before. Off (and unknown,
  // or a client that has not initialised): every id takes the MetricService read, as before.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId, at most once per 5s per process
  // (`createCachedFlagGate`). The key must exist in flag state (enabled: false) before this code
  // serves traffic.
  IMAGE_METRICS_SWR = 'image-metrics-swr',

  // On, with CLICKHOUSE_METRICS_HOST and CLICKHOUSE_METRICS_USERNAME set: the image MetricService
  // (`getImageMetricService` in image.service, so the inline metric read and the image-metrics-swr
  // background refresher alike) queries the dedicated entity-metrics ClickHouse instead of the
  // shared one. A failed read there degrades exactly as a failed shared read does (served from the
  // metrics cache); it is not retried on the shared client. Off (and unknown, a client that has
  // not initialised, or the env unset): it queries the shared ClickHouse, as before. Kill: disable.
  //
  // The dedicated server must serve the `entityMetricDailyAgg_v2` view under that name in the
  // user's default database, and the user must be allowed to change the settings the client sends
  // (async_insert, wait_for_async_insert, output_format_json_quote_64bit_integers, max_threads,
  // max_execution_time, timeout_overflow_mode): readonly=2, not readonly=1.
  //
  // 🔴 Turn it on only while the dedicated data lags the shared data by well under 15 minutes (the
  // recent-event marker window). A populate from a lagging source writes LOWER counts into the
  // shared Redis `metrics:*` hashes, and turning the flag off does not undo entries already written;
  // they stay low until their next refresh.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId, at most once per 5s per process
  // (`createCachedFlagGate`, `~/server/services/image-metrics-clickhouse`). The key must exist in
  // flag state (enabled: false) before this code serves traffic.
  IMAGE_METRICS_DEDICATED_CLICKHOUSE = 'image-metrics-dedicated-clickhouse',

  // On: the image page's metric read goes through `~/server/services/image-metrics-guard`. Its
  // server render gives ClickHouse CLICKHOUSE_IMAGE_METRICS_SSR_TIMEOUT_MS, then renders with stats
  // unknown and the browser fills them in (`image.getStats`); every guarded read is capped per
  // process (no queueing), cancelled on timeout, and stopped by a circuit breaker while ClickHouse
  // fails. Off (and unknown, or a client that has not initialised): the read is unguarded with the
  // CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS budget, as before. Kill: disable.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId, at most once per 5s per process
  // (`createCachedFlagGate`). The key must exist in flag state (enabled: false) before this code
  // serves traffic.
  IMAGE_METRICS_SSR_GUARD = 'image-metrics-ssr-guard',

  // On, with `image-metrics-ssr-guard` also on: a signed-out client read of one image (`image.get`
  // outside a server render) answers its counts from the metrics cache only and never reads
  // ClickHouse; an id the cache cannot answer comes back with stats unknown, which the browser
  // fills in through `image.getStats` as it does after a server render. Signed-in reads, server
  // renders and the fill-in itself are unchanged. Off (and unknown, a client that has not
  // initialised, or `image-metrics-ssr-guard` off): unchanged. Kill: disable.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId, at most once per 5s per process
  // (`createCachedFlagGate`). The key must exist in flag state (enabled: false) before this code
  // serves traffic.
  IMAGE_METRICS_ANON_GUARD = 'image-metrics-anon-guard',

  // On, with `image-metrics-ssr-guard` also on: every ClickHouse query of a guarded `fill` image
  // metrics read (the client's own image reads and the browser's fill-in, `image.getStats`) sends
  // max_concurrent_queries_for_user=24, so ClickHouse refuses it once the login already runs 24
  // queries on that server. Server renders and every other reader keep the login's profile cap.
  // A refused read is served from the metrics cache, as any failed guarded read is. Off (and
  // unknown, or a client that has not initialised): no setting is sent. Kill: disable.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId, at most once per 5s per process
  // (`createCachedFlagGate`). The key must exist in flag state (enabled: false) before this code
  // serves traffic.
  IMAGE_METRICS_FILL_QUERY_CAP = 'image-metrics-fill-query-cap',

  // On, with CLICKHOUSE_DOWNLOADS_HOST and CLICKHOUSE_DOWNLOADS_USERNAME set: the user-downloads
  // cache lookup reads the dedicated downloads replica (`~/server/services/downloads-clickhouse`).
  // Kill: disable.
  // 🔴 BOOLEAN ONLY, global. The key must exist in flag state (enabled: false) before deploy.
  USER_DOWNLOADS_DEDICATED_CLICKHOUSE = 'user-downloads-dedicated-clickhouse',

  // On, with CLICKHOUSE_DOWNLOADS_HOST and CLICKHOUSE_DOWNLOADS_USERNAME set: the download
  // limiter's count reads the dedicated downloads replica; its address branch also needs
  // CLICKHOUSE_DOWNLOADS_IP_HASH_KEY. Kill: disable.
  // 🔴 BOOLEAN ONLY, global. The key must exist in flag state (enabled: false) before deploy.
  DOWNLOAD_COUNT_DEDICATED_CLICKHOUSE = 'download-count-dedicated-clickhouse',

  // On: a full page load of `/images/[imageId]` or `/posts/[postId]` server-renders a fixed
  // placeholder in place of the sections listed at their `ClientOnlySection` call sites, and those
  // sections mount right after hydration (`~/components/ClientOnlySection`). Off (and unknown, or a
  // client that has not initialised): the pages server-render every section, as before.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId, at most once per 5s per process
  // (`createCachedFlagGate`, `~/server/utils/ssr-client-only-sections`). The key must exist in flag
  // state (enabled: false) before this code serves traffic.
  SSR_CLIENT_ONLY_SECTIONS = 'ssr-client-only-sections',

  // Download links (`/api/download/l/<id>`, the mint at `/api/v1/download-links`, and the provider
  // links mini hands out on `?downloadLink=1`). Off, unknown or unreachable: every link answers 404
  // and no link is minted.
  //
  // 🔴 BOOLEAN ONLY, no entityId, with context `mode`: `api` (the mint route and its links) or
  // `provider` (mini's links), so a rule can turn on one without the other. The key must exist in
  // flag state (enabled: false) before this code serves traffic.
  DOWNLOAD_LINKS_ENABLED = 'download-links-enabled',
  // The standalone Training Studio's closed-beta gate (apps/training-studio/src/lib/server/flipt.ts),
  // read here for its main-app endpoints. Evaluate with the user's Flipt context, or a segmented
  // flag matches nobody.
  TRAINING_STUDIO = 'trainingStudio',
  // The Training Studio's v2 dataset rating (apps/training-studio/src/lib/server/dataset-rating.ts), a
  // variant flag: a mature-level variant (s1-s4) is on; off, no match or unknown is off.
  TRAINING_STUDIO_DATASET_RATING_V2 = 'trainingStudioDatasetRatingV2',
  // variant flag, read like TRAINING_STUDIO_DATASET_RATING_V2: gates posting a 3D result on the v2 rater.
  MODEL3D_RATING_V2 = 'model3dRatingV2',
  // Gates sending the reporter's page capture to HQ.
  FEEDBACK_HQ_SCREENSHOT = 'feedback-hq-screenshot',
  // Gates the `feedback-hq-sync` job: a feedback row's triage status follows its HQ task. Off (or
  // unknown to Flipt) the job reads and writes nothing.
  FEEDBACK_HQ_SYNC = 'feedback-hq-sync',
  // Gates storing a feedback report's page capture as a scanned image owned by the capture account.
  // Evaluated with the reporter's id.
  FEEDBACK_CAPTURE_SCAN = 'feedback-capture-scan',
  // No reader in this app: site search (`/api/search/*`) is computed by the Go feed service (its Node
  // implementation is deleted). The Go service reads this flag itself with
  // FEED_GO_SEARCH_LEAN_PASSTHROUGH on (apps/feed-go DESIGN.md §18.9): on, a search none of whose
  // hits is shaped for the viewer is answered with the search backend's bytes as they came.
  //
  // 🔴 BOOLEAN ONLY, global: evaluated with no entityId. Keep the key in flag state while the Go
  // service reads it.
  SITE_SEARCH_PASSTHROUGH = 'site-search-passthrough',
  // Lets staff set a PercentOfCompute licence fee. Off until the orchestrator charges by the type:
  // before that, a percent is charged as that many Buzz per image.
  LICENSING_FEE_PERCENT_OF_COMPUTE = 'licensing-fee-percent-of-compute',
  // On: page 1 of a signed-in viewer's default Hot model feed leads with models they liked,
  // favourited or set Notify on that have a new version, then one per followed or staked creator
  // (computed by the Go feed service, apps/feed-go DESIGN.md §15.2.3; model.getAll's Node
  // implementation is deleted). EVALUATED PER VIEWER — entityId = the user id, context =
  // `buildFliptContext(user)`; feed events read it too (pages/api/track/batch.ts), and it gates the
  // models landing For-You shelf (model-landing.service.ts, Node's getPersonalLeadModelIds). Off,
  // unknown or Flipt down: plain Hot, and no shelf.
  PERSONAL_HOT_LEAD = 'personal-hot-lead',
  // Who gets CivBot. A VARIANT flag: its matching rule's segment is checked against CivBot's
  // audience setting (`~/server/services/assistant/civbot-access`), and a boolean flag has none.
  // Read per user with `buildFliptContext`; unreadable is off.
  CIVBOT = 'civbot',
}

// Flags exempt from caching: incident kill-switches where an operator expects a
// flip to take effect ASAP and the eval is either rare (cold path) or the extra
// staleness is not worth the CPU saved.
// - REDIS_CLUSTER_ENHANCED_FAILOVER: evaluated only from Redis node-error/
//   disconnect handlers (near-zero call volume → no CPU benefit) but gates
//   failover during an incident, so caching it is all downside.
// - HIGH_REPLICATION_LAG_MODE: an operator flips this ON during an active
//   rep-lag incident to force RAW reads to primary; a ~70s (10s TTL + 60s poll)
//   propagation delay prolongs the stale-read window the flag exists to close.
//   It's only evaluated on the no-arg fallback path of getDbWithoutLag (RAW
//   reads without per-id flagging — db-lag-helpers.ts:42,94), not the hot
//   per-id path, so the CPU saved by caching it is modest. Correctness wins.
//
// NOT bypassed (deliberate): IMAGE_RESOURCE_USE_WRITE is also a global
// replica/primary read-routing switch, but its intended flip is OFF-once-
// backfill-complete — non-urgent and in the safe direction. It's evaluated on
// hot image read paths (image.service.ts) with a single global key, so caching
// gives the largest CPU win of any flag here; bypassing would re-add a
// per-request wasm eval on the hot path. If its propagation latency ever
// matters during an incident, lower FLIPT_EVAL_CACHE_TTL_MS globally rather
// than bypassing this one flag.
// ⚠ DELIBERATELY NOT HERE: TRAINING_DATA_PURGE. It is a stop button for irreversible deletes, so
// it looks like it belongs — a draft of it was added on exactly that reasoning and then removed.
// The entry would be INERT: that flag is evaluated exactly once per NIGHTLY run against a
// ten-second TTL, so a cached entry has always expired before the next evaluation and bypassing
// can never change what that job sees.
//
// 🔴 NO GENERAL CRITERION IS STATED HERE, AND THAT IS DELIBERATE — THREE DRAFTS OF ONE HAVE NOW
// BEEN WRONG. The first said the entries below are each "evaluated far more often than the TTL";
// at least three of them say otherwise in their own comments. The second offered "caching buys
// nothing AND staleness costs something", which is satisfied by the purge flag it was written to
// exclude — that flag is the clearest case of caching buying nothing. Each attempt was a rule
// invented to justify a membership list that was decided case by case.
//
// So: the list is case by case, and the only thing recorded here is the one case that was
// examined and rejected. TRAINING_DATA_PURGE is read exactly ONCE per nightly run, so a cached
// entry has always expired before the next read and bypassing cannot change what that job sees —
// inert, whatever the rule would have been. If the job is ever changed to re-read it inside its
// loop, that fact stops holding and the question is open again. Do not derive a fourth rule from
// this paragraph; read the entries' own comments.
const FLIPT_EVAL_CACHE_BYPASS = new Set<string>([
  FLIPT_FEATURE_FLAGS.REDIS_CLUSTER_ENHANCED_FAILOVER,
  FLIPT_FEATURE_FLAGS.HIGH_REPLICATION_LAG_MODE,
  // Thrown when auto-flagging is misfiring, so propagation should be the 60s
  // config poll alone. Evaluated once per model-file scan and once per nightly
  // job run — nowhere near hot enough for the cache to be worth the extra lag.
  FLIPT_FEATURE_FLAGS.MINOR_HASH_AUTO_FLAG,
  FLIPT_FEATURE_FLAGS.POI_HASH_AUTO_FLAG,
  // Same shape: thrown when the duplicate-hash unpublish misfires, read once per model-file scan.
  FLIPT_FEATURE_FLAGS.DUPLICATE_MODEL_HASH_BLOCK,
  // The stop button for a sweep that can permanently double production counters
  // — nothing takes a counter back down. Evaluated about ten times per
  // five-minute tick, so the cache saves nothing measurable and the staleness is
  // all cost at the moment someone is trying to turn it off.
  FLIPT_FEATURE_FLAGS.PLACEMENT_METRIC_SWEEP,
  // The off switch for the deal-file retention sweep, which deletes user files: a flip must reach
  // the next run.
  FLIPT_FEATURE_FLAGS.SERVICE_DEAL_FILE_RETENTION,
  // The App Block media brake: a flip must reach the next media fetch.
  FLIPT_FEATURE_FLAGS.APP_BLOCKS_WORKFLOW_MEDIA_SERVE,
  // Evaluated once per user in a pass over every user, each entity once a week: cached entries
  // would never be read again and would push out the ones that are.
  FLIPT_FEATURE_FLAGS.MISSED_NOTIFICATION_DIGEST,
  FLIPT_FEATURE_FLAGS.MISSED_NOTIFICATION_DIGEST_OLDER_ACCOUNTS,
]);

// 🔴 SHARED_STATE — this module is emitted TWICE in the production server build.
// Measured, not assumed: `[flipt] eval cache TTL:` appears exactly 2x on every pod
// (488 lines across 244 pod streams), against ONE `[instrumentation] Running in
// nodejs runtime`.
//
// Without the globalThis pin below, each emitted copy owned a PRIVATE wasm client,
// a private config poller and a private pair of eval caches. Two consequences, and
// the second is why this is pinned rather than documented:
//
//   1. Duplicated work per pod — two wasm engines and two 60s config polls.
//   2. Any reader that closes over "the" client sees ONE of the two. That is
//      exactly how `civitai_app_heavy_bulkhead_active`/`_rejects` emitted zero
//      series for 74 days while looking registered, deployed and healthy (#4173).
//      `getFliptCacheStats` below is precisely
//      such a reader, so an unpinned client would make the eval-cache metrics a
//      confident half-measurement — worse than their absence, because the number
//      they exist to arbitrate (TTL-bound vs capacity-bound) is biased by the
//      split: one key space divided across two caches at the same ceiling rotates
//      far less than one cache holding all of it, which reads as "TTL-bound" and
//      sends you to the knob that changes nothing.
//
// Vitest cannot see a dropped pin (it loads each module once). `??=`
// specifically, not `=`: `=` makes the second copy REPLACE the first's client
// instead of adopting it, which is the original bug in one character.
declare global {
  // eslint-disable-next-line no-var
  var __civitaiFliptClient: ReturnType<typeof createFliptClient> | undefined;
}

// The `flipt-eval-key-projection` switch, read through the client it configures (the client does
// not consult the gate for that inner read). With this module emitted twice, the client keeps the
// gate of the copy that built it; the other copy's gate is never called.
const evalKeyProjectionGate = createCachedFlagGate(() =>
  globalThis.__civitaiFliptClient
    ? globalThis.__civitaiFliptClient.isEnabledSync(FLIPT_FEATURE_FLAGS.FLIPT_EVAL_KEY_PROJECTION)
    : null
);

const flipt = (globalThis.__civitaiFliptClient ??= createFliptClient({
  url: env.FLIPT_URL,
  clientToken: env.FLIPT_FETCHER_SECRET,
  cacheBypass: FLIPT_EVAL_CACHE_BYPASS,
  projectEvalCacheKeys: evalKeyProjectionGate,
  onInitError: (error) => {
    logToAxiom(
      {
        type: 'init-flipt-error',
        error: error.message,
        cause: error.cause,
        stack: error.stack,
      },
      'temp-search'
    );
  },
  // One record per error, the stack in a field, so its stdout copy stays one line.
  onEvalError: (error, flag) =>
    logToAxiom({
      name: 'flipt-eval-error',
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      payload: { flag },
    }),
}));

// 🔴 THE ENTITY-ID TRAP. All four evaluators below take `(flag, entityId?,
// context?)`, and the two arguments are NOT interchangeable. A Flipt segment
// constraint reads one of two inputs depending on its TYPE:
// `ENTITY_ID_COMPARISON_TYPE` matches the `entityId` argument, while
// `STRING_COMPARISON_TYPE` matches a named property of the `context`. Of the 15
// segments in flipt-state today, 12 are the latter — including every identity,
// tier and cohort segment we have (`moderators`, `testers`, `early-adopters`,
// `members`, `app-dev-testers`, `CreatorProgram`, …).
//
// So `isFlipt(FLAG, String(user.id))` cannot match any of those, for anybody.
// It returns the flag's base `enabled` value instead, which is indistinguishable
// from an honest "this user is not in the segment" — no error, no log line. Pass
// `buildFliptContext(user)`, or at minimum the properties you actually know.
// `buildFliptContext`’s output is pinned by `flipt-eval-context.test.ts`, against a HAND-COPIED
// model of the segment constraints — nothing reads flipt-state, so a segment changing shape
// upstream is caught by review only. No call site is SCANNED — though a few high-cost sites
// have their own seam tests asserting the evaluation arguments by name: `resolveTestingAccess`,
// the feedback gate, and the app-blocks store pair.
export const isFlipt = flipt.isEnabled;
export const getFliptVariant = flipt.getVariant;
export const getFliptVariantDetailSync = flipt.getVariantDetailSync;
export const getFliptBoolean = flipt.getBoolean;
export const isFliptSync = flipt.isEnabledSync;
// `null` when the flag could not be read (Flipt unreachable with no snapshot, or an unknown key),
// for a gate that must fail CLOSED; `isFlipt` answers `false` for both. Honors local overrides.
export const readFliptBoolean = flipt.readBoolean;
export const ensureFliptInitialized = flipt.ensureInitialized;
// Eval-cache counters for ~/server/metrics/flipt-eval-cache.metrics. Closes over the
// caches (no `this`), so unbinding here is safe — same as the accessors above.
export const getFliptCacheStats = flipt.getCacheStats;
// Moves whenever the flag state this process evaluates against may have changed (see the package's
// `getStateVersion`), and the eval-cache TTL that bounds how long evaluations cached before such a
// move keep answering. For `getFeatureFlags`' version-keyed result cache (feature-flags.service.ts).
export const getFliptStateVersion = flipt.getStateVersion;
export const getFliptEvalCacheTtlMs = (): number => flipt.config.evalCacheTtlMs;
// The underlying SDK client (or `null` before init), for a short-lived process that must
// `close()` it on the way out — its config poller is a timer that otherwise keeps the
// process alive. `getClientSync` closes over the instance (no `this`), like the above.
export const getFliptClientSync = flipt.getClientSync;
// A flag's type in the flag state being evaluated, read without evaluating it.
export const getFliptFlagType = flipt.getFlagType;
// Registers the last-known flag-state store. Called once at server boot by
// ~/server/flipt/snapshot-store (it needs sysRedis, which this module must not import: it is in
// the _app client graph, and ~/server/redis/client imports this module).
export const setFliptSnapshotStore = flipt.setSnapshotStore;
// A `FLIPT_LOCAL_OVERRIDES` value for one flag (never set in production), for a gate that reads the
// SDK client directly and would otherwise not see it.
export const getFliptLocalOverride = (flag: string): string | undefined =>
  flipt.config.localOverrides[flag];

// Build the inner `(entityId, metricType, day, total)` subquery the direct CH
// read sites (search-index / comic populate / metric-helpers) sum over. `where`
// is the caller's full WHERE clause (e.g. "WHERE entityType = 'Image' AND ...").
// Reads the already-FINAL view `entityMetricDailyAgg_v2`, so we select total
// directly (no argMax dedup). Selecting metricType is harmless even for callers
// that only group by day (it's just carried through the subquery).
//
// This MUST stay on the same table as the other entity-metric reader,
// `MetricService` (the watcher-fed `metrics:*` cache populate), which hardcodes
// `entityMetricDailyAgg_v2` in event-engine-common.
//
// Why that matters: the legacy ReplacingMergeTree `entityMetricDailyAgg_new`
// was DROPPED from ClickHouse on 2026-06-24. A reader still pointed at it threw
// `UNKNOWN_TABLE` (~100k/hr) → 500s on /api/v1/images and on-site image feeds.
// v2 is permanent — never repoint either reader at `_new`.
export function buildEntityMetricPerDaySource(where: string): string {
  return `(
      SELECT entityId, metricType, day, total
      FROM entityMetricDailyAgg_v2
      ${where}
    )`;
}
