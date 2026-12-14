// App Blocks — per-app runtime observability (prom-client).
//
// Closes the runtime-health gap for the App Blocks platform: third-party
// mini-apps rendered as iframes on model pages + /apps/run pages previously
// had NO per-app telemetry, so render failures and per-app API errors were
// invisible until a human reported them. These metrics are pure prom-client
// (no new infra, no ClickHouse migration) and are scraped by the same
// /api/metrics endpoint that exposes every other app metric.
//
// Three signals:
//   1. Per-app REST RED — emitted from block-scope.middleware for every
//      block-JWT-authed /api/v1/blocks/* call.
//   2. Render-failure signal — emitted from the /api/track/block-render beacon
//      route (ok at BLOCK_READY, error on a host render failure).
//   3. Cap-limit DEGRADE signal — emitted from app-cap-limits.service when the
//      per-app spend/velocity resolver falls back to the strictest tier.
//   4. Spend-cap REJECTION signal — emitted from app-spend-cap.service for every
//      generation submit the per-app aggregate cap actually DENIES. (3) counts
//      how often the LIMITS could not be resolved; (4) counts how many real
//      generations were turned away. They are not substitutes: (3) is
//      rate-capped by a 5s fallback cache, so a 10-submit degrade and a
//      10,000-submit degrade produce the same counter value.
//
// prom-client GOTCHA: Next.js can import a module twice (hot reload / route
// bundling), and prom-client throws if a metric name is registered twice. Every
// getter below is a get-or-create guard against the DEFAULT global registry
// (`client.register`) — a second import reuses the existing metric instance,
// exactly like ~/server/metrics/feed-image-existence-check.metrics.ts.
//
// CARDINALITY BUDGET: `app_block_id` is bounded to APPROVED apps (dozens today;
// could reach hundreds at true-public GA). Acceptable for prom labels now. At
// GA an allowlist/cap (bucket unknown ids into 'other') may be needed — the
// render beacon in particular takes app_block_id from a same-origin client body
// (not a verified JWT like the REST-RED path), so a GA hardening pass should
// cap it there first. `endpoint`, `result`, and `slot_id` are strictly
// enumerated (see AppBlockEndpoint / normalizeSlotId / *Result below) so they
// can never blow up cardinality regardless of client input.
import client, { type Counter, type Gauge, type Histogram, type Registry } from 'prom-client';
// The block-scope VOCABULARY, imported only to CLAMP a label. A pure constants module — no
// server graph — so it costs this metrics module nothing at load time, and it is what keeps
// `scope` a bounded label rather than a bounded-by-convention one.
import { isKnownBlockScope } from '~/shared/constants/block-scope.constants';
// Type-only: the document store's closed error-code set, so the `code` label is typed by it.
import type { StorageApiCode } from '~/server/services/apps/doc-store-api';
import type { AppSubmitFailureReason } from '~/shared/constants/app-telemetry.constants';

/**
 * Low-cardinality LOGICAL endpoint names for the block REST surface. Passed by
 * each `withBlockScope(...)` call site, so ids in the path can never leak into
 * the label.
 *
 * 🔴 "DERIVED FROM THE HANDLER" IS NO LONGER THE WHOLE STORY, and the
 * distinction that survives is the one that matters. A call site may pass a
 * RESOLVER instead of a literal, and `blocks/tools` does — its label depends on
 * `req.method`. So the label is not purely handler-derived any more. What is
 * still absolute: every value a resolver can return is written out at the call
 * site and typed as this union, so the label set stays enumerated and bounded,
 * and nothing is ever derived from `req.url` or any other free-form
 * client-controlled input.
 */
export type AppBlockEndpoint =
  | 'buzz'
  | 'tip'
  | 'tip_allowance'
  | 'images'
  | 'models'
  | 'model_detail'
  | 'me'
  | 'collections'
  | 'collection'
  | 'collection_follow'
  | 'shared_storage_top'
  | 'shared_storage_increment'
  // The shared READ surface (`/api/v1/blocks/shared-storage/{list,item,counts}`) —
  // the v1 replacement for the postMessage SHARED_* bridge reads. THREE labels for
  // three genuinely different workloads over one datastore: `list` is the paged
  // feed scan (the only one of the three that can be slow, and the only one that
  // paginates), `item` is a primary-key point read, `counts` is a bounded
  // `ANY($1)` batch. Merging them would drop a constant-time point read into the
  // same series as the scan and leave the p95 unreadable — the same argument that
  // split 'tools' from 'tools_call' below.
  | 'shared_storage_list'
  | 'shared_storage_item'
  | 'shared_storage_counts'
  // The shared WRITE surface (`/api/v1/blocks/shared-storage/{append,update,vote,
  // unvote,withdraw,report}`) — the v1 replacement for the postMessage SHARED_*
  // bridge writes, completing the pair the three read labels above started. SIX
  // labels, for the same reason there were three: these are not one workload.
  // `append`/`update` run a BLOCKING EXTERNAL content-moderation call before
  // touching the DB, so their latency is dominated by a third party;
  // `vote`/`unvote` are a single round-trip CTE; `withdraw` is a transaction plus
  // an FK cascade; `report` is a dedup insert. Merging them would put the only
  // calls here that can be slow for an external reason into the same series as
  // the ones that structurally cannot, and the p95 would answer no question at
  // all. They also carry different rate-limit budgets (daily / per-minute /
  // daily), which is the other dimension an operator reads these series for.
  | 'shared_storage_append'
  | 'shared_storage_update'
  | 'shared_storage_vote'
  | 'shared_storage_unvote'
  | 'shared_storage_withdraw'
  | 'shared_storage_report'
  // The WORKFLOW surface (`/api/v1/blocks/workflows/{submit,estimate,poll,cancel}`)
  // — the v1 replacement for the postMessage {SUBMIT,ESTIMATE,POLL,CANCEL}_WORKFLOW
  // bridge messages. FOUR labels, and the split is not stylistic: these are the
  // most different four workloads on this surface.
  //
  // `submit` is the only one that MOVES MONEY, and the only one whose latency
  // includes a whatIf quote, several Redis reservations and an orchestrator
  // submit. `estimate` is the whatIf alone — no spend, no queue, and the call a
  // person makes repeatedly while adjusting parameters, so it outnumbers the
  // others by an order of magnitude. `poll` is a block's watch loop: the
  // highest-RATE label here by far AND the only one that can deliberately be held
  // open for seconds (the `waitSeconds` long poll), so its duration histogram
  // means something entirely different from the others'. `cancel` is GET + PATCH
  // + GET against the orchestrator — the rarest and the heaviest per call.
  //
  // Merging any pair makes the RED series unreadable in the direction an operator
  // actually reads it: a long-poll `poll` sharing a series with `submit` puts a
  // deliberate multi-second hold into the p95 of the SPEND path, and a spend
  // failure disappears into the volume of estimates. They also charge DIFFERENT
  // rate-limit buckets — `poll` its own `:poll:` bucket, `estimate`/`cancel` the
  // catalog bucket, `submit` its own `:submit:` and `:submit-user:` buckets — which is the other
  // dimension these series get read for.
  | 'workflows_submit'
  | 'workflows_estimate'
  | 'workflows_poll'
  | 'workflows_cancel'
  // A delegate agent keeping a finished output as a private generation source
  // (`/api/v1/blocks/generation-sources/persist`).
  | 'generation_source_persist'
  // The app-generator SUBQUEUE read (`/api/v1/blocks/workflows/query`) — the REST
  // twin of QUERY_APP_WORKFLOWS. Its own label for the same reason the four above
  // are split: it is a paged orchestrator LIST returning up to 50 projections per
  // call, so its duration is a function of PAGE SIZE and of how much the viewer
  // has generated through this app, which no other label here varies with. It
  // also charges the CATALOG rate-limit bucket and — unlike `poll`, which sheds a
  // 429 by RESOLVING a non-terminal snapshot — surfaces that refusal as a real
  // non-2xx rather than a 200.
  //
  // 🔴 DO NOT READ THAT AS "the throttle is visible on this series". An earlier
  // draft of this comment said the error rate here reads as "blocks are being
  // throttled on the subqueue", and that is FALSE: `statusToRequestResult` below
  // maps 401/403 to `forbidden`, >=500 to `server_error` and EVERYTHING ELSE >=400
  // to `client_error` — so a 429 is indistinguishable from a 400 on
  // `civitai_app_block_requests_total`, and 400 is exactly the class this route
  // makes easiest to hit (its `unrecognized_keys` refusals). This label is for
  // per-endpoint ATTRIBUTION and latency, which it does give.
  //
  // The throttle's own signal is `civitai_app_block_rate_limit_refusals_total{surface=
  // "bridge", bucket="catalog"}` (per app; the log line names the procedure);
  // `services/__tests__/no-unrecorded-block-rate-limit-refusal.test.ts` fails when a limiter
  // call site does not record. The rate-limited POPULATION is owned by
  // `RATE_LIMIT_DECISION_LEDGER` in `no-unlimited-block-bridge-proc.test.ts`.
  | 'workflows_query'
  // The PER-VIEWER app-storage surface (`/api/v1/blocks/app-storage/{get,set,
  // delete,list,quota}`) — the v1 replacement for the postMessage APP_STORAGE_*
  // bridge messages, and the per-viewer counterpart to the `shared_storage_*`
  // labels above. FIVE labels, split on the same grounds those were: these are
  // not one workload.
  //
  // `get` and `delete` are single-row primary-key operations against
  // (block_instance, user, key) — constant time, and the only two here that
  // structurally cannot be slow. `list` is the paged prefix scan and the only one
  // that paginates, so it is the only one whose duration grows with how much a
  // viewer has stored. `set` is the heaviest by a wide margin AND the only one
  // that can refuse for a reason other than authorization: it runs a pre-flight
  // quota read, a size-prediction round trip and then the insert.
  // `quota` is a counter read that touches no `kv` row at all.
  //
  // Merging them would make the RED series unreadable in the direction an
  // operator reads it: a prefix scan over a large keyspace sharing a series with
  // a point read leaves the p95 meaningless, and — the one that actually matters
  // — a rising `set` error rate is how an app hitting its 50MB app ceiling or a
  // viewer hitting their 2MB sub-budget becomes visible, and that signal would
  // vanish into the volume of reads.
  | 'app_storage_get'
  | 'app_storage_set'
  | 'app_storage_delete'
  | 'app_storage_list'
  | 'app_storage_quota'
  // The DOCUMENT STORE (`/api/v1/blocks/storage/…`, one catch-all route). Three labels by
  // workload, resolved per request from method + path shape: `info` (declaration + usage),
  // `read` (list / get / batch get), `write` (document create / put / delete — the only
  // ones that can run content moderation and charge quota).
  | 'storage_info'
  | 'storage_read'
  | 'storage_write'
  // The report moderation API (`POST /api/v1/blocks/moderation/reports`,
  // `doc-store-report-api.ts`): a dedup insert behind a daily budget, its own workload.
  | 'storage_report'
  // The per-viewer checkpoint override write — the REST twin of the
  // SET_USER_CHECKPOINT bridge message. Its own label rather than being folded
  // into a settings-shaped bucket: it is the only REST route that writes
  // `block_user_settings`, and its error rate is how "viewers cannot pin a
  // checkpoint right now" becomes visible — a product question an operator
  // asks on its own, not one to read out of a shared series.
  | 'user_checkpoint_set'
  // The per-viewer GATED image read (`/api/v1/blocks/gated-images`) — the v1
  // replacement for the `GET_IMAGES_BY_IDS` bridge message. Its OWN label rather
  // than folding into 'images', because the two share a noun and nothing else:
  // 'images' is a Meilisearch catalog SEARCH over the whole public corpus, whose
  // RED series is dominated by search latency and Meili brownouts, while this is
  // a bounded `id = ANY(...)` row read on the replica, scoped to ONE app's own
  // published rows. Merging them would drop a constant-shape point read into the
  // p95 of the only block route that can be slow for an external reason — and, in
  // the direction an operator actually reads these, a rising error rate here (a
  // grid rendering blanks for every viewer) would vanish into the volume of
  // catalog searches. Same bucket, different question when it fails.
  | 'gated_images'
  // REST twin of `GET_WORKFLOW_MEDIA`: stored media refs → viewer-bound media URLs. No orchestrator call.
  | 'workflow_media'
  | 'generation_resources'
  // Own label: a static in-memory read must not sit in generation_resources' (replica) p95.
  | 'generation_samplers'
  // The resource-intent primitive (`POST /api/v1/blocks/resource-intent`). Its
  // OWN label rather than folding into 'generation_resources': that route is a
  // bounded id-keyed rehydrate, this one is up to two sequential vendor round trips (up to three calls)
  // plus up to two Meili searches, so its latency is dominated by an external service —
  // merging them would bury the only block route that can be slow for a
  // vendor-billing reason inside a constant-time read's p95.
  | 'resource_intent'
  // The read-only chat-tool surface (#398 AC5). It is a model-shaped view of
  // the SAME clamped catalog path 'models' serves, and it shares that
  // endpoint's per-token rate-limit budget deliberately — so it gets its own
  // label for attribution, not its own allowance.
  //
  // 🔴 TWO LABELS FOR ONE PATH, BECAUSE ONE PATH SERVES TWO DIFFERENT
  // WORKLOADS. `GET /api/v1/blocks/tools` returns static declarations from an
  // in-process registry; `POST` runs a Meilisearch query and a catalog read.
  // Labelling both 'tools' merged a free constant-time read with the only
  // request on this route that can be slow, rate-limited or 503 — so the RED
  // series could not answer "are tool CALLS degrading", which is the question
  // it exists for. The p95 of the merged series is dominated by whichever
  // outnumbers the other, and the declarations GET outnumbers the calls.
  | 'tools'
  | 'tools_call'
  // The DIGITAL GOODS surface. Two labels for two workloads that share nothing
  // but a noun: `goods_purchase` is the only SPEND route outside the workflow
  // family — it takes a per-instance limiter, a daily-cap reservation, a Buzz
  // debit, a DB transaction and a payout leg, and its error rate is how "the
  // buy button is failing" becomes visible. `entitlements` is a bounded index
  // read of one viewer's rows for one app, which structurally cannot be slow.
  // Merging them would put the checkout path's p95 behind the volume of a
  // read every app makes on mount.
  | 'goods_purchase'
  | 'entitlements'
  // App Store sub-listings (store items): the two writes and the author's own read.
  | 'sub_listings_upsert'
  | 'sub_listings_withdraw'
  | 'sub_listings_mine';
// NOTE ON THE BUZZ SELF-READS — one of the four is back, three are not.
//
// 'buzz' IS in the union above, because `src/pages/api/v1/blocks/buzz.ts` exists
// again: the balance readout was RESTORED as a `withBlockScope` REST route so a
// block can read its viewer's balance by direct fetch, without a page host in
// the middle (the bridge requires one, which leaves model-slot and
// non-page-hosted blocks with no balance read at all). It is metered here like
// every other REST endpoint. Its tRPC twin `blocks.getMyBuzzBalance` is
// unchanged and still serves the page-host bridge; the two return the identical
// `{ blue, green, yellow }` projection on purpose.
//
// The other three self-reads — transactions / daily-compensation / accounts —
// remain RETIRED as REST routes and are host-mediated tRPC MUTATIONS only
// (`blocks.getMyBuzz{Transactions,Accounts}`, `blocks.getMyDailyCompensation`),
// so they are not metered via this per-endpoint label (mutations carry their own
// tRPC metrics). The former 'buzz_transactions' / 'buzz_daily_compensation' /
// 'buzz_accounts' entries were dropped with those endpoints and stay dropped.

/**
 * `not_found` is a READ MISS, not an error: a document-store GET for a key that does not exist
 * yet. An app's first read of a key it has never written is a 404 by contract, so counting it as
 * `client_error` inflated every storage-using app's error ratio with its own normal first run.
 * It is its own value rather than folded into `success` so the miss rate stays readable. Only a
 * response the handler explicitly marked (`markBlockRequestReadMiss`) gets it; every other 404
 * (an unknown route, an undeclared collection) is still `client_error`.
 */
export type AppBlockRequestResult =
  | 'success'
  | 'client_error'
  | 'server_error'
  | 'forbidden'
  | 'not_found';

export type AppBlockRenderResult = 'ok' | 'error';

/**
 * LAUNCH-LATENCY phase enum. A mirror of the client-side union in
 * `~/components/AppBlocks/launchTimings`, declared again here rather than
 * imported so this module never pulls a client module into the server graph.
 *
 * 🔴 It is also the cardinality bound, and it is CODE-OWNED: the `phase` label
 * is never taken from the beacon body. The client sends named numeric fields;
 * this module maps them onto these literals. A client cannot invent a third —
 * including by sending `frameFetchMs`, which is deliberately not mapped (see the
 * DEFERRED note in launchTimings.ts) and is pinned by a test.
 */
export const APP_BLOCK_LAUNCH_PHASES = ['token_mint', 'init_wait'] as const;
export type AppBlockLaunchPhase = (typeof APP_BLOCK_LAUNCH_PHASES)[number];

/**
 * The `hello` stratifier's closed label set. CODE-OWNED, exactly like `phase`:
 * the beacon carries a BOOLEAN and this module maps it onto these two literals,
 * so no client-supplied string can ever reach a label value.
 *
 * 🔴 MEANING — one fact, named precisely, because two readings exist and they
 * disagree on real launches:
 *
 *   `yes` — the guest sent BLOCK_HELLO at some point during the launch window.
 *   `no`  — it did not.
 *
 * 🔴 IT IS **NOT** "the accelerator fired an extra BLOCK_INIT". A hello arriving
 * before the controller starts is recorded but posts nothing (`start()` posts
 * immediately anyway). Under the other reading that launch would be filed `no`
 * while its listener was demonstrably attached — pushing a fast,
 * accelerator-capable launch into the population that exists to isolate
 * cadence-bound ones, and biasing the read toward "the change did nothing".
 * The client-side argument is on `LaunchMarks.helloSeen`.
 *
 * WHY IT EXISTS: the four deployed apps shipping the accelerator are the
 * majority of launch traffic, and BLOCK_HELLO short-circuits precisely the wait
 * the re-post cadence governs. Without this label the fleet-wide `init_wait`
 * distribution is mostly composed of launches the cadence change barely touches,
 * that mass cannot be separated (the phase histogram carries no `app_block_id`
 * by design), and a diluted null is indistinguishable from no effect.
 */
export const APP_BLOCK_LAUNCH_HELLO = ['yes', 'no', 'unknown'] as const;
export type AppBlockLaunchHello = (typeof APP_BLOCK_LAUNCH_HELLO)[number];

/**
 * Map the beacon's boolean onto the label. TOTAL — every launch gets a bucket.
 *
 * 🔴 ABSENT IS NEITHER `yes` NOR `no`; IT IS ITS OWN VALUE. A client older than
 * this field omits it; a launch that saw no hello sends `false`. Collapsing the
 * two would file every stale-client launch into the `no` population this metric
 * exists to isolate — a systematic bias in the direction that flatters the
 * cadence change.
 *
 * 🔴 BUT DROPPING THE SAMPLE IS ALSO WRONG, and that was this function's first
 * design. Measured: on the previous revision a beacon with no `hello` key
 * contributed NO `launch_phase_seconds` sample at all, while the same beacon
 * against the pre-label module contributed one. That is a silent COVERAGE
 * REGRESSION on an existing metric — and it is not bounded by a deploy window,
 * because the "old client" here is a BROWSER BUNDLE, not a server pod: the
 * beacon route deliberately skips the client-version middleware, so a tab opened
 * before the deploy keeps sending the old shape for as long as it stays open.
 *
 * Worse, the loss is CORRELATED with the thing being measured. A pre-label
 * bundle is also a pre-cadence-change bundle, so the dropped launches are
 * systematically the slow-cadence ones — removing them makes the unstratified
 * phase aggregate look FASTER than reality across the deploy, in the direction
 * that flatters the change. A drop is only harmless when droppedness is
 * independent of latency, and here it is not.
 *
 * So the third bucket keeps the sample VISIBLE without contaminating either
 * analysis population: `sum without (hello)` recovers exactly the pre-label
 * series, `yes`/`no` stay clean, and the size of the stale-client tail is a
 * value anyone can read off the metric instead of a `_count` divergence nobody
 * is watching. (Checked: nothing in the cluster repo alerts on or dashboards
 * these series, so that divergence would never have been noticed.)
 */
export function launchHelloLabel(value: unknown): AppBlockLaunchHello {
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return 'unknown';
}

/**
 * Why `resolveAppCapLimits` fell back to `STRICTEST_APP_CAP_LIMITS` instead of
 * resolving the app's real ceilings. The two mean DIFFERENT things and an
 * operator responds to them differently, which is the whole reason this is a
 * label and not one undifferentiated counter:
 *
 *   - `db_error`    — the `app_blocks` read THREW (DB unreachable, pool
 *                     exhausted, the override columns not yet applied in this
 *                     environment). INFRA trouble; usually fleet-wide and
 *                     correlated with other DB symptoms. Every app degrades at
 *                     once. This is the page-worthy one.
 *   - `missing_row` — the read SUCCEEDED and returned nothing. There is no such
 *                     app: a newly created app racing its first submit, an app
 *                     deleted mid-session, or a synthetic dev id that slipped
 *                     the caller's `claims.dev` exclusion. Scoped to ONE app,
 *                     and a steady non-zero rate here means a real bug in an
 *                     id-minting path, not a database problem.
 *
 * 🔴 Both resolve to a REAL, enforced ceiling (today's shipped 5,000,000/120) —
 * never to "uncapped". The signal exists because the degrade is otherwise
 * INVISIBLE: an app silently pinned to the strictest tier looks exactly like an
 * app that is simply busy, right up until its users start seeing abuse
 * rejections it did not earn.
 */
export type AppCapLimitsDegradeReason = 'db_error' | 'missing_row';

/**
 * Why `reserveAppSpend` REJECTED one block-initiated generation submit. This is
 * the SINGLE SOURCE for the union — `ReserveAppSpendResult['reason']` in
 * `app-spend-cap.service.ts` is this same type (imported type-only, so nothing
 * pulls prom-client into that module's static graph). Keeping one declaration is
 * what stops the label set and the service's own contract from drifting apart:
 * a new rejection cause cannot be returned without appearing here, and adding
 * one here is a deliberate, reviewable widening of the metric's cardinality.
 *
 *   - `daily`       — the per-app daily Buzz ceiling would be exceeded. The
 *                     MONEY bound: this app's viewers have collectively spent
 *                     its budget for the UTC day. Expected to be sticky (it
 *                     stays denied until the day rolls over).
 *   - `velocity`    — the per-app short-window generation ceiling was exceeded.
 *                     The RATE bound: bursty and self-clearing within one
 *                     window, and the one a legitimately busy app trips first.
 *   - `unavailable` — a Redis error, or a limit-resolution throw, on the reserve
 *                     path → fail closed (deny, no spend). NOT an abuse signal
 *                     at all: it is infra, and every app is denied at once.
 *
 * 🔴 EXACTLY THESE THREE, and `reason` is the ONLY label. See the counter below
 * for why no app/user/block id may join them.
 */
export const APP_SPEND_CAP_REJECTION_REASONS = ['daily', 'velocity', 'unavailable'] as const;

export type AppSpendCapRejectionReason = (typeof APP_SPEND_CAP_REJECTION_REASONS)[number];

/**
 * The `reason` label of `civitai_app_block_succeeded_without_media_total` — see
 * the counter. `absent` is the defect signal to alert on.
 */
export const APP_BLOCK_SUCCEEDED_WITHOUT_MEDIA_REASONS = ['absent', 'unavailable'] as const;

export type AppBlockSucceededWithoutMediaReason =
  (typeof APP_BLOCK_SUCCEEDED_WITHOUT_MEDIA_REASONS)[number];

/**
 * The viewer-confirmed quote kinds — `kind:'training'` and the confirmed pass-through
 * step. The ONLY label of `civitai_app_block_confirmed_quote_overcharge_total`.
 */
export const APP_BLOCK_CONFIRMED_QUOTE_KINDS = ['training', 'step'] as const;

export type AppBlockConfirmedQuoteKind = (typeof APP_BLOCK_CONFIRMED_QUOTE_KINDS)[number];

/**
 * The NON-`ok` verdicts of `withBlockScope`'s approved-status gate. Kept as a code-owned
 * union (not a free string) so the `reason` label stays a bounded 4-series set.
 *
 * 🔴 THREE OF THESE REFUSE AND ONE DOES NOT, which is why this is not called `…REFUSALS`:
 * `not_found` is counted and then SERVED. See the counter's own comment for the argument.
 */
/**
 * Which guard refused: the REST wrapper (`withBlockScope`) or the tRPC bridge
 * (`authorizeBlockBridgeToken`). Both read the SAME `BlockRevocation.isRevoked`, so a
 * series that could not tell them apart would leave you unable to say which half of the
 * surface a refusal came from.
 */
export const APP_BLOCK_REVOCATION_SURFACES = ['rest', 'bridge'] as const;
export type AppBlockRevocationSurface = (typeof APP_BLOCK_REVOCATION_SURFACES)[number];

/**
 * The blockInstanceId NAMESPACES a revocation refusal can name. Bounded on purpose — the
 * instance id itself is unbounded and must never become a label.
 *
 * 🔴 THE NAMESPACE IS THE LABEL THAT EARNS ITS KEEP. A revocation gap is always
 * namespace-shaped: clawgate #618 shipped a writer covering one namespace of five while
 * every comment claimed all of them, and later rounds found `page_` was really FIVE
 * mint shapes. A refusal counter split this way makes "this surface has never once
 * refused" a readable, falsifiable statement per namespace instead of one flat number.
 */
export const APP_BLOCK_REVOCATION_NAMESPACES = [
  'bki',
  'mbi',
  'bus_pub',
  'bus_view',
  'pdb',
  'page',
  'page_pubreq',
  'page_local',
  'other',
] as const;
export type AppBlockRevocationNamespace = (typeof APP_BLOCK_REVOCATION_NAMESPACES)[number];

/**
 * Bucket a blockInstanceId to its namespace. ORDER MATTERS: the `page_pubreq_` and
 * `page_local_` shapes are prefixed by `page_`, so they must be tested BEFORE it or they
 * collapse into it — which is exactly the collapse that hid the two uncovered dev-token
 * shapes from a prefix-granular guard.
 */
export function revocationNamespaceLabel(blockInstanceId: unknown): AppBlockRevocationNamespace {
  if (typeof blockInstanceId !== 'string') return 'other';
  if (blockInstanceId.startsWith('page_pubreq_')) return 'page_pubreq';
  if (blockInstanceId.startsWith('page_local_')) return 'page_local';
  if (blockInstanceId.startsWith('page_')) return 'page';
  if (blockInstanceId.startsWith('bus_pub_')) return 'bus_pub';
  if (blockInstanceId.startsWith('bus_view_')) return 'bus_view';
  if (blockInstanceId.startsWith('pdb_')) return 'pdb';
  if (blockInstanceId.startsWith('bki_')) return 'bki';
  if (blockInstanceId.startsWith('mbi_')) return 'mbi';
  return 'other';
}

/**
 * The post-from-app doors whose shared preamble can refuse an unhydratable
 * token subject: `blocks.createPostFromApp` (the write),
 * `blocks.previewPostFromApp` (the read-only dry run), and `upload` — the
 * persist of an app's `bytes` upload, `blocks.persistAppUploadImage`.
 *
 * 🔴 THE SPLIT IS LOAD-BEARING AND NOT COSMETIC. Every one of these runs the
 * identical preamble, so a combined number would leave an operator unable to say
 * whether a spike cost anyone a real post. A refused `create` is a post the viewer
 * intended to make and did not get; a refused `preview` cost them a dialog; a
 * refused `upload` cost them an image the app made, before any post. Those warrant
 * different urgency, and the label is the only thing that can tell them apart —
 * there is no per-request log to fall back on for this deployment.
 */
export const APP_BLOCK_POST_SURFACES = ['preview', 'create', 'upload'] as const;
export type AppBlockPostSurface = (typeof APP_BLOCK_POST_SURFACES)[number];

export const APP_BLOCK_REST_APPROVAL_VERDICT_REASONS = [
  'not_approved',
  'not_found',
  'lookup_failed',
  /**
   * The dev-tunnel re-check could not be completed (clawgate #571). Refuses like
   * `not_approved`, counted separately so a cache incident is not indistinguishable from
   * the stale-dev-token population that verdict exists to create.
   *
   * ⚠️ THIS LIST IS A THIRD EDIT SITE, NOT DERIVED. It is a hand-maintained union
   * alongside `AppBlockApprovalVerdict` and the two callers' mappings; a new verdict needs
   * all four. The compiler does force it — `recordBlockRestApprovalVerdict(approval)` in
   * `block-scope.middleware` fails to type-check until the label exists — so this cannot
   * be forgotten silently, but it is easy to be surprised by.
   */
  'tunnel_lookup_failed',
] as const;
export type AppBlockRestApprovalVerdictReason =
  (typeof APP_BLOCK_REST_APPROVAL_VERDICT_REASONS)[number];

/** Known render slots. Anything else is bucketed to 'other' to bound the label. */
const KNOWN_SLOT_IDS = new Set([
  'app.page',
  'model.sidebar_top',
  'model.below_images',
  'model.actions_extra',
]);

/**
 * Known render-failure discriminators the hosts emit:
 *   - timeout        — iframe never reached BLOCK_READY within the readiness window
 *   - fatal          — the block posted BLOCK_ERROR{fatal:true}
 *   - no_token       — the block token never resolved
 *   - error          — a hard token-mint failure (PageBlockHost only)
 *   - error_boundary — the host React tree threw (BlockErrorBoundary caught it)
 *   - token_lost_midsession — the host had ALREADY reached `ready` and then lost its
 *                      credential terminally (delist/suspend/revoke → the mint
 *                      settled on a terminal 4xx with nothing usable left). This is
 *                      the ONLY class that describes a teardown of a page load that
 *                      had already SUCCEEDED, which is exactly why it must be
 *                      distinguishable from the launch-failure classes above: on the
 *                      wire it arrives as a SECOND beacon for a mount whose first
 *                      beacon said `ok`. See the mid-session effect in PageBlockHost.
 * Anything else is bucketed to 'other'. A successful render uses 'none'.
 *
 * 🔴 THE ALLOWLIST IS THE CARDINALITY BOUND. `errorClass` arrives in a public,
 * client-supplied beacon body (schema-capped at 64 chars but otherwise free-form).
 * Adding a member here is the ONLY way a new value can become a prom label — every
 * other string collapses to the single 'other' bucket in `normalizeErrorClass`
 * below. Keep this set small and code-owned; never derive it from input.
 */
const KNOWN_ERROR_CLASSES = new Set([
  'timeout',
  'fatal',
  'no_token',
  'error',
  'error_boundary',
  'token_lost_midsession',
]);

/**
 * Clamp a client-supplied slotId to the enumerated slot set (unknown → 'other')
 * so the `slot_id` prom label can never explode even though the beacon body is
 * client-controlled.
 */
export function normalizeSlotId(slotId: string): string {
  return KNOWN_SLOT_IDS.has(slotId) ? slotId : 'other';
}

/**
 * Resolve the strictly-bounded `error_class` render label. A successful render
 * (`result==='ok'`) is always 'none'; on error the client-sent errorClass is
 * kept only if it's in the known set, else 'other'. A raw/unbounded errorClass
 * can never become the label (the beacon body is client-controlled).
 */
export function normalizeErrorClass(
  result: AppBlockRenderResult,
  errorClass: string | undefined
): string {
  if (result === 'ok') return 'none';
  return errorClass && KNOWN_ERROR_CLASSES.has(errorClass) ? errorClass : 'other';
}

/**
 * Map an HTTP status code to the enumerated REST `result` label. 401/403 fold
 * into `forbidden` (auth/scope rejections — the middleware's own 403s land here
 * too); other 4xx → `client_error`; 5xx → `server_error`; else `success`.
 */
/**
 * Map one client-reported millisecond leg to a histogram sample in SECONDS, or
 * `null` if it must not be observed.
 *
 * 🔴 THE TWO RULES THIS ENCODES, both of which produce a *plausible wrong
 * number* rather than an error when violated:
 *
 *   1. NEVER OBSERVE A ZERO. A leg that was not measured — a mark never taken
 *      (no token ever arrived, BLOCK_INIT never posted), a sub-millisecond delta
 *      that rounds to 0, or a hand-rolled client sending 0 — arrives as 0 or
 *      absent. A 0 in a latency histogram is indistinguishable from an instant
 *      leg and drags every percentile toward the bottom bucket, in the
 *      reassuring direction, which is why nobody notices.
 *   2. DROP, NEVER CLAMP, AN OUT-OF-RANGE SAMPLE. Mirrors
 *      `observeCustomComfyWallclockSeconds`: a clamp folds junk onto the `+Inf`
 *      edge and pollutes `_sum` and the tail with a value that never happened.
 *
 * The client applies the same two gates (`boundedDeltaMs`), deliberately — the
 * guarantee must not rest on either side alone, and this side is the one facing
 * a public, client-controlled beacon body.
 */
export function launchSampleSeconds(ms: unknown): number | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  if (!(ms > 0)) return null;
  const seconds = ms / 1000;
  if (seconds > MAX_APP_BLOCK_LAUNCH_SECONDS) return null;
  return seconds;
}

/**
 * The `initPosts` gate — the count sibling of `launchSampleSeconds`, with the
 * same two rules and one extra.
 *
 * 🔴 1. DROP, NEVER CLAMP. A clamp folds junk onto the `+Inf` edge and pollutes
 *       `_sum` and the tail. Here that would be self-defeating rather than
 *       merely untidy: a clamped 5,000 lands in the top bucket and reads as
 *       "this launch waited out many re-post ticks", manufacturing the exact
 *       evidence the metric was added to test for.
 * 🔴 2. REJECT ZERO AND NON-POSITIVE. A launch that reached BLOCK_READY posted
 *       at least one BLOCK_INIT by construction, so a 0 is a broken counter,
 *       not a fast launch — and it would bias `le=1` upward, i.e. toward "the
 *       cadence is not the problem", the reassuring answer.
 * 🔴 3. REJECT NON-INTEGERS. This is a count. A fractional value can only come
 *       from a client that is not counting posts, so it carries no information
 *       and `Math.round`ing it would invent some.
 *
 * The client applies the same three gates (`boundedInitPosts`), deliberately —
 * this side is the one facing a public, client-controlled beacon body.
 */
export function launchInitPostsSample(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value)) return null;
  if (!(value > 0)) return null;
  if (value > MAX_APP_BLOCK_LAUNCH_INIT_POSTS) return null;
  return value;
}

export function statusToRequestResult(status: number): AppBlockRequestResult {
  if (status >= 500) return 'server_error';
  if (status === 401 || status === 403) return 'forbidden';
  if (status >= 400) return 'client_error';
  return 'success';
}

/**
 * Responses a handler marked as an expected READ MISS. A WeakSet keyed on the response object, so
 * the mark lives exactly as long as the request and needs no header or field on the wire.
 */
const READ_MISS_RESPONSES = new WeakSet<object>();

/** Mark a response as a read miss (a 404 for a key that does not exist yet). Total. */
export function markBlockRequestReadMiss(res: object): void {
  try {
    READ_MISS_RESPONSES.add(res);
  } catch {
    /* instrument-only */
  }
}

/**
 * The `result` label for a finished block REST response. A 404 the handler marked as a read miss
 * is `not_found`; everything else follows `statusToRequestResult`. A marked response that ended
 * with any other status (a later write failed, say) keeps its status's label.
 */
export function blockRequestResult(res: { statusCode: number }): AppBlockRequestResult {
  if (res.statusCode === 404 && READ_MISS_RESPONSES.has(res)) return 'not_found';
  return statusToRequestResult(res.statusCode);
}

function getOrCreateCounter(
  reg: Registry,
  name: string,
  help: string,
  labelNames: string[]
): Counter<string> {
  const existing = reg.getSingleMetric(name) as Counter<string> | undefined;
  if (existing) return existing;
  return new client.Counter({ name, help, labelNames, registers: [reg] });
}

function getOrCreateGauge(
  reg: Registry,
  name: string,
  help: string,
  labelNames: string[]
): Gauge<string> {
  const existing = reg.getSingleMetric(name) as Gauge<string> | undefined;
  if (existing) return existing;
  return new client.Gauge({ name, help, labelNames, registers: [reg] });
}

function getOrCreateHistogram(
  reg: Registry,
  name: string,
  help: string,
  labelNames: string[],
  buckets?: number[]
): Histogram<string> {
  const existing = reg.getSingleMetric(name) as Histogram<string> | undefined;
  if (existing) return existing;
  // prom-client v14 throws if `buckets` is present-but-undefined (it calls
  // `.reduce` on it) — only pass the key when we actually have custom buckets,
  // otherwise let prom-client apply its DEFAULT buckets.
  return new client.Histogram({
    name,
    help,
    labelNames,
    ...(buckets ? { buckets } : {}),
    registers: [reg],
  });
}

type Bundle = {
  requestsTotal: Counter<string>;
  requestDurationSeconds: Histogram<string>;
  rendersTotal: Counter<string>;
  bridgeMessagesTotal: Counter<string>;
  customEventsTotal: Counter<string>;
  customComfyActualBuzz: Histogram<string>;
  customComfyWallclockSeconds: Histogram<string>;
  capLimitsDegradedTotal: Counter<string>;
  spendCapRejectionsTotal: Counter<string>;
  confirmedQuoteOverchargeTotal: Counter<string>;
  confirmedStepSubmitTotal: Counter<string>;
  succeededWithoutMediaTotal: Counter<string>;
  mediaVerdictTotal: Counter<string>;
  mediaServingDegradedTotal: Counter<string>;
  mediaInputRefusedTotal: Counter<string>;
  unlockChargedNotReleasedTotal: Counter<string>;
  unlockOutcomeUnknownTotal: Counter<string>;
  outputTruncatedTotal: Counter<string>;
  restApprovalVerdictsTotal: Counter<string>;
  revocationRefusalsTotal: Counter<string>;
  consentRevocationRefusalsTotal: Counter<string>;
  consentMarkerUnavailableTotal: Counter<string>;
  storageManifestUnparseableTotal: Counter<string>;
  reviewStorageCleanupTotal: Counter<string>;
  reviewStorageSweepTotal: Counter<string>;
  docStoreErrorsTotal: Counter<string>;
  docStoreEnabled: Gauge<string>;
  storageHookCallsTotal: Counter<string>;
  storageHookCallDurationSeconds: Histogram<string>;
  storageReadHookCallsTotal: Counter<string>;
  storageReadHookDocsTotal: Counter<string>;
  storageReadHookCallDurationSeconds: Histogram<string>;
  storageReadHookRunnerConfigured: Gauge<string>;
  postSubjectRefusalsTotal: Counter<string>;
  rateLimitRefusalsTotal: Counter<string>;
  docStoreUnchangedWritesTotal: Counter<string>;
  appStorageRequestsTotal: Counter<string>;
  stepPriceCheckTotal: Counter<string>;
  submitFailuresTotal: Counter<string>;
  launchTotalSeconds: Histogram<string>;
  launchPhaseSeconds: Histogram<string>;
  launchInitPostsTotal: Histogram<string>;
};

// ── App Block LAUNCH latency ────────────────────────────────────────────────
// Bucket edges chosen against the REAL constants of the launch path, not from a
// generic ladder. prom-client's defaults are structurally unable to answer the
// two questions this metric exists for: their top is 10s with nothing between 5
// and 10, and they have no edge at 0.4.
//
//   0.25 — LAUNCH_REVEAL_MS (260ms, PageBlockHost). Below this edge the launch
//          is already hidden behind the cross-fade: an "already optimal" bucket.
//   0.4 / 0.8
//        — exactly one and two INIT_RETRY_INTERVAL_MS ticks
//          (iframeInitController). The first BLOCK_INIT is posted synchronously
//          on start(); if the block's listener has not attached yet that post is
//          dropped and the next is a FULL 400ms later. If that quantization is
//          real it shows up as mass piling immediately above 0.4 — and a generic
//          0.25→0.5→1 ladder would hide it completely.
//   10   — BLOCK_READY_TIMEOUT_MS: the ceiling on ONE attempt's wait for
//          BLOCK_READY once init has started — on every surface except the
//          author's dev tunnel, which waits DEV_TUNNEL_READY_TIMEOUT_MS (30s).
//   15   — TOKEN_WAIT_TIMEOUT_MS: the ceiling on ONE attempt's wait for a token.
//
// 🔴 A `launch_total` ABOVE 15s IS REACHABLE AND LEGITIMATE — do not read the
// top bucket as a bug signal. An earlier revision of this comment claimed a
// sample above 10s was "structurally impossible on the success path" because the
// ready timeout fires first. That is true of ONE ATTEMPT and false of a LAUNCH:
// the host emits exactly one `ok` for the whole bounded auto-retry sequence,
// whichever attempt produced it, so a success can legitimately total up to
// `worstReachableLaunchMs()` = 57s. `+Inf − le=15` therefore means "recovered
// slowly", which is a real and interesting population, not a broken emitter.
//
// 🟡 KNOWN LIMITATION — the 15-60s tail is ONE undifferentiated bucket. Every
// auto-retry-recovered launch lands in `+Inf` with no resolution between "16s"
// and "57s", so the histogram can say THAT a launch was slow-recovered but not
// how slow. Deliberate: extra edges up there would cost series on every app for
// a population that is rare by construction (it takes two failed attempts — or,
// on the dev tunnel only, one slow attempt against its 30s window), and
// `_sum`/`_count` still give a usable mean for it. Revisit only if that bucket
// turns out to carry real volume.
const APP_BLOCK_LAUNCH_BUCKETS = [0.1, 0.25, 0.4, 0.6, 0.8, 1.2, 1.8, 2.5, 4, 6, 8, 10, 15];

/**
 * Upper sanity bound on a single launch sample, in seconds.
 *
 * 🔴 DERIVED FROM THE AUTO-RETRY BOUND, NOT PICKED — and the derivation is CODE,
 * in `worstReachableLaunchMs()` (`~/components/AppBlocks/pageBlockHostLogic`), not
 * this comment. A test asserts this cap exceeds it, so widening any of the five
 * host constants it reads fails loudly instead of silently walking past the cap.
 *
 * The arithmetic has been wrong in a comment twice: first at 30s ("well above
 * TOKEN_WAIT_TIMEOUT_MS (15s), the longest leg that can legitimately complete",
 * which assumed a launch is ONE attempt — it is not, the host emits one `ok` for
 * the whole bounded sequence), then at "~47s" (a sequence with two consecutive
 * `no_token`s, which `MAX_AUTO_REMINTS = 1` makes unreachable). The real worst
 * reachable success is 57s. 🔴 The margin here is therefore ~3s — deliberately
 * tight and test-guarded rather than padded.
 *
 * The 30s cap was dropping real slow successes in a slowness-correlated way,
 * trimming exactly the tail the metric exists to show. Mirrors
 * `MAX_LAUNCH_SAMPLE_MS` client-side.
 *
 * DROPPED, not clamped (see `launchSampleSeconds`).
 */
export const MAX_APP_BLOCK_LAUNCH_SECONDS = 60;

// ── launch INIT-POST-COUNT buckets ───────────────────────────────────────────
//
// 🔴 THE EDGES ARE THE HYPOTHESIS TEST, not a generic spread. The question this
// metric exists to answer is binary at `le=1`:
//
//   `le=1` share HIGH  -> most launches ack on the FIRST post, so `init_wait`
//                         is the block's own boot time and the re-post cadence
//                         is not the lever.
//   `le=1` share LOW   -> launches are waiting out re-post ticks, i.e. the
//                         cadence IS the lever and shortening it should move
//                         `init_wait` down.
//
// So 1 and 2 are both explicit edges — the whole discrimination lives in the
// gap between them, and a first bucket of `le=2` would merge exactly the two
// populations the field was added to separate. Above that the edges only need
// to show "waited a long time", so they widen fast.
//
// 14 finite edges + `+Inf` + `_sum` + `_count` = 17 series, and the histogram
// carries NO labels, so this is 17 series per pod flat — a rounding error
// against the ~864/pod the two launch-latency histograms already cost.
const APP_BLOCK_LAUNCH_INIT_POST_BUCKETS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 28, 40, 64];

/**
 * Upper sanity bound on a launch's BLOCK_INIT post count.
 *
 * 🔴 DERIVED, NOT PICKED — the derivation is CODE, in `worstReachableInitPosts()`
 * (`~/components/AppBlocks/pageBlockHostLogic`), and a test asserts this clears
 * it. Shortening the host's re-post schedule RAISES the reachable count, so a
 * cap chosen by eye starts dropping real samples the next time anyone tunes the
 * cadence — and it would drop the launches that posted the MOST, which are
 * exactly the quantization-bound ones the field exists to find. The metric would
 * then report "no quantization" by construction.
 *
 * DROPPED, not clamped (see `launchInitPostsSample`). Mirrors
 * `MAX_LAUNCH_INIT_POSTS` client-side.
 */
export const MAX_APP_BLOCK_LAUNCH_INIT_POSTS = 128;

// ── customComfy per-engine runtime/cost buckets ──────────────────────────────
// Sized for the 0–200 range that straddles the per-engine Buzz ceilings
// (zimage 90 / flux2 150 / qwen 180) so the ceiling boundaries fall ON bucket
// edges — a pre-GA `histogram_quantile` p95/p99 then reads directly against the
// ceiling a gen is fighting.
const CUSTOMCOMFY_BUZZ_BUCKETS = [10, 20, 30, 45, 60, 90, 120, 150, 180, 200];
// Wall-clock (submit→terminal-observation) seconds — same ceiling landmarks plus
// a couple of longer tails to catch a gen that queue-waits toward / past its
// timeout (the clip-risk the metric exists to surface).
const CUSTOMCOMFY_WALLCLOCK_BUCKETS = [5, 10, 20, 30, 45, 60, 90, 120, 150, 180, 200, 240];

// Upper sanity bound on an observed wall-clock sample. The submit→terminal
// wall-clock is `Date.now() - record.submittedAt`, a derived delta that a
// clock skew, a stale/corrupt `submittedAt`, or a pathologically long
// terminal-observation gap could inflate into a junk value far past any real
// gen. The physical cap is the per-engine step timeout (≤180s today); 600s
// (~10min) sits comfortably above any real queue-wait + exec for a 180s-max
// step yet well past the 240s top bucket, so a legitimate slow gen is still
// observed while a nonsense value is DROPPED (not clamped — a clamp would fold
// junk onto the +Inf edge and pollute `_sum`/quantiles).
export const MAX_CUSTOMCOMFY_WALLCLOCK_SECONDS = 600;

/**
 * Idempotent: safe to call on every request. Returns the metric instances
 * (existing or newly created) from the default registry that /api/metrics
 * scrapes.
 */
export function ensureRegisterAppBlockRuntimeMetrics(reg: Registry = client.register): Bundle {
  const requestsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_requests_total',
    'App Block REST requests by app, logical endpoint, and outcome (success|client_error|server_error|forbidden|not_found). not_found is a document-store read of a key that does not exist yet (a normal first read), NOT an error: exclude it from error ratios. Other 404s stay client_error',
    ['app_block_id', 'endpoint', 'result']
  );

  const requestDurationSeconds = getOrCreateHistogram(
    reg,
    'civitai_app_block_request_duration_seconds',
    'App Block REST request duration in seconds by app and logical endpoint',
    ['app_block_id', 'endpoint']
    // default buckets are fine for this REST surface
  );

  // Cardinality: renders_total ≈ (A+1) × 5 slot_id × 8 error_class ≈ 2040 at
  // A=50, where A = approved apps (+1 for the 'other' bucket), slot_id = 4 known
  // + 'other', and error_class = 'none' + 6 known + 'other' (8). `result` is NOT
  // an independent multiplier — it's coupled to error_class ('none' pairs only
  // with result=ok; the 6-known+'other' pair only with result=error), so the 8
  // error_class values already encode the result split. Every factor is strictly
  // bounded (see the KNOWN_* sets + boundAppBlockIdLabel), so the series count
  // stays small and CANNOT be grown by client input — only by a code change here.
  const rendersTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_renders_total',
    'App Block host render/impression outcomes by app, slot, result (ok|error), and error_class (none when ok; timeout|fatal|no_token|error|error_boundary|token_lost_midsession|other on error)',
    ['app_block_id', 'slot_id', 'result', 'error_class']
  );

  // ── postMessage BRIDGE message outcomes ──────────────────────────────────────
  //
  // 🔴 THE SERIES `renders_total` STRUCTURALLY CANNOT BE. `renders_total` fires
  // ONCE PER HOST MOUNT and reports the settled MOUNT outcome, so every failure
  // after BLOCK_READY is invisible to it — and every one of the bridge's five
  // silent drop paths lives after ready. Measured 2026-09-18: a `custom-generators`
  // gallery read was dead end-to-end while 100% of render series across all 11
  // rendering apps read `result=ok, error_class=none`, for the full 15-day
  // retention. A perfect green dashboard the entire time the defect was live. Do
  // not treat these two counters as overlapping: one grades the LAUNCH, this one
  // grades the CONVERSATION.
  //
  // 🔴 READ `handled` AS THE DENOMINATOR, NEVER THE ERROR COUNTS ALONE. A falling
  // `no_handler` rate and a falling traffic rate are the same observation without
  // it (the bare-count trap the `step_price_check` counter's `quoted`/`absent` pair
  // above exists to avoid). Alert on a RATIO.
  //
  // 🔴 AN UNHANDLED MESSAGE IS SPLIT BY THE PARITY INVENTORY, NOT LEFT TO THE
  // READER. Where `INVENTORY[type][host]` is an N/A rationale — a page-only message
  // arriving at the model slot (`GET_VIEWER`, `GET_IMAGES_BY_IDS`, …), or
  // `RESIZE_IFRAME` on the full-viewport page host — the dispatcher reports
  // `not_applicable`. `no_handler` is left for a type declared `'required'` on that
  // host (a real missing bridge) or one the inventory does not declare. Split
  // because a by-design drop counted as `no_handler` is indistinguishable from a
  // missing handler and buries it. The `host` label values are still the parity
  // inventory's own file names, so either series joins to `INVENTORY[type][host]`.
  //
  // Cardinality: (A+1) x (49+1) x 2 x 7 = 35,700 at A=50 approved apps, where
  // `boundAppBlockIdLabel` adds exactly one extra value, 'other' (it returns the
  // id or 'other', nothing else — do not copy the '+2' the launch histograms use,
  // which is wrong for the same reason). That is the largest App
  // Block label set in this module and it is the one number to re-derive before
  // adding a label here. It is acceptable only because BOTH multiplicands are
  // hard-bounded by code-owned sets — `type` by `boundBridgeMessageType` against
  // the protocol INVENTORY, `host`/`outcome` by zod enums on the beacon body — so
  // a scripted client cannot move it at all, and because in practice the reachable
  // product is far smaller (an app uses a handful of message types, on one host).
  // 🔴 DO NOT ADD `slot_id`, `block_instance_id`, OR ANY REQUEST-SCOPED FIELD:
  // prom-client retains every distinct label set in the Node heap forever across
  // ~130 scraped pods (the --max-old-space-size exit-139 OOM class). Attribution
  // beyond these four belongs in a log line.
  const bridgeMessagesTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_bridge_messages_total',
    "App Block host<-block postMessage bridge dispatch outcomes by app, message type, host, and outcome. handled = at least one registered handler was invoked (THE DENOMINATOR — read every other value as a ratio against it, never as a bare count); no_handler = this host registers no handler for a type the hostHandlerParity INVENTORY declares 'required' on this host, or a type the INVENTORY does not declare — the missing-bridge signal (a REQUEST-style one is NACKed where the protocol defines an error reply, within a per-second NACK budget; otherwise it hangs to its SDK timeout); not_applicable = this host registers no handler and the INVENTORY declares the type N/A for this host (e.g. a page-only message on IframeHost, RESIZE_IFRAME on the full-viewport PageBlockHost) — the declared design, answered on the wire exactly as no_handler is, and counted separately so it cannot bury a real no_handler; rate_limited = the 30 msg/sec inbound budget was exhausted; deduped = the same requestId arrived twice inside the 5s dedup window; no_token = a handler ran and refused because the block credential was falsy; validator_rejected = the BLOCK refused OUR reply at its own trust boundary and dropped it, so its request hangs to the SDK timeout — self-REPORTED by the block over BLOCK_MESSAGE_REJECTED, because this host cannot observe it (the SDK validator runs in the iframe after we have already replied, so we counted the same exchange `handled`), its `type` is the block->host REQUEST left hanging rather than the rejected *_RESULT reply — EXCEPT type='other', which is OVERLOADED on this outcome and reachable four ways: the SDK rejected a host PUSH (nothing hangs); the SDK could not attribute the reply to one of its pending requests; the block named a type this host's inventory does not declare, or named nothing; or the SDK clamped an undeclared requestType while a request genuinely DOES hang. So 'other' is the one value here you cannot read in EITHER direction — neither as 'a request is hanging' nor as 'nothing is hanging', and it is NOT undercounted — the SDK carries no emit budget, so magnitude on this outcome is unbounded exactly as it is for no_handler and deduped. READ A ZERO PER-APP, NEVER FLEET-WIDE: the emitter ships inside each block's own bundle, so for a given app_block_id a zero means 'no rejections' OR 'this app has not shipped a carrying @civitai/blocks-react', and the series cannot tell you which. Other apps reporting does NOT settle it — the counter goes non-zero the moment the first rebuilt app hits a rejection, so a non-zero total is not evidence any OTHER app's zero is health. `type` is clamped to the code-owned protocol inventory (unknown -> 'other') and `app_block_id` to the approved-app set (unknown -> 'other'); this beacon is public and browser-reachable, so neither is ever taken raw from the body. NOT comparable to civitai_app_block_renders_total, which fires once per MOUNT and is structurally blind to everything after BLOCK_READY",
    ['app_block_id', 'type', 'host', 'outcome']
  );

  // ── customComfy per-engine runtime/cost (App Blocks `customComfy` bridge) ────
  // Instrument-ahead-of-demand for the pre-GA question "is any engine's real p99
  // approaching its ceiling?". EMPTY until real customComfy volume
  // accrues (DARK app code, mod-gated), by design.
  //
  // Cardinality: one `engine` label per recipe's engine(s) + one `recipe` label per
  // registered recipe — both small server-side enums drawn from the code-owned recipe
  // registry (never client input), so the series count is bounded by recipes × engines.
  //
  // 🔴 NOT ONLY THE customComfy BRIDGE ANY MORE, AND NOT ONLY REGISTRY-DERIVED
  // LABELS. Every arm that reserves a post-paid CEILING settles through the same
  // record, so these also carry the inline arm ({inline, __inline__}) and the
  // denylist-only PASS-THROUGH `kind:'step'` arm ({passthrough, __passthrough__}).
  // Both are CONSTANTS chosen precisely because those arms have no registry to
  // resolve an enum from — the pass-through `$type` set is open by construction —
  // so the bound holds, but "enum-resolved from the registry" is no longer the
  // reason it does. A new post-paid arm with constant labels adds one pair;
  // flipping `postPaidSettle` on a REGISTRY step entry instead adds one pair per
  // (step id × variant), because that persist site passes the resolved variant
  // and the step id rather than constants.
  const customComfyActualBuzz = getOrCreateHistogram(
    reg,
    'civitai_app_block_customcomfy_actual_buzz',
    // GPU-RUNTIME / billed Buzz (≈1 Buzz/GPU-second) — the settled `actual` cost, NOT
    // wall-clock. Answers "how close to the per-engine ceiling is real spend".
    'App Block customComfy settled GPU-runtime cost in billed Buzz (≈1 Buzz/GPU-second — NOT wall-clock) by engine and recipe',
    ['engine', 'recipe'],
    CUSTOMCOMFY_BUZZ_BUCKETS
  );

  const customComfyWallclockSeconds = getOrCreateHistogram(
    reg,
    'civitai_app_block_customcomfy_wallclock_seconds',
    // WALL-CLOCK incl. GPU queue-wait: submit→terminal-observation seconds. The truer
    // signal for the step-timeout clip risk (a fast gen hard-killed at the 150s
    // wall-clock ceiling while its GPU runtime is well under). Bounded by the ~2s
    // terminal-poll cadence + excludes the submit round-trip (see settle service).
    'App Block customComfy wall-clock seconds from submit to terminal observation (incl. GPU queue-wait) by engine and recipe',
    ['engine', 'recipe'],
    CUSTOMCOMFY_WALLCLOCK_BUCKETS
  );

  // ── per-app cap-limit DEGRADE ────────────────────────────────────────────────
  // 🔴 NO `app_block_id` LABEL, deliberately. `missing_row` fires precisely for
  // ids that are NOT in the app catalog, so the label set would be seeded from
  // exactly the unbounded population `known-app-blocks.service.ts` exists to
  // clamp — and prom-client retains every distinct label set in the Node heap
  // forever (the --max-old-space-size exit-139 OOM class). The usual clamp
  // (`boundAppBlockIdLabel`) is unusable here twice over: it needs a DB read,
  // which is the very thing that is broken on the `db_error` path, and a
  // `missing_row` id can never be in the approved set, so it would collapse to
  // 'other' in the one case an operator most wants attributed.
  //
  // So the split is: this counter is the ALERTABLE aggregate (2 series total),
  // and the paired `console.warn` in app-cap-limits.service carries the specific
  // `appBlockId` for the operator who is already looking. Alert on the metric,
  // attribute from the log.
  const capLimitsDegradedTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_cap_limits_degraded_total',
    'App Block per-app spend/velocity cap-limit resolutions that DEGRADED to the strictest tier, by reason (db_error = the app_blocks read threw, i.e. infra; missing_row = the read succeeded but there is no such app)',
    ['reason']
  );

  // ── per-app spend-cap REJECTIONS ─────────────────────────────────────────────
  // The signal that can size USER IMPACT. `capLimitsDegradedTotal` above counts
  // cap-limit RESOLUTIONS that fell back — and it is rate-capped by the 5s
  // fallback cache + single-flight, so a degrade affecting 10 submits and one
  // affecting 10,000 produce the SAME counter value. It structurally cannot
  // answer "how many generations were turned away", which is the question the
  // whole cap-observability arc exists for ("users hitting abuse rejections they
  // did not earn"). This counter answers it: one increment per DENIED submit, no
  // cache in front of it.
  //
  // 🔴 EXACTLY ONE LABEL, `reason`, over a 3-value code-owned union → 3 series,
  // TOTAL, forever. Deliberately NO `app_block_id` / `user_id` / block id: this
  // fires once per denied submit (unlike the degrade counter, nothing caches or
  // rate-limits it), so a per-app label would multiply an unbounded-ish
  // population by a per-request emit rate, and prom-client retains every distinct
  // label set in the Node heap forever (the --max-old-space-size exit-139 OOM
  // class) across ~130 scraped pods. Attribution belongs in the caller's log line
  // / trace, which already carries appBlockId, userId, and the resolved ceilings
  // (`ReserveAppSpendResult.limits`). Alert on the metric, attribute from the log
  // — the same split as the degrade counter above.
  const spendCapRejectionsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_spend_cap_rejections_total',
    'App Block generation submits DENIED by the per-app aggregate spend/velocity cap, by reason (daily = the per-app daily Buzz ceiling would be exceeded; velocity = the per-app short-window gen ceiling was exceeded; unavailable = a Redis/limit-resolution error, fail-closed deny)',
    ['reason']
  );

  // ── Viewer-confirmed quote OVERCHARGES ───────────────────────────────────────
  // One increment per DEFINITE submit of a viewer-confirmed quote (a training run or a
  // confirmed pass-through step) that the orchestrator billed ABOVE the price the
  // viewer confirmed. The re-quote and the real submit are separate orchestrator
  // calls, so this cannot be prevented at submit — the charge has already happened —
  // and the post-paid settle refund clamps at 0, so no cap counter shows it either.
  // This series and the `block-confirmed-quote-overcharge` log line (which carries
  // the app, step type, workflow and both amounts) are the only places it is visible.
  //
  // Expected to be ZERO. Any non-zero value means a viewer was charged more than they
  // agreed to. Alert on the VALUE (e.g. `max_over_time(...[24h]) > 0`), not on
  // `increase()`/`rate()`: the labelled child is created lazily at its first
  // increment, so the series is born at 1 and a single event shows no 0->1 delta.
  //
  // 🔴 `kind` IS THE ONLY LABEL. The pass-through `$type` is caller-supplied (an open
  // set by construction on that arm), and app/user ids would grow with traffic; all of
  // those ride the log line instead. Two series, total, forever.
  const confirmedQuoteOverchargeTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_confirmed_quote_overcharge_total',
    'App Block submits of a viewer-CONFIRMED quote (kind=training: a training run; kind=step: a confirmed pass-through step) that the orchestrator billed ABOVE the price the viewer confirmed in host chrome. Expected zero; any increase is a viewer charged more than they agreed to. Detected after the charge (cannot be prevented at submit). Details (app, step type, workflow, both amounts) are on the block-confirmed-quote-overcharge log line.',
    ['kind']
  );

  const confirmedStepSubmitTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_confirmed_step_submit_total',
    'Confirmed pass-through step submits that reached the orchestrator, per app (app_block_id, `dev` for dev tokens) and by how the viewer consented: consent=click (the per-job confirm) or consent=standing (their per-app opt-in, within their daily limit).',
    ['app_block_id', 'consent']
  );

  // ── SUCCEEDED generations that DELIVERED NOTHING ─────────────────────────────
  // One increment per App Blocks workflow whose terminal poll first observed
  // `succeeded` while at least one bridge-submitted MEDIA step succeeded with no
  // media of its own (`classifySucceededWithoutMedia`), whatever its sibling
  // steps delivered. The viewer paid for media the app never got — the #8132
  // shape (a `comfy` step's blobs read off the wrong key).
  //
  // ONCE PER WORKFLOW, not per poll: the poll runs its terminal branch on EVERY
  // poll after completion, so it increments only when the transition-only
  // `updateBlockWorkflowStatus` reported the row actually changed (1). A workflow
  // with no `block_workflows` row (dev tokens, a lost submit write) is never
  // counted; neither is one whose row some other writer already moved to
  // `succeeded` first, nor one never polled to terminal through `pollWorkflow`
  // (the tab closed, or the app reconciles through `queryAppWorkflows` /
  // `useAppWorkflows`, which never write the row) — so this is a LOWER bound.
  //
  // 🔴 ALERT ON reason="absent", NOT ON THE TOTAL. `absent` = the location the
  // step's own extractor reads held no blobs at all: the #8132 defect shape, a
  // bridge bug. `unavailable` = blobs were there but every one was pending,
  // withheld or blocked by the orchestrator: the viewer still saw nothing, but it
  // is not a bridge bug and will not be zero. Like the overcharge counter, the
  // labelled child is born at its first increment, so alert on the value or an
  // increase over a long window, not on a short `rate()`.
  //
  // 🔴 BOTH LABELS ARE BOUNDED: `step_type` is a native or registered
  // orchestrator `$type` (code-owned), `passthrough` for any app-chosen
  // pass-through `$type`, or `mixed`; `reason` is the closed pair above. No
  // app/user/workflow id.
  const succeededWithoutMediaTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_succeeded_without_media_total',
    'App Blocks workflows that SUCCEEDED (and so were charged) with at least one bridge-submitted MEDIA step that succeeded but produced no media of its own, whatever its sibling steps delivered (text from a text step does not cancel it). Media steps: native image/video $types, registered steps whose moderation posture produces media, and pass-through steps that returned nothing at all. Text-posture, training, suppressOutput and non-bridge steps are never media steps, so a text-only workflow is never counted. ALERT ON reason="absent": the location the step\'s extractor reads held no blobs at all (the #8132 defect shape, a bridge bug). reason="unavailable": blobs were there but all pending, withheld or blocked by the orchestrator (not a bridge bug; expected non-zero). With several empty steps, absent wins. step_type = the empty media step\'s orchestrator $type when native or registered, `passthrough` for a pass-through $type, `mixed` when several. Counted once per workflow, when the terminal poll first records `succeeded` in block_workflows. A LOWER bound: not counted when the workflow has no block_workflows row, when another writer recorded `succeeded` first, or when it was never polled to terminal through pollWorkflow (tab closed, or the app reconciles through queryAppWorkflows/useAppWorkflows).',
    ['step_type', 'reason']
  );

  const mediaVerdictTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_media_verdict_total',
    'App Block workflow media decisions, one per item judged for a viewer: at the media route (each fetch) and in GET_WORKFLOW_MEDIA (each ref). verdict = served | pending | hidden. reason = the hidden reason (blocked, above_level, unknown_rating, unrated, owner_only, private, paused, unrecognised_url, invalid), or none. Its own denominator: the share hidden is hidden / sum over verdicts.',
    ['surface', 'verdict', 'reason']
  );

  // Expected flat zero for eval_failed: a nonzero rate is a pod restricting every App Block media
  // output because it has no flag answer (an evaluation error, or no Flipt client). Closed labels,
  // published at 0 by seedAppBlockMediaMetrics.
  const mediaServingDegradedTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_media_serving_degraded_total',
    'App Block host media serve decisions made without a full answer, one per decision. reason = eval_failed (no flag evaluation: an error, or a Flipt client that never started; every media output is restricted and unlocks are refused) | no_session (the viewer session did not resolve; judged as signed out). eval_failed is expected to be zero. Every reason is published at 0 on each scrape, so a missing series means the code is not deployed. A count recorded before the first scrape of its pod is still born above 0, so read the birth-aware window clamp_min((m - m offset W) or m, 0), summed across pods',
    ['reason']
  );

  // The workflow-input guard's refusals (block-media-input-guard.ts), beside its log line.
  const mediaInputRefusedTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_media_input_refused_total',
    'App Blocks workflow bodies refused because they carried a host media url or ref as an input, by phase (estimate | submit). One per refused body. Every phase is published at 0 on each scrape, so a missing series means the code is not deployed. A count recorded before the first scrape of its pod is still born above 0, so read the birth-aware window clamp_min((m - m offset W) or m, 0), summed across pods',
    ['phase']
  );

  // Beside the `app-block-unlock-charged-not-released` WARN: an unlock that charged and did not
  // release the output. Expected flat zero; published at 0 by seedAppBlockMediaMetrics.
  const unlockChargedNotReleasedTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_unlock_charged_not_released_total',
    'App Block output unlocks that charged and did not release the output, one per unlock, by read_back (ok = the read-back after the lift succeeded and the output was not released | failed = the read-back itself failed, so release is unknown). Expected to be zero. Every label is published at 0 on each scrape, so a missing series means the code is not deployed. A count recorded before the first scrape of its pod is still born above 0, so read the birth-aware window clamp_min((m - m offset W) or m, 0), summed across pods',
    ['read_back']
  );

  // Beside the `app-block-unlock-outcome-unknown` WARN: an unlock whose orchestrator write got no
  // answer or a 5xx, so whether it charged is unknown. Unlabeled, so it is exported at 0 once registered.
  const unlockOutcomeUnknownTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_unlock_outcome_unknown_total',
    'App Block output unlocks whose orchestrator write got no response or a 5xx, so whether the viewer was charged is unknown; one per unlock. Each has an app-block-unlock-outcome-unknown WARN naming the user, workflow and price. Exported at 0 from registration, so a missing series means the code is not deployed.',
    []
  );

  const outputTruncatedTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_output_truncated_total',
    'Pass-through step output subtrees nested past the output walk cap, dropped (nulled) instead of forwarded to the block. Counted per subtree in a step output that reaches the block; a suppressOutput step, read only for its training epochs, is not counted. step_type = `passthrough` (the $type is app-supplied, an open set). Non-zero means a block received a step output with a part removed.',
    ['step_type']
  );

  // ── REST approved-status GATE verdicts ───────────────────────────────────────
  // Emitted by `withBlockScope`'s approved-status gate — one increment per REST
  // request whose verdict was NOT `ok`, by reason. `ok` and `dev_exempt` are not
  // counted: they are the steady state and would swamp the series.
  //
  // 🔴 READ THE `refused?` COLUMN BEFORE ALERTING ON THIS. Three of the four reasons
  // refuse and one deliberately does not, so `sum(rate(...))` across the label is a
  // number with no meaning — it adds requests that were turned away to requests that
  // were served. Always split by `reason`.
  //
  //   not_approved  — REFUSED, 403. The gate WORKING, and the ONLY branch that
  //                   carries the gate's value: every moderator takedown leaves a
  //                   row whose status is not `approved`. Expected to be zero most
  //                   days and to spike for exactly one token lifetime after a
  //                   takedown.
  //   not_found     — 🔴 SERVED, NOT REFUSED. A signature-valid token whose
  //                   (appId, blockId) resolves to no row is a HEALTHY app — a row
  //                   deleted or re-keyed mid-session, blockId drift, an id-minting
  //                   bug — so this branch carried all of the false-positive risk
  //                   and none of the value, and refusing on it would 404 a live
  //                   public endpoint with no toggle to pull. It is OBSERVED
  //                   instead: a non-zero rate here is the signal that the
  //                   id-resolution assumption is wrong and something upstream
  //                   needs fixing, NOT an authorization event and NOT an outage.
  //                   It is a separate series precisely so that it never has to be
  //                   inferred out of a combined "the gate refused something" number.
  //   lookup_failed — REFUSED, 503 — on the routes that fail closed; the five
  //                   declaring `onApprovalLookupFailure: 'serve'` are SERVED, so the
  //                   outcome is ROUTE-DEPENDENT and this row cannot be read flat. The
  //                   replica read threw. Infra, not policy; fail-closed by default,
  //                   because a read we cannot complete leaves us unable to establish
  //                   that the app is allowed to run at all.
  //   tunnel_lookup_failed
  //                 — REFUSED, 403, on every route. The dev-tunnel re-check could not
  //                   be completed (clawgate #571). Infra, not policy, like
  //                   `lookup_failed` — but a CACHE fault rather than a replica one, and
  //                   NOT route-tolerable: `onApprovalLookupFailure` is deliberately
  //                   scoped to `lookup_failed` alone, because a non-approved app must
  //                   not be served anywhere on the strength of a cache read failing.
  //                   It exists as its own reason so a sysRedis incident is not
  //                   indistinguishable from `not_approved`, which is the series the
  //                   dev-token narrowing is watched on — folded in, an incident reads
  //                   as that change working.
  //                   ⚠️ REST-ONLY, like this whole counter. The tRPC bridge resolves
  //                   the same verdict and records NOTHING, so a tunnel failure reached
  //                   through the bridge does not appear here at all. That gap is
  //                   pre-existing and equally true of `not_approved`; it is called out
  //                   because the bridge is the higher-rate surface (`pollWorkflow` is
  //                   timer-driven), so a zero here does not mean the leg is healthy.
  //
  // 🔴 ONE LABEL, `reason`, over a 4-value code-owned union → 4 series, TOTAL.
  // No `app_block_id`: this fires once per non-ok request with nothing caching or
  // rate-limiting it, and prom-client retains every distinct label set in the Node
  // heap forever across ~130 scraped pods. Attribution belongs in the caller's log
  // line — the same alert-on-the-metric / attribute-from-the-log split the two
  // counters above use, and it is why the `not_found` branch logs appId/blockId.
  const restApprovalVerdictsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_rest_approval_verdicts_total',
    'Non-ok verdicts of the withBlockScope approved-status gate on App Block REST requests, by reason. NOT all refusals — split by reason before alerting: not_approved = the backing app_blocks row is not approved, REFUSED 403 (the gate enforcing a takedown); not_found = a signature-valid token resolved to no app_blocks row, SERVED (observe-only: a healthy app, counted so the false-positive rate is visible); lookup_failed = the replica read threw, and the outcome is ROUTE-DEPENDENT — 503 on the routes that fail closed, SERVED on the five that declare onApprovalLookupFailure; tunnel_lookup_failed = the dev-tunnel re-check could not be completed (a cache fault, not a replica one), REFUSED 403 on EVERY route because onApprovalLookupFailure does not cover it, kept separate from not_approved so a sysRedis incident is not counted as the dev-token narrowing working. This counter carries ONLY `reason`, so it cannot itself tell refused from served on lookup_failed; which routes serve is the ledger LOOKUP_FAILURE_SERVE_RATIONALE in no-unguarded-block-rest-token.test.ts, and civitai_app_block_requests_total{endpoint,result} is the sibling series that carries endpoint',
    ['reason']
  );

  // ── REVOCATION REFUSALS ──────────────────────────────────────────────────────
  // 🔴 THIS MECHANISM WAS ENTIRELY UNOBSERVABLE UNTIL NOW, AND NOT BY DESIGN. The REST
  // revocation branch 403s and RETURNS before `recordScopeInvocation` registers its
  // `res.on('finish')` handler, so a revocation refusal could never write a
  // `block_scope_invocations` row — the audit surface everyone assumed covered it. The
  // result: no signal anywhere distinguished "revocation has never fired" from
  // "revocation is broken and silently serving", while three separate writers were added
  // to it across clawgate #618. A control nobody can tell has ever fired is a control
  // nobody can defend.
  const revocationRefusalsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_revocation_refusals_total',
    'Block-token requests refused because BlockRevocation.isRevoked returned true, by guard surface and blockInstanceId namespace. surface: rest = withBlockScope (403), bridge = authorizeBlockBridgeToken (tRPC FORBIDDEN). namespace buckets the instance id (bki/mbi/bus_pub/bus_view/pdb/page/page_pubreq/page_local/other) — the id itself is unbounded and is deliberately NOT a label; attribute individual refusals from the logs. A flat zero on a namespace means either nothing has been revoked there or that namespace is not reached by any revocation writer, and those are different bugs — read it against the writer in blocks/publisher-ban-revocation.service.ts. isRevoked FAILS OPEN on a Redis error, so this counter cannot see a refusal that a Redis incident suppressed',
    ['surface', 'namespace']
  );

  // ── PER-SCOPE CONSENT-REVOCATION REFUSALS ────────────────────────────────────
  // 🔴 A SEPARATE SERIES FROM THE ONE ABOVE, BECAUSE IT FAILS IN THE OPPOSITE DIRECTION
  // AND THAT CHANGES WHAT A NUMBER MEANS. `BlockRevocation.isRevoked` fails OPEN, so its
  // counter can never see a refusal a Redis incident suppressed; `ConsentRevocation`
  // (`blocks/consent-revocation.service.ts`) fails CLOSED, so THIS counter spikes during
  // a Redis incident with refusals that are infra rather than consent. Folding them onto
  // one series would make both readings ambiguous.
  //
  // 🔴 NO `app_block_id` AND NO `user_id`, for the standard reason on this file: the
  // marker is keyed on exactly that pair, so either label would be an unbounded vector
  // retained in the Node heap forever across ~130 pods. `scope` IS a label — it is a
  // member of the code-owned block-scope vocabulary (~20 strings, and only the
  // consent-GATED subset can ever appear here), server-chosen from `opts.requiredScope`
  // rather than from request input, so a hostile block cannot inflate it. It is the label
  // worth having: "which permission are people actually withdrawing" is the product
  // question this whole feature exists to answer.
  const consentRevocationRefusalsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_consent_revocation_refusals_total',
    'Block-token scopes withdrawn from an in-flight token because the viewer REVOKED them for that app (per-(user, app) Redis marker, blocks/consent-revocation.service.ts). ONE increment per scope removed from THAT request\'s token, on either surface — NOT one per refusal: on rest a request whose own requiredScope was revoked is refused 403 with body code "consent_revoked" AND may contribute further increments for other revoked scopes it carried, and a request that is SERVED still increments for every scope stripped from it (that is the collections:read:private case the strip exists for). bridge = authorizeBlockBridgeToken stripped them from the claims it returned, so the proc refuses with its own "block lacks <scope> scope". `scope` comes from the token\'s own mint-signed claims and is clamped to the known vocabulary (unknown -> "other"). 🔴 READ THIS AGAINST REDIS HEALTH BEFORE TREATING IT AS PRODUCT SIGNAL, AND NOTE THE TWO SURFACES BEHAVE OPPOSITELY DURING A CACHE INCIDENT: rest SPLITS — a route whose own requiredScope is revokable is refused 503 with nothing attributed, while a route whose requiredScope is consent-EXEMPT is SERVED with every revokable scope in the token treated as revoked and therefore stripped, so rest both spikes AND loses refusals at once; bridge refuses the whole request with a retryable 503 before any scope is attributed, so it goes FLAT while every bridge call fails — see civitai_app_block_consent_marker_unavailable_total for that half. Sibling: civitai_app_block_revocation_refusals_total fails OPEN and therefore undercounts during the same incident. A flat zero on rest means no viewer has revoked a scope an in-flight token still carried, which on a pre-GA moderator-gated feature is the expected steady state',
    ['surface', 'scope']
  );

  // ── CONSENT-MARKER UNAVAILABILITY ────────────────────────────────────────────
  // 🔴 THE FAIL-CLOSED ARM NEEDS ITS OWN SERIES, BECAUSE THE TWO SEAMS MAKE IT INVISIBLE IN
  // OPPOSITE WAYS. On rest an unreadable marker 503s before any scope is attributed — but ONLY
  // on a route whose own `requiredScope` is revokable; an exempt-scope route is served with the
  // gated scopes stripped, so it increments the per-scope counter and never reaches this one.
  // On the bridge it 503s at the seam before `recordConsentStrip` runs. So during a cache incident the
  // per-scope counter goes FLAT on bridge and loses the rest refusals too — while that counter's
  // help text tells the operator to expect a spike. Without this series, "the marker is
  // unreadable and every gated request is being refused" and "nothing is happening" are the same
  // observation, which is the exact failure the revocation counters were added to end.
  //
  // ONE label, `surface`, over a 2-value code-owned union. No app/user/scope: this fires per
  // REQUEST during an incident, at full rate, and an unbounded label retained in the Node heap
  // across ~130 pods is the cost this file refuses everywhere else.
  const consentMarkerUnavailableTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_consent_marker_unavailable_total',
    'Block-token requests REFUSED because the per-scope consent marker could not be read (Redis error, or a marker whose value did not parse) — the FAIL-CLOSED arm of blocks/consent-revocation.service.ts. Both surfaces answer 503 with a retryable message rather than a consent-shaped 403, so this is infra, never product signal: a non-zero value means the cache is unhealthy and gated App Blocks traffic is being refused, NOT that viewers are withdrawing permissions. Read it as the denominator that explains a FLAT civitai_app_block_consent_revocation_refusals_total during an incident — on bridge the refusal happens at the seam before any scope is attributed, so that counter cannot see it at all. A flat zero here is the expected steady state',
    ['surface']
  );

  // The document store could not parse an APPROVED (or pending, for a review token) manifest's
  // `storage` declaration even with every phased feature switched on, so it answered 503 rather
  // than declaring nothing. No label: the app is in the log line (written once per app per
  // process), and a flat zero is the steady state.
  const storageManifestUnparseableTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_storage_manifest_unparseable_total',
    'Document-store requests answered 503 service_unavailable because the app manifest storage declaration did not parse (apps/doc-store-access.ts). Non-zero means a reviewed manifest no longer matches the parser; the app id is in the log. A flat zero is the expected steady state',
    []
  );

  // One increment per inline review-storage teardown (publish-request.service.ts
  // `teardownReviewStorageForRequest`, on approve/reject/withdraw), by outcome. A `failed` one is
  // finished by the sweep, counted below.
  const reviewStorageCleanupTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_review_storage_cleanup_total',
    'Inline deletions of a decided publish request review namespaces, by outcome: purged (data deleted), nothing (no review data), disabled (no usable store connection), failed (left to the sweep; logged)',
    ['outcome']
  );

  // One increment per request the review-storage sweep (jobs/sweep-review-storage.ts) tried to
  // purge. A steady `failed` means review data is outliving its request.
  const reviewStorageSweepTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_review_storage_sweep_total',
    'Publish requests whose leftover review namespaces the sweep purged, by outcome: purged, failed (retried next run)',
    ['outcome']
  );

  // One increment per error envelope the document-store route sends (apps/doc-store-api.ts),
  // whichever layer refused: the route itself, the store, or the token middleware's refusal
  // written in the storage envelope. `code` is the envelope's code, from the closed
  // `StorageApiCode` set, and `endpoint` is one of the storage labels. No app label: the
  // per-app split is `civitai_app_block_requests_total`, and this one multiplies by ~25 codes.
  const docStoreErrorsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_doc_store_errors_total',
    'Document-store error responses by logical endpoint (storage_info|storage_read|storage_write|storage_report) and the envelope code (the StorageApiCode set in apps/doc-store-api.ts). The server-fault (5xx) codes are published at 0 from the first scrape; a 4xx code appears at its first occurrence, so read those with max_over_time or a > 0 test rather than increase()',
    ['endpoint', 'code']
  );

  // 1 once this process has confirmed the store's connection is usable (configured, and its role
  // is bound by row-level security); 0 otherwise. Labelless, so it reads 0 from the moment the
  // registry is built, and /api/metrics evaluates it on every scrape (apps/doc-store.instance.ts
  // `refreshDocStoreEnabled`), so it has a value with no storage traffic at all.
  const docStoreEnabled = getOrCreateGauge(
    reg,
    'civitai_app_block_doc_store_enabled',
    'Whether this process can serve the App Blocks document store: 1 = its connection is configured and the role check passed; 0 = no connection configured, the role bypasses row-level security (every call answers storage_disabled), or the role has not yet been read successfully. Evaluated on every scrape',
    []
  );

  // One increment per permission-hook decision the document-store write path asked for
  // (apps/doc-store-hook.ts), by outcome. No app label on this side: the runner's own
  // `storage_hook_runner_calls_total` carries the app. `unavailable` and `offline` are the
  // fail-closed outcomes (the write was refused 503); everything else is the hook's own answer.
  const storageHookCallsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_storage_hook_calls_total',
    'App Storage permission-hook decisions on the write path, by outcome: allow, denied (the hook refused), error|timeout|oom|stack_overflow|invalid_result (the hook failed; the write is refused), unavailable (the runner could not be reached or answered unverifiably; refused, retryable), offline (the per-app runner-offline flag is on; refused without a call)',
    ['outcome']
  );
  // Wall time of one runner round trip, as the write path saw it, by the same outcome (no
  // observation for `offline`, which makes no call).
  const storageHookCallDurationSeconds = getOrCreateHistogram(
    reg,
    'civitai_app_block_storage_hook_call_duration_seconds',
    'Wall time of one permission-hook runner call from the document-store write path, by outcome',
    ['outcome'],
    [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2]
  );

  // One increment per READ-hook page the document-store read path asked for
  // (services/apps/doc-store-read-hook.ts), by outcome. A get is a page of one document, a list or batch get
  // one page. `ok` is a page the hook answered document by document; `timeout`, `oom`,
  // `stack_overflow` and `load` (the module did not load) are page faults, the whole page hidden;
  // `unavailable` and `offline` are the fail-closed outcomes (the read was refused 503).
  const storageReadHookCallsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_storage_read_hook_calls_total',
    'App Storage read-hook pages on the read path, by outcome: ok (the hook answered per document), timeout|oom|stack_overflow|load (a page fault; every document of the page hidden), unavailable (the runner could not be reached, is not configured, or answered unverifiably; refused 503, retryable), offline (the per-app runner-offline flag is on; refused 503 without a call)',
    ['outcome']
  );
  // The documents of those pages, by what the viewer got: served (as stored or transformed),
  // hidden_by_hook (the hook returned hide), hidden_fault (a per-document throw or invalid result,
  // or a page fault), hidden_invalid_output (the site refused the output: over the document size
  // cap or not matching the collection's schema).
  const storageReadHookDocsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_storage_read_hook_docs_total',
    'Documents of App Storage read-hook pages, by outcome: served, hidden_by_hook, hidden_fault (the hook threw or answered invalidly on it, or the page faulted), hidden_invalid_output (the output was over the document size cap or did not match the collection schema)',
    ['outcome']
  );
  // Wall time of one read-runner round trip, by the call outcome (no observation for `offline`, or
  // for an `unavailable` decided before any call).
  const storageReadHookCallDurationSeconds = getOrCreateHistogram(
    reg,
    'civitai_app_block_storage_read_hook_call_duration_seconds',
    'Wall time of one read-hook runner call from the document-store read path, by outcome',
    ['outcome'],
    [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5]
  );
  // 1 when this process has a read runner configured (`STORAGE_HOOK_READ_RUNNER_URL` and a
  // `STORAGE_HOOK_READ_RUNNER_SECRET` of at least 32 characters), 0 otherwise. Labelless, evaluated
  // on every scrape by /api/metrics (services/apps/doc-store-read-hook.ts `refreshReadHookRunnerConfigured`).
  // The precondition for switching `readHooks` on: while it reads 0, every read of a read-hooked
  // collection answers 503 (fail closed), so that switch must wait for 1 on every site pod.
  const storageReadHookRunnerConfigured = getOrCreateGauge(
    reg,
    'civitai_app_block_storage_read_hook_runner_configured',
    'Whether this process has an App Storage read-hook runner configured: 1 = URL and secret set; 0 = not configured (every read of a collection with a readHook is refused 503 hook_unavailable). Evaluated on every scrape',
    []
  );

  // ── PER-APP RATE-LIMIT REFUSALS, EVERY APP BLOCKS LIMITER ────────────────────
  // The one series that answers "which limit is THIS app hitting" without its author telling us.
  //
  // 🔴 ONE BUCKET IS NOT A RATE LIMIT: `{surface="doc_store", bucket="version_conflict"}` is the
  // store's 409 (a write whose `ifVersion` no longer matched). It is here so one query answers
  // "what is this app being refused, and is it looping", which is the question both serve. The
  // name is kept rather than widened: every other bucket IS a limiter, a broader name
  // (`…_refusals_total`) would collide in meaning with the revocation/consent refusal counters
  // above, and the bucket value names itself. Exclude it from anything that means "throttled".
  //
  // ONE recorder writes it (`recordAppBlockRateLimitRefusal` in
  // `services/blocks/rate-limit-refusal.service.ts`), called from the refusal branch of every
  // limiter; the set of call sites is pinned by `no-unrecorded-block-rate-limit-refusal.test.ts`.
  //
  // Cardinality: app (approved apps + 'dev') × a closed set of server-chosen (surface, bucket)
  // pairs; anything else is clamped to 'other', and nothing comes from request input. No user label:
  // the viewer is in the log line the same recorder writes.
  const rateLimitRefusalsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_rate_limit_refusals_total',
    "App Blocks server-side rate-limit refusals, by app, surface (rest = a block REST route's own limiter; doc_store = the document store /api/v1/blocks/storage; bridge = a blocks.* bridge procedure, reached over the postMessage bridge or its REST twin; sub_listings = App Store store items) and bucket (the limiter that refused, from a closed set; on doc_store it is the details.bucket the app receives in its 429 body, plus contention for the store's own lock-timeout 429). ALSO counts one non-rate-limit refusal: surface=doc_store bucket=version_conflict is the store's 409 (a write whose ifVersion no longer matched), expected in small numbers from optimistic writers; exclude it when you mean throttling. One increment per refused request. bridge poll/cancel refusals are answered 200 with a throttled snapshot, not 429, and are counted here too. app_block_id=\"dev\" is every dev token. Each child is born at 1 on its pod's first refusal, so increase()/rate() miss it: read the birth-aware window clamp_min((m - m offset W) or m, 0), summed across pods",
    ['app_block_id', 'surface', 'bucket']
  );

  // ── DOC STORE: UNCHANGED SHARED WRITES ──────────────────────────────────────
  // One increment per shared PUT answered for free because it would change no stored row
  // (`putIfUnchanged`, behind `app-blocks-storage-unchanged-writes-free`): no shared-write token,
  // no moderation scan. Read it against the shared writes that did land to see what the flag saves.
  // ONE recorder (`recordDocStoreUnchangedWrite`), called from the route's free path only.
  // Cardinality: app (approved apps + 'dev' via `blockClaimsAppLabel`, 'other' without claims); no
  // other label, nothing from request input.
  const docStoreUnchangedWritesTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_doc_store_unchanged_writes_total',
    'App Blocks document-store shared PUTs answered without writing because they would change no stored row (same content hash and index rows as the caller\'s own stored document), by app. Each spent no shared-write budget token and ran no moderation scan. Only while app-blocks-storage-unchanged-writes-free is on for the app. app_block_id="dev" is every dev token. Each child is born at 1 on its pod\'s first free write, so increase()/rate() miss it: read the birth-aware window clamp_min((m - m offset W) or m, 0), summed across pods',
    ['app_block_id']
  );

  // ── APP STORAGE: REQUESTS BY PATH (direct | service) ────────────────────────
  // The cut-over measure of apps/app-data-go/WRITES-DESIGN.md: one increment per document-store
  // request whose caller's access resolved, on the public route (`via="direct"`) and on the
  // signed internal route app-data-go forwards to (`via="service"`), for every op. The name is
  // the design's own (its closing query reads it), so it carries no `civitai_` prefix.
  // ONE recorder (`recordAppStorageRequest`), called from the storage handler only. Whenever one
  // `via` is counted, the other `via` of the same (app, op, viewer, token_kind) is created at 0,
  // so a path that goes quiet reads 0, not absent, from the first request on the other one.
  // Cardinality: app (approved apps + 'dev' via `blockClaimsAppLabel`) × the closed op, via,
  // viewer and token_kind sets; nothing from request input.
  const appStorageRequestsTotal = getOrCreateCounter(
    reg,
    'app_storage_requests_total',
    'App Blocks document-store requests whose caller access resolved, by app, op (the storage route op: info|list|get|getMany|create|put|delete|getMine|putMine|deleteMine, and reportMark|unreportMark for the report mark alias; report on the report API), via (direct = the public /api/v1/blocks/storage route; service = the signed internal route app-data-go forwards to), viewer (signed_in|signed_out) and token_kind (app|hub|dev|review). Counting one via creates the other via of the same series at 0. app="dev" is every dev token',
    ['app', 'op', 'via', 'viewer', 'token_kind']
  );

  // ── POST-FROM-APP: UNREADABLE SUBJECT ────────────────────────────────────────
  // 🔴 THIS BRANCH WAS PREVIOUSLY INDISTINGUISHABLE FROM A FLAG DENIAL, AND THAT IS
  // THE DEFECT THIS COUNTER EXISTS TO MAKE READABLE. `authorizeBlockPostRequest`
  // used to pass an unhydratable subject on to the post-creation flag as
  // `{ user: undefined }` — the no-entity arm — and a segment-scoped rollout
  // answers `false` to a no-entity eval, so the viewer was told "posting from apps
  // is not enabled" whenever their session could not be read. Two different facts,
  // one message; only one of them is about permission.
  //
  // 🔴 ONE LABEL, `surface`, over a 2-value code-owned union → 2 series, TOTAL. No
  // `app_block_id` and no user id: this fires once per refused post/preview attempt
  // with nothing caching it, and prom-client retains every distinct label set in
  // the Node heap for the process lifetime across every scraped pod. Same
  // alert-on-the-metric / attribute-from-the-log split as the two counters above: read
  // this series as a RATE signal only and do not expect to identify WHICH viewer was
  // refused from it.
  //
  // 🔴 WHAT A ZERO DOES AND DOES NOT MEAN. Zero is the healthy steady state — a
  // subject that hydrates never reaches the emitter — so "nothing has gone wrong"
  // and "the emitter is inert" are the same observation on this series alone. That
  // is why the registration itself is pinned by a real-registry scrape in
  // `app-block-post-subject-refusals.metrics.test.ts` rather than left to the
  // caller-level test.
  const postSubjectRefusalsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_post_subject_refusals_total',
    "Post-from-app requests refused because the token subject did not hydrate to a SessionUser, by surface. surface: create = blocks.createPostFromApp, preview = blocks.previewPostFromApp. This is NOT a flag denial and must never be read as one — a flag denial does not increment this series at all, and the two refusals carry different messages on purpose. A non-zero rate means viewers who may well be entitled to post were turned away by an identity read that failed, so alert on the RATE, not on a single event. Carries no app or user label (cardinality), so it attributes a MECHANISM and never a viewer. Zero is also the healthy steady state, so a flat zero cannot by itself distinguish 'nothing failed' from 'the emitter is inert' — the registration is pinned by a real-registry test instead",
    ['surface']
  );

  // ── `kind: 'step'` prepaidFixed PRICE CHECK ──────────────────────────────────
  // 🔴 Instruments whether the registry's DECLARED price still matches what the
  // orchestrator actually bills for a `prepaidFixed` step type. A declared price
  // that drifts below the real one leaves every cap counter short.
  //
  // 🔴 WHY THIS FIRES ON EVERY SUBMIT, NOT ONLY ON A DIVERGENCE. A
  // divergence-only counter cannot distinguish "the price is right" from "the
  // detector never ran" — both read as a flat zero forever, and the second is
  // the state where the mitigation is inert. That is not a hypothetical: the
  // detector reads `snapshot.cost?.total`, which `snapshotFromWorkflow` OMITS
  // when the orchestrator returns no numeric cost, and the step submit passes no
  // `wait`, so the response returns as soon as the job queues. (Measured
  // 2026-08-02 against the live orchestrator: a queued `convertImage` submit —
  // HTTP 202, status `processing` — DOES carry `cost.total`, so the precondition
  // holds today. It was unverified before, and it is not guaranteed for a future
  // step type.)
  //
  // 🔴 `over` USED TO MEAN "billed above the RESERVATION", AND ITS DESCRIPTION
  // SAID "the declared price is wrong". Those are different claims, and the gap
  // between them made this counter blind to exactly what it advertised.
  // `reserveBuzz` is `max(declaredBuzz, quotedBuzz)` — it has already absorbed
  // the orchestrator's live quote — so a step declared at 1 and quoted+billed at
  // 4 computed `4 - 4 = 0` and was recorded `exact`. Measured on the live
  // platform: two consecutive real `chat-completion` sends, declared 1, billed
  // 4, `exact` both times.
  //
  // The two questions are now separate values rather than one conflated one:
  //
  //   exact         — billed ≤ the declared price AND ≤ the reservation. Healthy,
  //                   and PROOF the detector is live.
  //   over          — billed above the DECLARED price, but within the
  //                   reservation, because the submit's own `whatif` quote had
  //                   already raised the reserve. Costs no money and loosens no
  //                   cap: the registry's asserted price is simply not the real
  //                   one.
  //   over_reserved — billed above the RESERVATION. This is the expensive one:
  //                   all three cap counters were short by the difference until
  //                   the correction ran, so the per-app abuse ceiling was that
  //                   much looser. Rare by construction, because the reserve is
  //                   quote-backed.
  //   absent        — no numeric cost on the submit snapshot, so nothing could
  //                   be compared. The state that used to be indistinguishable
  //                   from `exact`.
  //
  // …plus the ESTIMATE phase, which is a price check too — it is where the block
  // learns what a call will cost:
  //
  //   estimate_quoted — the estimate got a live orchestrator quote.
  //   estimate_absent — it could not. A non-training pass-through `$type` was
  //                     shown its declared price; a registry step, a workflow
  //                     or a training `$type` got a failed snapshot with no price.
  //
  // 🔴 THE PAIR IS THE POINT. `estimate_absent` alone is unreadable: a flat zero
  // is indistinguishable from an estimate path that never executes. Read the
  // RATIO against `estimate_quoted`, never the bare count.
  //
  // 🔴 ALERT ON `over_reserved`, NOT ON `over`. `over` is expected to sit at ~100%
  // for any entry whose real price is usage-based — `chat-completion` is one
  // (its live price moves with the model and the token budget, while its declared
  // constant is the floor the orchestrator will not go below), so alerting on
  // `over` there would be a permanently-red gate and would train everyone to
  // ignore it. `over` is a REPORT that a declared constant does not describe
  // reality; `over_reserved` is the thing that costs money. Read
  // `outcome="exact"` to confirm the check runs at all; investigate a rising
  // `absent` or a falling `estimate_quoted`/`estimate_absent` ratio — and read
  // `absent` per `step` label, because its meaning inverts on `__passthrough__`
  // (see the help text).
  //
  // Cardinality: `step` is drawn from the code-owned registry keys (never client
  // input — the wire enum derives from those same keys, so an unregistered id
  // cannot reach here) PLUS the single constant `__passthrough__`, which the
  // pass-through `kind:'step'` arm emits under precisely because ITS `$type` set
  // is open by construction; `outcome` is a closed 7-value set. Bounded and small.
  const stepPriceCheckTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_step_price_check_total',
    'App Block `kind:\'step\'` price checks, by step id and outcome. Only the post-billing submit outcomes are prepaidFixed-gated; the fail-closed absent and the estimate-phase outcomes fire for any kind:\'step\' request. Submit phase: exact = billed within both the declared price and the reservation; over = billed above the DECLARED price but within the quote-backed reservation (the declared constant is wrong; no money or cap impact — expected to be ~100% for a usage-priced step, do NOT alert on it); over_reserved = billed above the RESERVATION, so every cap counter was short until corrected (ALERT ON THIS); absent = READ THE step LABEL FIRST, THE TWO MEANINGS ARE OPPOSITE: on a REGISTRY step id, either the submit was refused because the orchestrator returned no price quote (no spend, no generation - triage as availability) or a billed submit carried no numeric cost; on step="__passthrough__" it means only that the submit was not refused FOR LACK OF A QUOTE - that arm falls back to the app\'s own declared maxBuzz and CARRIES ON, so a generation MAY have run with its Buzz ceiling resting on a number the app supplied. It fires before every cap and before the real submit, so the same `$type` being rejected outright by the orchestrator also lands here. Read it against quoted; this counter cannot separate the two causes - only whether a submit produced a workflow does, and the nearest series for that is civitai_app_block_customcomfy_wallclock_seconds{engine="passthrough"} (one sample per pass-through workflow that reached terminal - a lower bound, not joinable to this counter per event). quoted = the pass-through submit got a live orchestrator quote; it is absent\'s denominator and exists so absent cannot be read alone, since a bare count falls when submit volume falls. Estimate phase: estimate_quoted = the block was shown a live orchestrator quote; estimate_absent = the quote failed and it was shown the declared price instead (pass-through only) - or a failed snapshot with no price, on a registry step id, on step="__workflow__" and for a training $type (read as a ratio against estimate_quoted, never alone)',
    ['step', 'outcome']
  );

  // ── LAUNCH LATENCY — TWO histograms, deliberately, not one ──────────────────
  //
  // 🔴 THE SPLIT IS THE CARDINALITY DESIGN, not a stylistic choice.
  //
  // Count a histogram label set as 16 SERIES, not 15: 13 finite bucket edges
  // + `+Inf` + `_sum` + `_count`. And `app_block_id` spans ~52 values at A=50
  // approved apps, because `boundAppBlockIdLabel` adds BOTH 'dev' and 'other'.
  //
  // A single combined {app_block_id, phase} histogram would then be
  // 52 × 2 × 16 = 1,664 series PER POD, across ~130 scraped dp-prod pods — and
  // prom-client retains every distinct label set in the Node heap forever (the
  // --max-old-space-size exit-139 OOM class). Split as below it is
  // 52 × 16 = 832 plus 2 × 16 = 32, i.e. ~864/pod at full app saturation
  // (an earlier revision said 795 — it undercounted both factors), in line with
  // the existing
  // `civitai_app_block_request_duration_seconds{app_block_id, endpoint}`
  // precedent rather than an order of magnitude past it.
  //
  // Per-app PHASE attribution is therefore NOT available from prom. That is the
  // same alert-on-the-metric / attribute-from-the-log split the degrade and
  // spend-cap counters above already make.
  const launchTotalSeconds = getOrCreateHistogram(
    reg,
    'civitai_app_block_launch_total_seconds',
    'App Block end-to-end launch seconds (host mount -> BLOCK_READY) by app. Successful launches only: a failure beacon has no BLOCK_READY, and a mid-session teardown (`secondary`) is not a launch. Answers "which app is slow".',
    ['app_block_id'],
    APP_BLOCK_LAUNCH_BUCKETS
  );

  // 🔴 NO app_block_id LABEL, deliberately (see the cardinality note above).
  //
  // 🔴 AND THE PHASES DO NOT SUM TO `launch_total`. The token mint and the
  // cross-origin frame load run in PARALLEL — the iframe mounts on the first
  // client render, before any token exists — so the launch waits on
  // max(token, block-listener), not on a sum. Reading these as a serial
  // breakdown is the single most likely misuse of this metric.
  //
  // 🔴 THERE IS NO CROSS-ORIGIN `frame_fetch` PHASE, DELIBERATELY. Both phases
  // here are HOST-side, measured from the host's own marks, so both are observed
  // for every successful launch on every app — no header dependency, no coverage
  // denominator to publish, no biased subset. A phase for the block-frame fetch
  // was designed and then dropped: without `Timing-Allow-Origin` the parent's
  // `responseEnd` for a cross-origin subframe is the frame's LOAD event, not the
  // document response, so it measures roughly what `total` already measures —
  // and the entry does not exist at all until that load fires, which an SPA
  // block posting BLOCK_READY at app-mount typically outruns. The full reasoning
  // and the re-add seam are in launchTimings.ts.
  const launchPhaseSeconds = getOrCreateHistogram(
    reg,
    'civitai_app_block_launch_phase_seconds',
    'App Block launch PHASE seconds by phase (token_mint = host mount -> first token; init_wait = first BLOCK_INIT -> BLOCK_READY) and by `hello`. Both phases are host-side. 🔴 The phases are PARALLEL legs of one race (the iframe mounts before any token exists) and do NOT sum to launch_total. There is deliberately no cross-origin frame-fetch phase — see launchTimings.ts. 🔴 `hello` = did the GUEST announce BLOCK_HELLO during this launch (yes|no|unknown) — NOT whether the accelerator fired an extra post; see launchHelloLabel. `unknown` = the beacon carried no boolean, i.e. a browser bundle older than the label; it is a real bucket rather than a drop, so `sum without (hello)` recovers exactly the pre-label series and no coverage is lost. EXCLUDE `unknown` from any yes-vs-no contrast, and watch its share: a large or growing `unknown` means stale clients are a big slice of traffic and the stratified read is thin. It exists because BLOCK_HELLO short-circuits the very wait the host re-post cadence governs, so `init_wait` must be read WITHIN a `hello` value: comparing the unstratified aggregate across a cadence change mixes two populations and dilutes toward the null. 🔴 RETROACTIVE LIMIT: samples recorded before this label shipped carry no `hello` and can never be stratified, so a post-vs-pre read is only sound for hello="no"; the within-period hello="no" vs hello="yes" contrast is the clean one. 🔴 RETROACTIVE LIMIT applies only to pre-label data; a stale CLIENT is visible as hello="unknown" rather than silently missing, which matters because the beacon route runs no client-version gate so old browser bundles persist for as long as their tab does.',
    ['phase', 'hello'],
    APP_BLOCK_LAUNCH_BUCKETS
  );

  // 🔴 THE DISCRIMINATOR FOR `init_wait`, and the reason it is a histogram of a
  // COUNT rather than another duration.
  //
  // `launch_phase_seconds{phase="init_wait"}` has a pronounced 0.4-0.6s mode.
  // Two mutually exclusive mechanisms produce an identical curve there — the
  // host's BLOCK_INIT re-post quantization, and blocks that simply boot in that
  // time — and NO duration metric can separate them, because the quantity that
  // differs is how many times the host had to ask. This does separate them, in
  // one query: the `le=1` share.
  //
  // 🔴 NO LABELS AT ALL, deliberately. Not `app_block_id` (that is the ~52x
  // cardinality note above) and not `phase` (there is one phase this can be
  // about). The reading is a fleet-level share; per-app attribution stays in the
  // log, the same split the phase histogram already makes.
  const launchInitPostsTotal = getOrCreateHistogram(
    reg,
    'civitai_app_block_launch_init_posts',
    'BLOCK_INIT posts the host made before the block acknowledged with BLOCK_READY, per successful non-secondary launch. 🔴 THIS IS THE DISCRIMINATOR FOR `init_wait`: the share at `le=1` says whether launches ack on the first post (so `init_wait` is the block\'s own boot time and the re-post cadence is not the lever) or wait out re-post ticks (so the cadence IS the lever). A `le=1` share that RISES after a cadence change, at unchanged or lower `init_wait`, is the intended effect. Read as a share, never as a raw count. 🔴 THE DENOMINATOR IS THIS HISTOGRAM\'S OWN `_count`, NEVER `launch_total_seconds_count` — the two DIVERGE, and not randomly. A launch is counted in `launch_total_seconds` but NOT here whenever the post count is unusable: a block that posts BLOCK_READY before the host ever sent an init (count 0 — reachable today, e.g. a hand-rolled host shim acking while the token is still resolving), or a manual-retry storm pushing the count past the cap. The first case is FAST, no-quantization traffic, so dividing by the larger series subtracts it from the numerator but not the denominator and UNDERSTATES the `le=1` share — i.e. it makes the data look more quantized than it is, which is the direction that flatters the cadence change. Use `civitai_app_block_launch_init_posts_count`, AND read it within a single `hello` value. 🔴 `hello` = did the GUEST announce BLOCK_HELLO during this launch (yes|no|unknown) — NOT whether the accelerator fired; see launchHelloLabel. `unknown` is a stale browser bundle: keep it out of any yes-vs-no contrast. Stratifying matters most here: `hello="no"` is the population whose first-post-sufficiency the re-post cadence actually governs, so the `le=1` share AMONG hello="no" is the mechanism read, while the pooled share is dominated by accelerator apps. 🔴 RETROACTIVE LIMIT: pre-label samples carry no `hello` and cannot be stratified. A beacon with no boolean is labelled `unknown` — never `no`, and never dropped.',
    ['hello'],
    APP_BLOCK_LAUNCH_INIT_POST_BUCKETS
  );

  // No `app_block_id` label on purpose: the per-app breakdown is the table's job, and this route
  // is public, so the label set must not grow with anything a caller sends.
  const customEventsTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_custom_events_total',
    'App Blocks custom-event rows received by POST /api/track/block-event, by outcome. Dispositions (one per row that passed the request schema): accepted = written as the declared event; undeclared_event = written as one `__undeclared__` row because the approved manifest does not declare the event; non_prod_skipped = validated but not written because this deployment identifies as non-production; insert_failed = the write threw, timed out, was shed because too many writes were already in flight, or no ClickHouse client is configured; rate_limited = over the per-process budget for one client address and app; unknown_app = the app is not in the approved set (which is every app while the approved-app lookup is failing); session_failed = the session could not be resolved; private_run = the viewer is privately running an app that left the approved set within the last cache lifetime. Flags (at most one of each per row, in addition to its disposition): undeclared_prop = at least one property the event does not declare was stripped; invalid_value = at least one declared property was stripped for a wrong type or an undeclared enum value; invalid_instance_id = the block instance id was not shaped like a platform id (or, for a page, was not the page id of that app) and was stored empty; unattested_address = a row of an approved app whose request carried no edge-attested client address, so it was budgeted under the one shared fallback budget; counted whether or not the budget then admitted it (the address is used for rate limiting only and is never stored). Flags are counted whether or not the row is then written, so do not sum all outcomes into a row total. accepted counts rows handed to an asynchronous insert that does not wait for the server, so it is not proof the rows were stored.',
    ['outcome']
  );

  // ── workflow SUBMIT failures ────────────────────────────────────────────────
  // One increment per `blocks.submitWorkflow` call that failed, thrown OR returned as a failed
  // snapshot (the per-call budget and workflow-ceiling refusals are returned, not thrown). Emitted
  // by the procedure's own middleware, so every `kind` arm is covered without a call per branch.
  //
  // Cardinality: (A+2) x 6, where A = apps with a verified token (the same `claims.appBlockId`
  // bound the REST RED counter above uses), +1 for `dev` (every dev token) and +1 for `unknown`
  // (the call failed before the token was verified). `reason` is a code-owned enum derived from
  // the error's tRPC code and a fixed set of message patterns; the message itself is never a
  // label.
  const submitFailuresTotal = getOrCreateCounter(
    reg,
    'civitai_app_block_submit_failures_total',
    'App Block blocks.submitWorkflow calls that FAILED, thrown or returned as a failed snapshot, by app and reason (validation = input refused; prompt_refused = the site prompt check refused the prompt; ecosystem_unavailable = the chosen ecosystem is hidden or disabled; insufficient_buzz = the per-call budget, a workflow ceiling or the viewer funds refused it; rate_limited = a submit limiter refused it; server_error = the server or orchestrator could not answer; other = anything else, e.g. a scope or consent refusal). app_block_id is dev for every dev token and unknown when the call failed before its token was verified',
    ['app_block_id', 'reason']
  );

  return {
    submitFailuresTotal,
    requestsTotal,
    requestDurationSeconds,
    rendersTotal,
    bridgeMessagesTotal,
    customEventsTotal,
    customComfyActualBuzz,
    customComfyWallclockSeconds,
    capLimitsDegradedTotal,
    spendCapRejectionsTotal,
    confirmedQuoteOverchargeTotal,
    confirmedStepSubmitTotal,
    succeededWithoutMediaTotal,
    mediaVerdictTotal,
    mediaServingDegradedTotal,
    mediaInputRefusedTotal,
    unlockChargedNotReleasedTotal,
    unlockOutcomeUnknownTotal,
    outputTruncatedTotal,
    restApprovalVerdictsTotal,
    revocationRefusalsTotal,
    consentRevocationRefusalsTotal,
    consentMarkerUnavailableTotal,
    storageManifestUnparseableTotal,
    reviewStorageCleanupTotal,
    reviewStorageSweepTotal,
    docStoreErrorsTotal,
    docStoreEnabled,
    storageHookCallsTotal,
    storageHookCallDurationSeconds,
    storageReadHookCallsTotal,
    storageReadHookDocsTotal,
    storageReadHookCallDurationSeconds,
    storageReadHookRunnerConfigured,
    postSubjectRefusalsTotal,
    rateLimitRefusalsTotal,
    docStoreUnchangedWritesTotal,
    appStorageRequestsTotal,
    stepPriceCheckTotal,
    launchTotalSeconds,
    launchPhaseSeconds,
    launchInitPostsTotal,
  };
}

/**
 * The client-reported launch timings, as they arrive on the block-render beacon
 * (milliseconds; every field optional/unvalidated from this function's point of
 * view — the zod schema bounds them, this clamps them again).
 */
export type AppBlockLaunchTimings = {
  totalMs?: unknown;
  tokenMintMs?: unknown;
  initWaitMs?: unknown;
  /** A COUNT, not a duration — see `launchInitPostsSample`. */
  initPosts?: unknown;
  /** BOOLEAN stratifier — see `launchHelloLabel`. Absent is NOT `false`. */
  hello?: unknown;
};

/**
 * Fail-soft emit of ONE App Block launch observation.
 *
 * 🔴 CALL ONLY FOR A SUCCESSFUL, NON-SECONDARY RENDER BEACON. A launch-FAILURE
 * beacon never saw BLOCK_READY, so its `total` is meaningless and observing it
 * would record the failure as a *fast* launch; a `secondary` beacon describes a
 * teardown minutes after a launch that already succeeded. Either one poisons the
 * distribution in the direction that looks healthy.
 *
 * 🔴 `total` IS THE ANCHOR. If it does not survive `launchSampleSeconds`, NOTHING
 * is observed — not even a phase that would have passed on its own. Orphan phase
 * samples with no end-to-end number to interpret them against are worse than no
 * samples: they still move the phase percentiles.
 *
 * 🔴 TOTAL (never throws), like every emitter in this module: it runs on a
 * fire-and-forget public telemetry route, and a label/registry error must never
 * turn a beacon into a 500.
 */
export function observeAppBlockLaunch(
  appBlockIdLabel: string,
  timings: AppBlockLaunchTimings | undefined
): void {
  try {
    if (!timings) return;
    const total = launchSampleSeconds(timings.totalMs);
    if (total === null) return;

    const { launchTotalSeconds, launchPhaseSeconds, launchInitPostsTotal } =
      ensureRegisterAppBlockRuntimeMetrics();
    launchTotalSeconds.observe({ app_block_id: appBlockIdLabel }, total);

    // 🔴 TOTAL — every launch gets a bucket, including `unknown`. This must NOT
    // become a gate: dropping a sample whose `hello` is absent is a coverage
    // regression on an existing metric, and one correlated with slow launches.
    // See `launchHelloLabel`.
    const hello = launchHelloLabel(timings.hello);

    const phases: Array<[AppBlockLaunchPhase, unknown]> = [
      ['token_mint', timings.tokenMintMs],
      ['init_wait', timings.initWaitMs],
    ];
    for (const [phase, ms] of phases) {
      const seconds = launchSampleSeconds(ms);
      if (seconds === null) continue;
      launchPhaseSeconds.observe({ phase, hello }, seconds);
    }

    // Behind the same `total` anchor as the phases above, deliberately: a post
    // count with no end-to-end duration to interpret it against is an orphan,
    // and the reader's whole question is "how many posts for THAT init_wait".
    const initPosts = launchInitPostsSample(timings.initPosts);
    if (initPosts !== null) launchInitPostsTotal.observe({ hello }, initPosts);
  } catch {
    /* instrument-only — never let a metrics error touch the beacon response */
  }
}

/**
 * The closed outcome set for `civitai_app_block_step_price_check_total`. Keeping
 * it a union (rather than a bare string) is what bounds the label cardinality at
 * the type level — a caller cannot invent an eighth value.
 */
export type StepPriceCheckOutcome =
  | 'exact'
  | 'over'
  | 'over_reserved'
  | 'absent'
  | 'quoted'
  | 'estimate_quoted'
  | 'estimate_absent';

/**
 * Fail-soft emit of ONE step price check.
 *
 * 🔴 TWO CALL PHASES, AND THEY DIFFER IN EVERY WAY THAT MATTERS. This docstring
 * used to say "called from the step submit path on EVERY submit, after the money
 * has already moved" — that is now only half true, and the missing half is the
 * dangerous one to assume:
 *
 *   - SUBMIT, POST-BILLING (`exact` / `over` / `over_reserved`) — one emit per
 *     billed submit, AFTER the money has moved, gated on
 *     `plan.correctReservationOverage` and therefore on `prepaidFixed`.
 *   - SUBMIT, EITHER SIDE OF BILLING (`absent`) — 🔴 TWO DIFFERENT SITES SHARE
 *     THIS VALUE, AND THEY HAVE OPPOSITE POLARITY. One is post-billing (the submit
 *     succeeded but its snapshot carried no numeric cost, so no comparison was
 *     possible). The other is the FAIL-CLOSED no-quote path: the orchestrator
 *     returned no price, so the submit is REFUSED, nothing is reserved, no
 *     generation happens, and this fires before any money exists and outside the
 *     `correctReservationOverage` gate. A spike in `absent` is therefore far
 *     more likely to mean SUBMITS ARE BEING REFUSED than a bookkeeping gap —
 *     triage it as an availability signal first. (Splitting the two is the
 *     obvious improvement and is deliberately not done here: it would change a
 *     label's meaning in the same change that already widened the set.)
 *     🔴 The fail-closed site is NOT mode-gated either — it sits above the
 *     `correctReservationOverage` block — so the same caveat as the estimate
 *     bullet applies: it is `prepaidFixed`-only today because registry load
 *     rejects every other mode, not because this site checks.
 *   - 🔴 SUBMIT, PRE-BILLING, ON THE PASS-THROUGH ARM (`quoted` / `absent`,
 *     always with `step: '__passthrough__'`) — A THIRD SITE, AND ITS `absent`
 *     HAS THE OPPOSITE POLARITY TO THE FAIL-CLOSED ONE ABOVE. The pass-through
 *     `kind:'step'` arm does NOT refuse on a missing quote: it reserves the
 *     app's declared `maxBuzz` and proceeds. So there `absent` means only that
 *     the submit was not refused FOR LACK OF A QUOTE — a generation MAY have run
 *     with its ceiling resting on the app's own number. ⚠️ It is NOT a statement
 *     that one did: the emit sits inside the quote, ahead of the static gate,
 *     every reservation leg and the real submit, so an orchestrator that
 *     rejects the `$type` outright lands here too with nothing having run. The
 *     triage instruction in the bullet above is wrong for this arm, and the
 *     `step` label is what tells the two sites apart. 🔴 THIS COUNTER CANNOT
 *     SEPARATE THE TWO CAUSES — only whether a submit produced a workflow does,
 *     and the nearest series for that is
 *     `civitai_app_block_customcomfy_wallclock_seconds{engine="passthrough"}`:
 *     one sample per pass-through workflow that reached terminal, because the
 *     record it settles from is persisted only after a workflow exists. A LOWER
 *     BOUND, not a join — it needs a terminal observation, drops a sample above
 *     `MAX_CUSTOMCOMFY_WALLCLOCK_SECONDS` (600s, well past its 240s top bucket,
 *     so a slow gen IS still observed), and carries no label tying it to an
 *     individual `absent`. `quoted` is its success half and
 *     exists so `absent` has a denominator: without a pair, `absent` falls when
 *     submit volume falls, which reads as healthy. Not gated on billing mode
 *     (that arm has none).
 *   - ESTIMATE (`estimate_quoted` / `estimate_absent`) — one emit per estimate,
 *     BEFORE any spend exists, and NOT gated on billing mode: it fires for any
 *     `kind:'step'` estimate. Unreachable for a non-`prepaidFixed` entry today
 *     (registry load rejects every other mode), so the counter's
 *     "prepaidFixed" framing still holds in practice — but the first
 *     `timeBounded` entry would emit an estimate half with no submit-side
 *     counterpart, and the `estimate_quoted : estimate_absent` ratio would then
 *     blend a mode the submit half never reports on. Gate it here, or widen the
 *     label, when that day comes.
 *
 * 🔴 DO NOT ADD A POST-BILLING SIDE EFFECT BESIDE THIS CALL. Only the three
 * outcomes in the first bullet are reached with money behind them; the estimate
 * phase, the fail-closed `absent` and the pass-through pair all run before any
 * spend exists.
 *
 * 🔴 Emitted unconditionally within each phase — including `outcome: 'exact'` —
 * so a flat divergence line can be told apart from a detector that never ran.
 * See the counter's definition above for why that distinction is load-bearing.
 *
 * 🔴 TOTAL, like every emitter in this module. On the submit path it reports on
 * an already-billed submit, so a metrics error must never turn a successful
 * generation into a 500; on the estimate path it must never turn a working quote
 * into an error.
 */
export function recordStepPriceCheck(step: string, outcome: StepPriceCheckOutcome): void {
  try {
    const { stepPriceCheckTotal } = ensureRegisterAppBlockRuntimeMetrics();
    stepPriceCheckTotal.inc({ step, outcome });
  } catch {
    /* instrument-only — never let a metrics error touch an already-billed submit */
  }
}

/**
 * Fail-soft emit of one per-app cap-limit DEGRADE (the resolver fell back to
 * `STRICTEST_APP_CAP_LIMITS`). Called from `app-cap-limits.service`.
 *
 * 🔴 TOTAL, like the customComfy emitters above. The thing this instruments is a
 * fail-closed SAFETY path; a metrics error (registry collision, label mismatch)
 * must never propagate into it and turn "degraded but still generating" into
 * "generation down". The caller guards too — two layers, because the guarantee
 * must not depend on either one alone.
 *
 * COST: one in-heap counter increment on an already-degraded path. The hot path
 * (a warm cap-limits cache hit) never reaches here at all, and neither does a
 * cache miss that RESOLVES — only an actual degrade emits.
 */
export function recordAppCapLimitsDegrade(reason: AppCapLimitsDegradeReason): void {
  try {
    const { capLimitsDegradedTotal } = ensureRegisterAppBlockRuntimeMetrics();
    capLimitsDegradedTotal.inc({ reason });
  } catch {
    /* instrument-only — never let a metrics error touch the cap guardrail */
  }
}

/**
 * Fail-soft emit of one per-app spend-cap REJECTION (`reserveAppSpend` denied a
 * submit). Called from `app-spend-cap.service`.
 *
 * 🔴 TOTAL, like every emitter in this module. The thing it instruments is the
 * money/abuse guardrail on the generation submit path: a metrics error (registry
 * collision, label mismatch) must never propagate, or an intended 402/429
 * rejection becomes a 500 — i.e. the observability would convert a working
 * guardrail into an outage. The caller guards independently too; the duplication
 * is deliberate, because the guarantee must not rest on either layer alone.
 *
 * COST: one in-heap counter increment on an already-rejecting path. An ALLOWED
 * submit never reaches here, so the steady state on a healthy app is zero emits.
 */
export function recordAppSpendCapRejection(reason: AppSpendCapRejectionReason): void {
  try {
    const { spendCapRejectionsTotal } = ensureRegisterAppBlockRuntimeMetrics();
    spendCapRejectionsTotal.inc({ reason });
  } catch {
    /* instrument-only — never let a metrics error touch the spend guardrail */
  }
}

/**
 * Fail-soft emit of one viewer-confirmed quote OVERCHARGE (see the counter). Called
 * from the shared confirmed-quote submit after a definite submit billed above the
 * confirmed price.
 *
 * 🔴 TOTAL, like every emitter here: the submit has already succeeded and been
 * charged; a metrics error must not turn that into a 500 the block reads as "nothing
 * happened".
 */
export function recordConfirmedQuoteOvercharge(kind: AppBlockConfirmedQuoteKind): void {
  try {
    const { confirmedQuoteOverchargeTotal } = ensureRegisterAppBlockRuntimeMetrics();
    confirmedQuoteOverchargeTotal.inc({ kind });
  } catch {
    /* instrument-only — never let a metrics error touch a charged submit */
  }
}

export function recordConfirmedStepSubmit(
  appBlockIdLabel: string,
  consent: 'click' | 'standing'
): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().confirmedStepSubmitTotal.inc({
      app_block_id: appBlockIdLabel,
      consent,
    });
  } catch {
    /* instrument-only */
  }
}

/**
 * Fail-soft emit of one succeeded-without-media workflow (see the counter). Called
 * from `blocks.pollWorkflow` only when the transition-only status write reported
 * the `succeeded` transition AND `classifySucceededWithoutMedia` returned a label.
 *
 * 🔴 TOTAL, like every emitter here: the poll's contract is to return the snapshot.
 */
export function recordSucceededWithoutMedia(
  stepType: string,
  reason: AppBlockSucceededWithoutMediaReason
): void {
  try {
    const { succeededWithoutMediaTotal } = ensureRegisterAppBlockRuntimeMetrics();
    succeededWithoutMediaTotal.inc({ step_type: stepType, reason });
  } catch {
    /* instrument-only — never let a metrics error touch the poll */
  }
}

/** Fail-soft emit of one App Block media decision (see the counter). */
export function recordBlockMediaVerdict(
  surface: 'route' | 'workflow_media',
  verdict: 'served' | 'pending' | 'hidden',
  reason = 'none'
): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().mediaVerdictTotal.inc({ surface, verdict, reason });
  } catch {
    /* instrument-only */
  }
}

export const BLOCK_MEDIA_SERVING_DEGRADED_REASONS = ['eval_failed', 'no_session'] as const;
export const BLOCK_MEDIA_INPUT_REFUSED_PHASES = ['estimate', 'submit'] as const;
export const BLOCK_UNLOCK_READ_BACK_OUTCOMES = ['ok', 'failed'] as const;

/** Fail-soft emit of one degraded App Block serve decision (see the counter). */
export function recordBlockMediaServingDegraded(
  reason: (typeof BLOCK_MEDIA_SERVING_DEGRADED_REASONS)[number]
): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().mediaServingDegradedTotal.inc({ reason });
  } catch {
    /* instrument-only */
  }
}

/** Fail-soft emit of one refused workflow body (see the counter). */
export function recordBlockMediaInputRefused(
  phase: (typeof BLOCK_MEDIA_INPUT_REFUSED_PHASES)[number]
): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().mediaInputRefusedTotal.inc({ phase });
  } catch {
    /* instrument-only */
  }
}

/** Fail-soft emit of one unlock that charged and did not release the output (see the counter). */
export function recordBlockUnlockChargedNotReleased(readBackFailed: boolean): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().unlockChargedNotReleasedTotal.inc({
      read_back: readBackFailed ? 'failed' : 'ok',
    });
  } catch {
    /* instrument-only */
  }
}

/**
 * Publishes the host-media safety counters at 0 for every label, so a series that never fired is
 * distinguishable from one that is not deployed. Idempotent; /api/metrics calls it on every scrape.
 */
export function seedAppBlockMediaMetrics(reg: Registry = client.register): void {
  try {
    const { mediaServingDegradedTotal, mediaInputRefusedTotal, unlockChargedNotReleasedTotal } =
      ensureRegisterAppBlockRuntimeMetrics(reg);
    for (const reason of BLOCK_MEDIA_SERVING_DEGRADED_REASONS)
      mediaServingDegradedTotal.inc({ reason }, 0);
    for (const phase of BLOCK_MEDIA_INPUT_REFUSED_PHASES) mediaInputRefusedTotal.inc({ phase }, 0);
    for (const read_back of BLOCK_UNLOCK_READ_BACK_OUTCOMES)
      unlockChargedNotReleasedTotal.inc({ read_back }, 0);
  } catch {
    // Seeding is a readability nicety; losing it must not cost the scrape.
  }
}

/** Fail-soft emit of one unlock whose charge outcome is unknown (see the counter). */
export function recordBlockUnlockOutcomeUnknown(): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().unlockOutcomeUnknownTotal.inc();
  } catch {
    /* instrument-only */
  }
}

/** Fail-soft emit of pass-through output subtrees dropped past the walk cap (see the counter). */
export function recordOutputTruncated(count: number): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().outputTruncatedTotal.inc(
      { step_type: 'passthrough' },
      count
    );
  } catch {
    /* instrument-only */
  }
}

/**
 * Fail-soft emit of one revocation refusal. Called from BOTH guards that read
 * `BlockRevocation.isRevoked` — `withBlockScope` (`block-scope.middleware.ts`) and
 * `authorizeBlockBridgeToken` (`blocks/block-bridge-auth.service.ts`).
 *
 * 🔴 TOTAL, like every emitter here: the refusal has already been decided by the time
 * this runs, and a metrics error must not convert a chosen 403 into an uncaught 500.
 *
 * COST: one in-heap counter increment, only on the refusal path. A fleet with nothing
 * revoked emits zero.
 */
export function recordBlockRevocationRefusal(
  surface: AppBlockRevocationSurface,
  blockInstanceId: unknown
): void {
  try {
    const { revocationRefusalsTotal } = ensureRegisterAppBlockRuntimeMetrics();
    revocationRefusalsTotal.inc({
      surface,
      namespace: revocationNamespaceLabel(blockInstanceId),
    });
  } catch {
    /* instrument-only — never let a metrics error change a refusal into a 500 */
  }
}

/**
 * Fail-soft emit of ONE per-scope consent-revocation refusal.
 *
 * Distinct from {@link recordBlockRevocationRefusal} because the two guards fail in
 * OPPOSITE directions — see the counter's own comment.
 *
 * ⚠️ `scope` IS NO LONGER "the route's server-declared `requiredScope`" — that was true of the
 * first cut and is not now. It is a member of the token's own `claims.scopes`, which the mint
 * filters through `isKnownBlockScope`, so it is still server-chosen and still bounded; but the
 * provenance sentence mattered because it was the stated reason the label is safe, and it moved.
 * The clamp below is what actually enforces the bound.
 *
 * 🔴 TOTAL, like every emitter here: the 403 has already been decided, and a metrics
 * error must not convert it into an uncaught 500.
 */
export function recordBlockConsentRevocationRefusal(
  surface: AppBlockRevocationSurface,
  scope: string
): void {
  try {
    const { consentRevocationRefusalsTotal } = ensureRegisterAppBlockRuntimeMetrics();
    // 🔴 CLAMPED, like `revocationNamespaceLabel` on the counter above — the bound must be
    // ENFORCED here, not left to callers. The parameter is a bare `string` and
    // `WithBlockScopeOpts.requiredScope` is `string` too, so neither the type system nor a
    // review catches a caller that derives this value; an unbounded label set is retained
    // in the Node heap forever, per pod, across ~130 pods.
    consentRevocationRefusalsTotal.inc({
      surface,
      scope: isKnownBlockScope(scope) ? scope : 'other',
    });
  } catch {
    /* instrument-only — never let a metrics error change a refusal into a 500 */
  }
}

/**
 * Fail-soft emit of ONE consent-marker-unavailable refusal.
 *
 * 🔴 TOTAL, like every emitter here: the 503 has already been decided, and a metrics error must
 * not convert it into an uncaught 500.
 */
export function recordBlockConsentMarkerUnavailable(surface: AppBlockRevocationSurface): void {
  try {
    const { consentMarkerUnavailableTotal } = ensureRegisterAppBlockRuntimeMetrics();
    consentMarkerUnavailableTotal.inc({ surface });
  } catch {
    /* instrument-only — never let a metrics error change a refusal into a 500 */
  }
}

/** One document-store request refused because its manifest's `storage` did not parse. Total. */
export function recordStorageManifestUnparseable(): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().storageManifestUnparseableTotal.inc();
  } catch {
    /* instrument-only — never let a metrics error change a refusal into a 500 */
  }
}

export type ReviewStorageCleanupOutcome = 'purged' | 'nothing' | 'disabled' | 'failed';

export function recordReviewStorageCleanup(outcome: ReviewStorageCleanupOutcome): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().reviewStorageCleanupTotal.inc({ outcome });
  } catch {
    /* instrument-only — a metrics error must never fail a moderator decision */
  }
}

export const REVIEW_STORAGE_CLEANUP_OUTCOMES = [
  'purged',
  'nothing',
  'disabled',
  'failed',
] as const satisfies readonly ReviewStorageCleanupOutcome[];

export type ReviewStorageSweepOutcome = 'purged' | 'failed';
export const REVIEW_STORAGE_SWEEP_OUTCOMES = [
  'purged',
  'failed',
] as const satisfies readonly ReviewStorageSweepOutcome[];

export function recordReviewStorageSweep(outcome: ReviewStorageSweepOutcome): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().reviewStorageSweepTotal.inc({ outcome });
  } catch {
    /* instrument-only — a metrics error must never fail the sweep */
  }
}

/**
 * The document-store endpoint labels: the storage catch-all's three (`storageEndpointLabel` in
 * apps/doc-store-api.ts) and the report API's (`doc-store-report-api.ts`).
 */
export const DOC_STORE_ENDPOINTS = [
  'storage_info',
  'storage_read',
  'storage_write',
  'storage_report',
] as const satisfies readonly AppBlockEndpoint[];
export type DocStoreEndpoint = (typeof DOC_STORE_ENDPOINTS)[number];

/**
 * The (endpoint, code) error series published at 0: every server-fault (5xx) code, on each
 * endpoint that can raise it. These are the alertable ones, and a seeded 0 is what lets
 * `increase()` see the first one. The 4xx codes are not seeded: most are reachable on only some
 * endpoints, a seeded zero no code path can move reads as "never happens", and each seeded row
 * is multiplied by every pod. A test pins this set to the 5xx entries of STORAGE_ERROR_STATUS.
 *
 * `moderation_unavailable` is raised only by the moderation scan, which runs on a document write,
 * never on info or a read. `consent_unavailable` is raised only by the
 * publish-scope check on a create or put; the route's own scope is consent-exempt, so the
 * middleware's permission-state refusal never reaches it.
 */
const DOC_STORE_SEEDED_ERROR_CODES: Partial<Record<StorageApiCode, readonly DocStoreEndpoint[]>> = {
  storage_disabled: DOC_STORE_ENDPOINTS,
  consent_unavailable: ['storage_write'],
  service_unavailable: DOC_STORE_ENDPOINTS,
  internal_error: DOC_STORE_ENDPOINTS,
  moderation_unavailable: ['storage_write'],
  // Raised by the permission-hook gate, on a document write, and by the read-hook path
  // (`doc-store-read-hook.ts`), on a read of a collection with a `readHook`.
  hook_unavailable: ['storage_write', 'storage_read'],
  // As a 501, raised only on the signed internal route (an import, which it refuses), which serves
  // the writes and info, never a read. (A read of a `readHook` collection that filters or sorts on
  // an index answers it as a 400, a 4xx, so not seeded.)
  not_supported_here: ['storage_info', 'storage_write'],
};

/** Every outcome of `civitai_app_block_storage_hook_calls_total`, published at 0. */
export const STORAGE_HOOK_CALL_OUTCOMES = [
  'allow',
  'denied',
  'error',
  'timeout',
  'oom',
  'stack_overflow',
  'invalid_result',
  'unavailable',
  'offline',
] as const;
export type StorageHookCallOutcome = (typeof STORAGE_HOOK_CALL_OUTCOMES)[number];

/** Every outcome of `civitai_app_block_storage_read_hook_calls_total`, published at 0. */
export const STORAGE_READ_HOOK_CALL_OUTCOMES = [
  'ok',
  'timeout',
  'oom',
  'stack_overflow',
  'load',
  'unavailable',
  'offline',
] as const;
export type StorageReadHookCallOutcome = (typeof STORAGE_READ_HOOK_CALL_OUTCOMES)[number];

/** Every outcome of `civitai_app_block_storage_read_hook_docs_total`, published at 0. */
export const STORAGE_READ_HOOK_DOC_OUTCOMES = [
  'served',
  'hidden_by_hook',
  'hidden_fault',
  'hidden_invalid_output',
] as const;
export type StorageReadHookDocOutcome = (typeof STORAGE_READ_HOOK_DOC_OUTCOMES)[number];

/**
 * One read-hook page on the read path. `seconds` is the runner round trip (omitted when no call
 * was made). Total.
 */
export function recordStorageReadHookCall(
  outcome: StorageReadHookCallOutcome,
  seconds?: number
): void {
  try {
    const m = ensureRegisterAppBlockRuntimeMetrics();
    m.storageReadHookCallsTotal.inc({ outcome });
    if (seconds !== undefined) m.storageReadHookCallDurationSeconds.observe({ outcome }, seconds);
  } catch {
    /* instrument-only — a metrics error must never change what a viewer is served */
  }
}

/** `count` documents of a read-hook page with one outcome. Total. */
export function recordStorageReadHookDocs(outcome: StorageReadHookDocOutcome, count = 1): void {
  if (count <= 0) return;
  try {
    ensureRegisterAppBlockRuntimeMetrics().storageReadHookDocsTotal.inc({ outcome }, count);
  } catch {
    /* instrument-only */
  }
}

/**
 * One permission-hook decision on the write path. `seconds` is the runner round trip (omitted
 * when no call was made). Total.
 */
export function recordStorageHookCall(outcome: StorageHookCallOutcome, seconds?: number): void {
  try {
    const m = ensureRegisterAppBlockRuntimeMetrics();
    m.storageHookCallsTotal.inc({ outcome });
    if (seconds !== undefined) m.storageHookCallDurationSeconds.observe({ outcome }, seconds);
  } catch {
    /* instrument-only — a metrics error must never change a hook decision */
  }
}

/** One error envelope sent by the document-store route. Total. */
export function recordDocStoreError(endpoint: DocStoreEndpoint, code: StorageApiCode): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().docStoreErrorsTotal.inc({ endpoint, code });
  } catch {
    /* instrument-only — never let a metrics error change a refusal into a 500 */
  }
}

/** One shared PUT answered without writing (`putIfUnchanged`). Total. */
export function recordDocStoreUnchangedWrite(appBlockIdLabel: string): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().docStoreUnchangedWritesTotal.inc({
      app_block_id: appBlockIdLabel,
    });
  } catch {
    /* instrument-only — never let a metrics error change a write's reply */
  }
}

/** Which route a document-store request arrived on (`app_storage_requests_total{via}`). */
export const APP_STORAGE_VIAS = ['direct', 'service'] as const;
export type AppStorageVia = (typeof APP_STORAGE_VIAS)[number];

/**
 * One document-store request whose caller's access resolved (`app_storage_requests_total`), and
 * the same series on the other `via` created at 0, so the path a cut-over app left reads 0, never
 * absent. Total.
 */
export function recordAppStorageRequest(labels: {
  app: string;
  op: string;
  via: AppStorageVia;
  viewer: 'signed_in' | 'signed_out';
  tokenKind: string;
}): void {
  try {
    const counter = ensureRegisterAppBlockRuntimeMetrics().appStorageRequestsTotal;
    const base = {
      app: labels.app,
      op: labels.op,
      viewer: labels.viewer,
      token_kind: labels.tokenKind,
    };
    for (const via of APP_STORAGE_VIAS) {
      counter.inc({ ...base, via }, via === labels.via ? 1 : 0);
    }
  } catch {
    /* instrument-only — never let a metrics error change a storage reply */
  }
}

/** Set the per-process read-hook-runner-configured gauge. Total. */
export function setStorageReadHookRunnerConfigured(
  configured: boolean,
  reg: Registry = client.register
): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics(reg).storageReadHookRunnerConfigured.set(
      configured ? 1 : 0
    );
  } catch {
    /* instrument-only */
  }
}

/** Set the per-process document-store enabled gauge. Total. */
export function setDocStoreEnabled(enabled: boolean, reg: Registry = client.register): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics(reg).docStoreEnabled.set(enabled ? 1 : 0);
  } catch {
    /* instrument-only */
  }
}

/**
 * Publishes the document-store and review-storage counters at 0, so a series that never fired
 * is distinguishable from one that is not wired. `inc(…, 0)` leaves an existing count alone, so
 * this is idempotent; /api/metrics calls it on every scrape.
 */
export function seedAppBlockDocStoreMetrics(reg: Registry = client.register): void {
  try {
    const { reviewStorageCleanupTotal, reviewStorageSweepTotal, docStoreErrorsTotal } =
      ensureRegisterAppBlockRuntimeMetrics(reg);
    for (const outcome of REVIEW_STORAGE_CLEANUP_OUTCOMES) {
      reviewStorageCleanupTotal.inc({ outcome }, 0);
    }
    for (const outcome of REVIEW_STORAGE_SWEEP_OUTCOMES) {
      reviewStorageSweepTotal.inc({ outcome }, 0);
    }
    for (const [code, endpoints] of Object.entries(DOC_STORE_SEEDED_ERROR_CODES)) {
      for (const endpoint of endpoints ?? []) docStoreErrorsTotal.inc({ endpoint, code }, 0);
    }
    const { storageHookCallsTotal } = ensureRegisterAppBlockRuntimeMetrics(reg);
    for (const outcome of STORAGE_HOOK_CALL_OUTCOMES) storageHookCallsTotal.inc({ outcome }, 0);
    const { storageReadHookCallsTotal, storageReadHookDocsTotal } =
      ensureRegisterAppBlockRuntimeMetrics(reg);
    for (const outcome of STORAGE_READ_HOOK_CALL_OUTCOMES)
      storageReadHookCallsTotal.inc({ outcome }, 0);
    for (const outcome of STORAGE_READ_HOOK_DOC_OUTCOMES)
      storageReadHookDocsTotal.inc({ outcome }, 0);
  } catch {
    // Seeding is a readability nicety; losing it must not cost the scrape.
  }
}

/**
 * Emits one counter per scope a request actually LOST, on either seam.
 *
 * 🔴 SHARED BECAUSE THE TWO SEAMS HAD ALREADY DIVERGED, and it lives HERE — beside the HELP text
 * that describes the emission rule and the clamp that bounds its label — because the previous
 * home put the rule one module away from both. That separation is what let the help text keep
 * saying "refused the route's required scope" after the rule became "one per scope stripped".
 *
 * The divergence it replaced: rest emitted exactly one increment, for `opts.requiredScope`, only
 * on refusal; bridge emitted one per stripped scope. `sum by(scope)` therefore mixed "requests
 * refused" with "scopes stripped", and the case the whole mechanism was built for — a
 * `collections:read:private` strip that refuses no route — emitted nothing at all.
 *
 * INTERSECTS with the token rather than iterating the marker: a marker carries the viewer's whole
 * suppression list for the app, while a token is minted with whatever one page declared, so
 * iterating the marker would attribute scopes this request never carried.
 */
export function recordConsentStrip(
  surface: AppBlockRevocationSurface,
  tokenScopes: readonly string[],
  revoked: Set<string>
): void {
  if (revoked.size === 0) return;
  for (const scope of tokenScopes) {
    if (revoked.has(scope)) recordBlockConsentRevocationRefusal(surface, scope);
  }
}

/**
 * The buckets a bridge procedure can charge. Mirrors the sub-namespaces in
 * `~/server/utils/block-catalog-rate-limit` — a label, not a lookup, so adding a bucket
 * there and forgetting it here yields a type error at the call site rather than a silent
 * mislabel.
 */
export type AppBlockRateLimitBucket =
  | 'catalog'
  | 'publish'
  | 'post'
  | 'post-app'
  | 'poll'
  | 'estimate-cells'
  | 'submit'
  | 'submit-user'
  | 'upload-app'
  | 'gen-source-user'
  | 'uploaded-gen-source-user'
  // `withInFlightLimit`'s per-user concurrency pool (the generation-source saves).
  | 'in-flight';

/**
 * Where an App Blocks limiter lives (`civitai_app_block_rate_limit_refusals_total{surface}`). Named
 * by the code that holds the limiter, not by the transport: a bridge procedure reached through its
 * REST twin (`/api/v1/blocks/workflows/*`) is still `bridge`, so a refusal is counted exactly once.
 * The legacy shared-KV store has no surface: it is removed (fail-closed, gated ahead of its
 * limiters), so none of its limiters is reachable.
 */
export const APP_BLOCK_RATE_LIMIT_SURFACES = [
  'rest',
  'doc_store',
  'bridge',
  'sub_listings',
] as const;
export type AppBlockRateLimitSurface = (typeof APP_BLOCK_RATE_LIMIT_SURFACES)[number];

/**
 * Every bucket an App Blocks limiter can refuse from — the closed `bucket` label set. A bucket
 * name is only meaningful together with its surface: `publish` is the per-install image publish
 * (`bridge`).
 */
export const APP_BLOCK_RATE_LIMIT_BUCKETS = [
  // block-catalog-rate-limit.ts — bridge procedures and REST routes
  'catalog',
  'publish',
  'post',
  'post-app',
  'poll',
  'estimate-cells',
  'submit',
  'submit-user',
  'upload-app',
  'gen-source-user',
  'uploaded-gen-source-user',
  'llm',
  // in-flight-limit.ts — a per-user concurrency pool, not a rate window
  'in-flight',
  // block-tip-rate-limit.ts / block-goods-rate-limit.ts — REST money routes and their reads
  'tip',
  'goods',
  'goods-read',
  // the document store: `details.bucket` of its 429 (shared-storage-rate-limit.ts), plus the
  // store's own lock-timeout refusal
  'read',
  'write',
  'report',
  'shared-write',
  'contention',
  // the document store's 409 — NOT a rate limit (see the counter's comment)
  'version_conflict',
  // App Store store items (app-sub-listing.service.ts)
  'sub-listing-write',
  'sub-listing-sync',
  // a refusal raised without naming its limiter (the ledger test keeps this at zero sites)
  'unattributed',
] as const;
export type AppBlockRefusalBucket = (typeof APP_BLOCK_RATE_LIMIT_BUCKETS)[number];

const RATE_LIMIT_SURFACE_SET: ReadonlySet<string> = new Set(APP_BLOCK_RATE_LIMIT_SURFACES);
const RATE_LIMIT_BUCKET_SET: ReadonlySet<string> = new Set(APP_BLOCK_RATE_LIMIT_BUCKETS);

/**
 * The `app_block_id` label for a set of block claims: every dev token is `dev`, exactly as the
 * per-app REST counter has always bucketed it (a dev token may carry a synthetic, unbounded id).
 * The one definition, shared by `withBlockScope` and every limiter recorder.
 */
export function blockClaimsAppLabel(claims: { dev?: boolean; appBlockId: string }): string {
  return claims.dev === true ? 'dev' : claims.appBlockId;
}

/**
 * The metric half of one rate-limit refusal. Callers go through `recordAppBlockRateLimitRefusal`
 * (`services/blocks/rate-limit-refusal.service.ts`), which also writes the log line; this is
 * exported for that module and its tests. Total. Surface and bucket are CLAMPED to their closed
 * sets (unknown → 'other') so a mistyped caller cannot grow the label set.
 */
export function incAppBlockRateLimitRefusal(
  appBlockIdLabel: string,
  surface: AppBlockRateLimitSurface,
  bucket: AppBlockRefusalBucket
): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().rateLimitRefusalsTotal.inc({
      app_block_id: appBlockIdLabel,
      surface: RATE_LIMIT_SURFACE_SET.has(surface) ? surface : 'other',
      bucket: RATE_LIMIT_BUCKET_SET.has(bucket) ? bucket : 'other',
    });
  } catch {
    /* instrument-only — never let a metrics error change a refusal into a 500 */
  }
}

/**
 * Fail-soft emit of one non-`ok` REST approved-status GATE verdict. Called from
 * `withBlockScope` (`block-scope.middleware.ts`).
 *
 * 🔴 TOTAL, like every emitter in this module, and here the reason is sharper than
 * usual: the thing it instruments is an authorization gate on the block REST surface,
 * and three of its four reasons are decided refusals. If a metrics error propagated, a
 * verdict the gate had already settled would leave as an uncaught 500 instead of the
 * 403/503 it chose — or, on `not_found`, would turn a request the gate decided to SERVE
 * into a 500. Either way the observability would change the response it exists to
 * observe.
 *
 * COST: one in-heap counter increment on a path that has already left the happy case. An
 * APPROVED app never reaches here, so the steady state on a healthy fleet is zero emits.
 */
export function recordBlockRestApprovalVerdict(reason: AppBlockRestApprovalVerdictReason): void {
  try {
    const { restApprovalVerdictsTotal } = ensureRegisterAppBlockRuntimeMetrics();
    restApprovalVerdictsTotal.inc({ reason });
  } catch {
    /* instrument-only — never let a metrics error change the response the gate chose */
  }
}

/**
 * Fail-soft emit of one post-from-app refusal caused by a token subject that did not
 * hydrate. Called from the shared post preamble in `blocks.router.ts`.
 *
 * 🔴 TOTAL, like every emitter here, and for the usual reason: the refusal is already
 * decided by the time this runs, so a metrics error must not convert a chosen 401 into
 * an uncaught 500.
 *
 * 🔴 THIS IS THE ONLY OBSERVABILITY THIS BRANCH HAS — it emits nothing else. Deleting
 * this call does not fail a type check and does not fail any test that only asserts the
 * thrown error — it silently returns the branch to being unobservable, which is the state
 * that made the 2026-09-19 refusal unattributable. `app-block-post-subject-refusals.metrics.test.ts` is what
 * stops that.
 *
 * COST: one in-heap counter increment, only on the refusal path. A fleet whose subjects
 * all hydrate emits zero.
 */
export function recordBlockPostSubjectRefusal(surface: AppBlockPostSurface): void {
  try {
    const { postSubjectRefusalsTotal } = ensureRegisterAppBlockRuntimeMetrics();
    postSubjectRefusalsTotal.inc({ surface });
  } catch {
    /* instrument-only — never let a metrics error change the refusal the gate chose */
  }
}

/**
 * Fail-soft emit of the settled GPU-runtime cost (billed `actual` Buzz) for one
 * customComfy gen. Called from the settle service at terminal. A metrics error
 * (registry/label) must NEVER perturb settle/refund correctness, so the whole
 * emit is swallowed. Skips a non-positive/`NaN` actual (failed/no-op/0 gen).
 */
export function observeCustomComfyActualBuzz(
  engine: string,
  recipe: string,
  actualBuzz: number
): void {
  try {
    if (!Number.isFinite(actualBuzz) || actualBuzz <= 0) return;
    const { customComfyActualBuzz } = ensureRegisterAppBlockRuntimeMetrics();
    customComfyActualBuzz.observe({ engine, recipe }, actualBuzz);
  } catch {
    /* instrument-only — never let a metrics error touch the settle path */
  }
}

/**
 * Fail-soft emit of the submit→terminal-observation wall-clock (seconds, incl.
 * GPU queue-wait) for one customComfy gen. Same never-throw contract as above.
 * DROPS (does not observe) a value that is non-positive/`NaN` OR above
 * `MAX_CUSTOMCOMFY_WALLCLOCK_SECONDS` — a junk delta from clock skew / a stale
 * `submittedAt` would otherwise pollute `_sum` and the tail quantiles. Dropping
 * (not clamping) keeps the histogram honest.
 */
export function observeCustomComfyWallclockSeconds(
  engine: string,
  recipe: string,
  seconds: number
): void {
  try {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    if (seconds > MAX_CUSTOMCOMFY_WALLCLOCK_SECONDS) return;
    const { customComfyWallclockSeconds } = ensureRegisterAppBlockRuntimeMetrics();
    customComfyWallclockSeconds.observe({ engine, recipe }, seconds);
  } catch {
    /* instrument-only — never let a metrics error touch the settle path */
  }
}

/**
 * Every value of the `outcome` label on `civitai_app_block_custom_events_total`. A closed list:
 * the emitter takes this type, so a caller cannot mint a label from request data. The counter's
 * help text says what each means and which are per-row dispositions and which are flags.
 */
export const APP_BLOCK_CUSTOM_EVENT_OUTCOMES = [
  'accepted',
  'undeclared_event',
  'undeclared_prop',
  'invalid_value',
  'invalid_instance_id',
  'rate_limited',
  'unknown_app',
  'session_failed',
  'unattested_address',
  'private_run',
  'non_prod_skipped',
  'insert_failed',
] as const;
export type AppBlockCustomEventOutcome = (typeof APP_BLOCK_CUSTOM_EVENT_OUTCOMES)[number];

/** Fail-soft emit of `count` custom-event rows with one outcome. Never throws. */
export function recordBlockCustomEvents(outcome: AppBlockCustomEventOutcome, count = 1): void {
  if (count <= 0) return;
  try {
    const { customEventsTotal } = ensureRegisterAppBlockRuntimeMetrics();
    customEventsTotal.inc({ outcome }, count);
  } catch {
    /* instrument-only */
  }
}

/**
 * The `app_block_id` label for a submit failure: `dev` for every dev token (the same bucketing the
 * REST RED counter applies, because a dev token's id can be synthetic), the verified app id
 * otherwise.
 */
export function submitFailureAppBlockLabel(claims: {
  dev?: unknown;
  appBlockId?: unknown;
}): string {
  if (claims.dev === true) return 'dev';
  return typeof claims.appBlockId === 'string' && claims.appBlockId.length > 0
    ? claims.appBlockId
    : 'unknown';
}

/** Fail-soft emit of one failed workflow submit. Never throws. */
export function recordAppBlockSubmitFailure(
  appBlockIdLabel: string,
  reason: AppSubmitFailureReason
): void {
  try {
    ensureRegisterAppBlockRuntimeMetrics().submitFailuresTotal.inc({
      app_block_id: appBlockIdLabel,
      reason,
    });
  } catch {
    /* instrument-only — never let a metrics error change a submit's outcome */
  }
}
