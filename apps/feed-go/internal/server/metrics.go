package server

import (
	"net/http"
	"slices"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/checknotifications"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
	"github.com/civitai/civitai/apps/feed-go/internal/votabletags"
)

// EndpointLabel names the endpoint label. Not `endpoint`: that is a reserved scrape target label (the
// scraper's target label, set to the scrape port's name), which overwrites a series' own `endpoint`
// and moves ours to `exported_endpoint`, so a query on `endpoint="as-posts"` would match nothing.
const EndpointLabel = "feed_endpoint"

// Metrics are this service's Prometheus series. The Go and process collectors (registered in main)
// add `process_cpu_seconds_total` and the GC series the CPU-per-call measurement reads.
//
// Every feed_go_* series carries EndpointLabel (`feed_endpoint`), one of Endpoints.
type Metrics struct {
	Requests  *prometheus.CounterVec   // endpoint, mode, outcome
	Fallbacks *prometheus.CounterVec   // endpoint, mode, reason
	Duration  *prometheus.HistogramVec // endpoint, mode, outcome
	// ShadowResults, ShadowDiffs and ShadowResponse are the body and header comparisons of the Node
	// shadow samples: feed_go_shadow_compare_total, feed_go_shadow_field_diffs_total and
	// feed_go_shadow_response_total curried with source="shadow" (SourceShadow). The Parity* fields
	// are the same three families curried with source="serve-parity" (SourceServeParity): the
	// serve-side parity sampler's comparisons (serveparity.go). One family each, so a query that sums
	// by feed_endpoint (the recorded parity ratios) reads both sources, and `source` splits them.
	ShadowResults  *prometheus.CounterVec // endpoint, result
	ShadowDiffs    *prometheus.CounterVec // endpoint, category, kind
	ShadowDropped  *prometheus.CounterVec // endpoint
	ParityResults  *prometheus.CounterVec // endpoint, result (source="serve-parity")
	ParityDiffs    *prometheus.CounterVec // endpoint, category, kind (source="serve-parity")
	ParityResponse *prometheus.CounterVec // endpoint, result (source="serve-parity")
	// ServeParity counts the serve-side parity sampler's replays by outcome (feed_go_serve_parity_total:
	// endpoint, outcome: ServeParityOutcomes).
	ServeParity *prometheus.CounterVec
	// ServeParitySigned counts the signed key replays among them (feed_go_serve_parity_signed_total:
	// endpoint, outcome), so a soak can show API-key callers were replayed and compared
	// (FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS). Every signed replay is in ServeParity too. Seeded on
	// nothing while model-versions is not in ParityEndpoints (its Node implementation is deleted).
	ServeParitySigned *prometheus.CounterVec

	// ShadowViewer counts the body comparison results of the endpoints whose answer reports a viewer
	// class (model-associated: modelfeed.ViewerClasses; the tRPC feeds: FeedViewerClasses), so a serve
	// gate can require samples per class (endpoint, viewer, result: ShadowResults' values). Seeded for
	// each class's match result.
	ShadowViewer *prometheus.CounterVec
	// SSRShadowResults, SSRShadowDiffs, SSRShadowResponse and SSRShadowViewer are the same four
	// comparisons for the shadow samples the Node app posts of its page prefetches
	// (ShadowRequest.Source ShadowSourceSSR: feed_go_ssr_shadow_compare_total,
	// feed_go_ssr_shadow_field_diffs_total, feed_go_ssr_shadow_response_total,
	// feed_go_ssr_shadow_compare_viewer_total). Families of their own, so every series of the shadow
	// families, and every sum over them (the recorded parity ratios, the canary gates), counts the
	// /api/trpc samples alone, as before page prefetches were sampled. Created on first use.
	SSRShadowResults  *prometheus.CounterVec // endpoint, result
	SSRShadowDiffs    *prometheus.CounterVec // endpoint, category, kind
	SSRShadowResponse *prometheus.CounterVec // endpoint, result
	SSRShadowViewer   *prometheus.CounterVec // endpoint, viewer, result

	// ShadowResponse counts the header comparison of each compared sample, beside the body's
	// ShadowResults (endpoint, result: match|mismatch|uncompared).
	ShadowResponse *prometheus.CounterVec

	// ShadowResponseViewer is ShadowResponse's match and mismatch per viewer class, for the tRPC feeds
	// (FeedViewerEndpoints; endpoint, viewer: FeedViewerClasses, result). Seeded for every class and
	// result.
	ShadowResponseViewer *prometheus.CounterVec

	// Per-phase cost of a shadow sample (DESIGN.md §10). Phases: decode (read + parse the posted
	// sample, Node's envelope included), compute (the answer serving would produce), compare
	// (shadow.Compare + Classify). Labels: endpoint, phase, outcome.
	ShadowPhase     *prometheus.HistogramVec // wall time, every sample
	ShadowPhaseCPU  *prometheus.CounterVec   // process CPU over the phase, solo phases only
	ShadowPhaseSolo *prometheus.CounterVec   // phases counted in ShadowPhaseCPU
	// Wall time of the phases counted in ShadowPhaseCPU: against ShadowPhase's mean it shows whether
	// the solo phases are shorter than the rest (the length bias, DESIGN.md §10.1).
	ShadowPhaseSoloWall *prometheus.CounterVec

	// The Go-first probe (probe.go, DESIGN.md "Go-first probe").
	GoFirst        *prometheus.CounterVec // endpoint, result: would_serve | would_miss | raced | unsupported | error; viewer: GoFirstViewers
	GoFirstMiss    *prometheus.CounterVec // endpoint, cache: probes in which that cache missed an id
	GoFirstDropped *prometheus.CounterVec // endpoint: probes dropped (queue full, shutting down)
	GoFirstRaced   *prometheus.CounterVec // endpoint, cache: probes in which that cache had a raced entry
	// The cost gate: database queries a Go-first serve would make for the misses Go answers itself,
	// by cache, and the pages they were counted over (served probes only).
	GoFirstDBReads *prometheus.CounterVec // endpoint, cache
	GoFirstPages   *prometheus.CounterVec // endpoint
	// Seconds from the Node request's start to the probe's first cache read.
	GoFirstCheckLag *prometheus.HistogramVec // endpoint

	// Panics counts recovered panics by where (serve | shadow | probe | serve-parity | eval-capture). Not per endpoint.
	Panics *prometheus.CounterVec
	// RevocationDegraded counts session revocation reads that failed, by the verdict then given from the
	// markers already read (verdict: deny_cached | allow_unknown).
	RevocationDegraded *prometheus.CounterVec
	// JWKSRefresh counts periodic JWKS refreshes by result (ok | error).
	JWKSRefresh *prometheus.CounterVec
	// JWKSStale counts the times the key set was dropped for being older than its maximum staleness.
	JWKSStale prometheus.Counter
	// SessionCookieSlot counts resolved sessions by the cookie slot they were read from (auth.CookieSlot).
	SessionCookieSlot *prometheus.CounterVec
	// DevalueWrites counts the answers a public tRPC route computed and wrote, by write format
	// (endpoint, result: devalue | superjson_fallback | superjson). superjson_fallback is a request
	// that would have been devalue whose value devalue refused (computed.encode), so it was written as
	// superjson: the app's devalueFallbackObserver case, also logged once per answer.
	DevalueWrites *prometheus.CounterVec
	// FallbackProxyErrors counts fallback requests the proxy answered 502 because the Node app failed
	// before a response started, by reason (upstream | canceled). A failure mid-body aborts the
	// response with http.ErrAbortHandler and is not counted. Not per endpoint.
	FallbackProxyErrors *prometheus.CounterVec
	// ServeInFlight is the public requests computing now, each holding a serve slot (at most
	// Server.MaxInFlight across every public route; one past it is the `bulkhead` fallback), by the
	// feed_endpoint of the route holding it: one gauge per served endpoint, resolved here so the serve
	// path does no label lookup.
	ServeInFlight map[string]prometheus.Gauge
	// Errors counts every compute and proxy error (feed_go_errors_total: endpoint, mode, class), the
	// ones whose log line the limiter drops included. Labels are closed sets: Endpoints (+
	// EndpointUnknown), ErrorModes, fallback.ErrorClasses.
	Errors *prometheus.CounterVec
	// CacheMisses counts the per-entity cache misses hydration computed (cache, result: computed |
	// error), per missed id. Not per endpoint: hydration is shared by both.
	CacheMisses *prometheus.CounterVec
	// PersonalLeadMiss counts the personal-lead cases answered as Node answers them
	// (feed_go_personal_lead_miss_total: feed_endpoint model-getall, case, modelfeed.PersonalLeadMissCases),
	// seeded.
	PersonalLeadMiss *prometheus.CounterVec
	// PersonalLeadCompute times page 1's personal-lead computes (feed_go_personal_lead_compute_seconds:
	// feed_endpoint model-getall, outcome, modelfeed.PersonalLeadComputeOutcomes), seeded.
	PersonalLeadCompute *prometheus.HistogramVec
	// PersonalLeadTimeout counts the computes that passed their 150ms budget
	// (feed_go_personal_lead_timeout_total: feed_endpoint model-getall), seeded.
	PersonalLeadTimeout *prometheus.CounterVec
	// MultiBaseMerge times model.getAll's multi-pick Hot pages by shape-5 outcome and legs label
	// (feed_go_multi_base_merge_seconds: modelfeed.MultiBaseMergeOutcomes x modelfeed.MultiBaseMergeLegs,
	// or n/a before legs are known; skips observe 0), seeded with the reachable pairs.
	MultiBaseMerge *prometheus.HistogramVec
	// HiddenPrefsFill counts the hidden-preferences fields read from the database on a hash miss
	// (feed_go_hidden_prefs_fill_total: feed_endpoint hidden-prefs, field, outcome; hiddenprefs.Fields x hiddenprefs.FillOutcomes;
	// and the remix-gallery routes' fills, remixPrefsFillFields), seeded. HiddenPrefsFillDuration times each
	// request's fill reads (feed_go_hidden_prefs_fill_seconds: feed_endpoint, outcome filled | failed), seeded.
	HiddenPrefsFill         *prometheus.CounterVec
	HiddenPrefsFillDuration *prometheus.HistogramVec
	// UserCreatorFill counts user.getCreator's database lookups (feed_go_user_creator_fill_total:
	// feed_endpoint user-creator, lookup cache_miss | username, outcome; usercreator.FillOutcomes for a
	// filled miss, usercreator.FillLatencyOutcomes for a username), seeded. UserCreatorFillDuration
	// times each lookup's two statements (feed_go_user_creator_fill_seconds: feed_endpoint user-creator,
	// lookup, outcome filled | not_found | failed), seeded.
	UserCreatorFill         *prometheus.CounterVec
	UserCreatorFillDuration *prometheus.HistogramVec
	// CacheWrites counts the cache writes of write-back (feed_go_cache_writes_total: cache, result:
	// written | nx_lost | error), per key. Seeded only for the written-back caches (SeedCacheWrites).
	CacheWrites *prometheus.CounterVec
	// BearerLastUsed counts the due API-key lastUsedAt writes (feed_go_bearer_last_used_total: result,
	// auth.LastUsedResults) with FEED_GO_BEARER_LAST_USED_WRITE. Not per endpoint: a key is resolved
	// before any endpoint's compute. Seeded only with the switch on (SeedBearerLastUsed).
	BearerLastUsed *prometheus.CounterVec
	// BearerKeyHash counts the principal-cache entries whose key-hash check did not find their own key
	// (feed_go_bearer_key_hash_total: result, auth.KeyHashResults). Seeded at 0 (SeedBearerKeyHash).
	BearerKeyHash *prometheus.CounterVec
	// APIKeyClientSignal counts each public request's API-key client signals
	// (feed_go_api_key_client_signal_total: result, auth.ClientSignalResults) and APIKeyClientSignalReports
	// the reports they made (feed_go_api_key_client_signal_reports_total: signal,
	// auth.ClientSignalReports), with FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL. Seeded only with the switch on
	// (SeedAPIKeyClientSignal).
	APIKeyClientSignal        *prometheus.CounterVec
	APIKeyClientSignalReports *prometheus.CounterVec
	// TRPCCallerLimit counts the caller rate limit's decisions on the public tRPC routes
	// (feed_go_trpc_caller_limit_total: feed_endpoint, mode, outcome; CallerLimitModes,
	// CallerLimitOutcomes). Seeded only when the limit is wired (SeedTRPCCallerLimit).
	TRPCCallerLimit *prometheus.CounterVec
	// APIKeyAuthFailures counts the failed API-key authentications recorded here against a source
	// (feed_go_api_key_auth_failures_total: bucket), APIKeyAuthThrottle the API-key requests from a
	// source in cooldown (feed_go_api_key_auth_throttle_total: mode, bucket) and APIKeyAuthThrottleErrors
	// its failed cache calls and dropped recordings (feed_go_api_key_auth_throttle_errors_total: kind),
	// behind the app's api-key-auth-throttle flag. Seeded only when the throttle is wired
	// (SeedAPIKeyAuthThrottle).
	APIKeyAuthFailures       *prometheus.CounterVec
	APIKeyAuthThrottle       *prometheus.CounterVec
	APIKeyAuthThrottleErrors *prometheus.CounterVec
	// PersonalKeyAuth counts public requests whose personal API key was read here
	// (feed_go_personal_key_auth_total: transport, key_format, route_group, ua_family; every value a
	// fixed set in auth/keytransport.go) and PersonalKeyQueryHLL their daily HyperLogLog adds
	// (feed_go_personal_key_query_hll_total: result, auth.PersonalKeyQueryResults), behind the
	// personal-key-auth-metrics flag. The HyperLogLog results are seeded only when wired
	// (SeedPersonalKeyQueryHLL).
	PersonalKeyAuth     *prometheus.CounterVec
	PersonalKeyQueryHLL *prometheus.CounterVec
	// APIKeySessionHub counts the by-id hub reads of an API key's uncached session user
	// (feed_go_apikey_session_hub_total: result, auth.HubByIDResults) with
	// FEED_GO_APIKEY_SESSION_HUB_FETCH. Not per endpoint: a key is resolved before any endpoint's
	// compute. Seeded only with the switch active (SeedAPIKeySessionHub).
	APIKeySessionHub *prometheus.CounterVec
	// SearchRejected counts the text searches of GET /api/v1/models the search guard did not make
	// (feed_go_search_rejected_total: why = open | busy; v1models.MeiliClient.OnReject). Each is a
	// `v1-models-query` fallback too, which alone would not tell it from the switch being off.
	SearchRejected *prometheus.CounterVec
	// EvalCapture counts the eval capture's taps by outcome (feed_go_eval_capture_total: endpoint,
	// source: evalcapture.Sources, outcome: evalcapture.Outcomes, and evalcapture.OutcomeRefused for
	// corpus-only; evalcapture.go). Seeded per source for the endpoints it captures.
	EvalCapture *prometheus.CounterVec
	// EvalCaptureUnresolved counts the outcome-unresolved captures again, by why the viewer was not
	// resolved (feed_go_eval_capture_unresolved_total: endpoint, source, reason:
	// evalcapture.UnresolvedReasons). Seeded per source that resolves a viewer (not corpus-only).
	EvalCaptureUnresolved *prometheus.CounterVec
	// EvalCaptureRowsDropped counts the eval capture's rows its writers dropped, by table (samples |
	// cases) and chwrite reason (feed_go_eval_capture_rows_dropped_total): a batch ClickHouse refused
	// after its retries included, which feed_go_eval_capture_total (rows queued) cannot see. Not per
	// endpoint: a batch mixes endpoints.
	EvalCaptureRowsDropped *prometheus.CounterVec
	// FeedUnavailable counts the image.getInfinite 503s written here for a failed feed-service call
	// (outcome feed_unavailable), by why the call failed (feed_go_feed_unavailable_total: endpoint,
	// reason, detail; feedUnavailableCause). Not seeded: the series appear with the first failure.
	FeedUnavailable *prometheus.CounterVec
	// FeedRetry counts the second feed-service calls image.getInfinite makes when it answers the app's
	// 503 here (feed.WithFeedRetry), by outcome (feed_go_feed_retry_total: endpoint, outcome, one of
	// feed.RetryOutcomes). Seeded on the infinite route.
	FeedRetry *prometheus.CounterVec
	// HydrateRetry counts the gallery's second hydrates of a feed page the replica first hydrated none
	// of (feed.WithHydrateRetry), by outcome (feed_go_feed_hydrate_retry_total: endpoint, outcome, one
	// of feed.HydrateRetryOutcomes). Seeded on the as-posts route.
	HydrateRetry *prometheus.CounterVec
	// ParityLongRefused counts the FEED_GO_NODE_TIMEOUT_PARITY and FEED_GO_V1_NODE_TIMEOUT_PARITY
	// computations that reached the request budget with every long slot taken
	// (FEED_GO_NODE_PARITY_LONG_IN_FLIGHT) and so ended as the `deadline` fallback, as without the
	// switch (Server.parityLongSlot). Seeded on the four routes they cover.
	ParityLongRefused *prometheus.CounterVec
	// V1ModelsListKey counts the public `GET /api/v1/models` requests carrying an API credential that
	// V1ModelsServeCredential decided, by key class (feed_go_v1_models_list_key_total: endpoint,
	// class: auth.ListKeyClasses), served or handed back alike, so the share Node searches for signed
	// out can be read off the traffic this service receives. Seeded on the list for every class.
	V1ModelsListKey *prometheus.CounterVec
	// V1ImagesQueryToken counts the public `GET /api/v1/images` requests whose `?token=` (no
	// Authorization header) ServeV1ImagesQueryToken read, by class (feed_go_v1_images_query_token_total:
	// endpoint, class: auth.ImagesQueryTokenClasses), served or handed back alike. Seeded on the images
	// route for every class; 0 with the switch off (nothing is read then).
	V1ImagesQueryToken *prometheus.CounterVec
	// V1ImagesMetaViewerUnread counts the signed-in or keyed `GET /api/v1/images?withMeta=true`
	// requests decided on the per-color answer (counted when it is on for the host's color, uncounted
	// when off or unknown) because their per-viewer generationDataRequiresLogin evaluation could not be
	// made (v1MetaViewerUnreadDecision; feed_go_v1_images_meta_viewer_unread_total: endpoint, cause:
	// V1MetaViewerUnreadCauses). Seeded on the images route for every cause.
	V1ImagesMetaViewerUnread *prometheus.CounterVec
	// VotableTagsCache counts how the image-tags cache answered each `tag.getVotableTags` call this
	// service served past its hand-backs (feed_go_votable_tags_cache_total: endpoint votable-tags,
	// outcome: votabletags.CacheOutcomes). `lookup` is a replica lookup not written back. Seeded.
	VotableTagsCache *prometheus.CounterVec
	// CheckNotificationsDegraded counts the parts of a served `user.checkNotifications` answer that
	// degraded to zero on a failure of their own, as Node degrades them
	// (feed_go_check_notifications_degraded_total: endpoint check-notifications, part:
	// checknotifications.Parts). Seeded.
	CheckNotificationsDegraded *prometheus.CounterVec
	// GenerationDataResourcesCache counts how the image-resources cache answered each
	// `image.getGenerationData` call that reached it (feed_go_generation_data_resources_cache_total:
	// endpoint generation-data, outcome: generationdata.CacheOutcomes). `miss` is handed back. Seeded.
	GenerationDataResourcesCache *prometheus.CounterVec
	// GenerationDataOnSite counts the on-site generations `image.getGenerationData` reached the on-site
	// check with (feed_go_generation_data_on_site_total: endpoint generation-data, switch:
	// generationdata.OnSiteSwitchOff|On, outcome: generationdata.OnSiteOutcomes, the route's
	// generation-data-level-prefs-unread, or another hand-back reason past the check). Off, the outcome is
	// what the call would have come to with FEED_GO_GENERATION_DATA_ON_SITE on (no read made for it);
	// on, how it ended. Seeded on both switch states for every outcome.
	GenerationDataOnSite *prometheus.CounterVec
	// CommentSectionEntityOther counts the `commentv3.getSection` requests handed back as
	// comment-entity-other, by the entity type they named (feed_go_comment_section_entity_other_total:
	// endpoint comment-section, entity_type: commentv3.OtherEntityTypes or commentv3.EntityInvalid).
	// Seeded.
	CommentSectionEntityOther *prometheus.CounterVec
	// V1ImagesInputPort counts the public `GET /api/v1/images` ports of the input, method and crawler
	// switches (feed_go_v1_images_input_port_total: endpoint, port: V1ImagesPorts, outcome: answered or
	// handed-back), each only with its switch on. Seeded on the images route for every port and outcome.
	V1ImagesInputPort *prometheus.CounterVec
	// V1ImagesUsernameMiss counts the public `GET /api/v1/images` `username` lookups the replica missed
	// and FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS read on the primary, by outcome
	// (feed_go_v1_images_username_miss_total: endpoint, outcome: feed.UsernameMissOutcomes). Seeded on the
	// images route for every outcome; 0 with the switch off (nothing is read then).
	V1ImagesUsernameMiss *prometheus.CounterVec
	// V1ModelVersionsEtagChecks counts the public model-versions route's `etag` checks on the primary
	// (FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG; feed_go_v1_model_versions_etag_checks_total: endpoint,
	// outcome: v1models.ReplicationCheckOutcomes: ok and timeout are reads, cached the checks a shared
	// read answered, and error is a failed read or a waiter whose request ended while it waited on the
	// shared read). Seeded on the route for every outcome; an `error` or `timeout` answered X-Expires as
	// Node's catch does. A steady count there points to a permission or primary problem; a burst of
	// `error` can also be client cancellations.
	V1ModelVersionsEtagChecks *prometheus.CounterVec
	// V1ImagesKeyPort counts the public `GET /api/v1/images` credential decisions of the key ports
	// (feed_go_v1_images_key_port_total: endpoint, port: V1ImagesKeyPorts, outcome: decided or
	// handed-back), each only with its switch on: key-none (FEED_GO_V1_IMAGES_SERVE_KEY_NONE), key-scope
	// (FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE), oauth-key (FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY). Seeded on the
	// images route for every port and outcome.
	V1ImagesKeyPort *prometheus.CounterVec
	// V1UnknownKey counts the public v1 and site-search requests whose API key the primary has no ApiKey
	// row for (auth.UnknownKey), by outcome (feed_go_v1_unknown_key_total: endpoint, outcome:
	// V1UnknownKeyOutcomes): answered signed out, handed back for a session cookie (v1 only), or handed
	// back with the route's switch off (FEED_GO_V1_ANSWER_UNKNOWN_KEY, FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY).
	// Seeded on the three v1 routes for every outcome, and on site-search for signed-out and off.
	V1UnknownKey *prometheus.CounterVec
	// OAuthAuditWrites counts the external-OAuth scope-usage audit rows image.getInfinite and
	// image.getGenerationData write for the OAuth client calls they answer (FEED_GO_INFINITE_OAUTH_AUDIT_WRITE,
	// FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY), by result (feed_go_oauth_audit_writes_total: endpoint,
	// result: OAuthAuditResults). Seeded on both.
	OAuthAuditWrites *prometheus.CounterVec
	// V1ModelsListSession counts the public `GET /api/v1/models` requests whose session cookie
	// V1ListAnonSessions read, by what the cookie resolved to (feed_go_v1_models_list_session_total:
	// endpoint, class: V1ModelsListSessionClasses), served or handed back alike, so the share a signed-in
	// port would answer can be read off the traffic this service receives. Seeded on the list for every
	// class; 0 with the switch off (nothing is resolved then).
	V1ModelsListSession *prometheus.CounterVec
	// V1ModelsOwnList counts the public `GET /api/v1/models` requests naming an own list (`hidden`,
	// `followed`, `favorites`) whose caller V1ModelsServeOwnList decided (feed_go_v1_models_own_list_total:
	// endpoint, caller: OwnListCallers, outcome: OwnListOutcomes, reason: "" but on handed-back,
	// OwnListHandBackReasons there). Seeded on the list for every caller with each outcome's reasons; 0
	// with the switch off.
	V1ModelsOwnList *prometheus.CounterVec
	// V1ModelsListOwnUsername counts the public `GET /api/v1/models` requests answered for a signed-in
	// viewer whose `username` filter may name themselves (feed_go_v1_models_list_own_username_total:
	// endpoint, outcome: V1ModelsOwnUsernameOutcomes): answered (FEED_GO_V1_MODELS_SERVE_OWN_USERNAME on,
	// the addon tag exclusions left out), unicode (on: a viewer whose username is not ASCII, handed
	// back), off (the switch off: handed back `v1-models-signed-in-own-username`). Seeded on the list.
	V1ModelsListOwnUsername *prometheus.CounterVec
	// TRPCEntry counts requests reaching a public tRPC route by how they entered (TRPCEntryLabel):
	// entry is trpc-go (the ingress path rewrite turned /api/trpc-go/<procedure> into it, so X-Replaced-Path is
	// set) or node-path (the request came on /api/trpc/<procedure> itself: the edge route, signed out,
	// or its cookie twin, signed in); session is cookie when the request names a session cookie
	// (v1models.HasSessionCookie), else none. Counted before anything else runs, served or not.
	TRPCEntry *prometheus.CounterVec
	// MetricsFullWait counts the image.getImagesAsPostsInfinite metrics lookups continued to Node's
	// budget under FEED_GO_AS_POSTS_METRICS_FULL_WAIT (hydrate.MissCompute.MetricsFullWait), by outcome
	// (feed_go_metrics_full_wait_total: feed_endpoint, outcome, one of hydrate.FullWaitOutcomes). Only
	// the as-posts route marks a request for the full wait, so every count is on it; seeded there.
	MetricsFullWait *prometheus.CounterVec
	// TRPCBatch, TRPCBatchCalls, TRPCBatchPartialCalls, TRPCBatchDuration and TRPCBatchSlotWait are the tRPC batch's
	// (trpc_batch.go, FEED_GO_SERVE_TRPC_BATCH): registered and seeded by registerTRPCBatch.
	TRPCBatch             *prometheus.CounterVec
	TRPCBatchCalls        *prometheus.CounterVec
	TRPCBatchPartialCalls *prometheus.CounterVec
	TRPCBatchDuration     *prometheus.HistogramVec
	TRPCBatchSlotWait     *prometheus.CounterVec
}

// ObserveMetricsFullWait is hydrate.MetricsFullWait's Observe: counted on the as-posts route, the
// only one that marks a request for the full wait (Server.AsPostsMetricsFullWait).
func (m *Metrics) ObserveMetricsFullWait(outcome string) {
	m.MetricsFullWait.WithLabelValues(EndpointAsPosts, outcome).Inc()
}

// MetricsHandler is the /metrics handler over g. With openMetrics (on with tracing) it answers a scrape
// that asks for OpenMetrics in that format, the only one that carries the duration histograms'
// trace-id exemplars; any other scrape gets the classic text format either way.
func MetricsHandler(g prometheus.Gatherer, openMetrics bool) http.Handler {
	return promhttp.HandlerFor(g, promhttp.HandlerOpts{EnableOpenMetrics: openMetrics})
}

// ObserveCacheMiss is hydrate.MissCompute's Observe.
func (m *Metrics) ObserveCacheMiss(cache, result string, n int) {
	m.CacheMisses.WithLabelValues(cache, result).Add(float64(n))
}

// ObserveVotableTagsCache is votabletags.Deps.Observe.
func (m *Metrics) ObserveVotableTagsCache(outcome string) {
	m.VotableTagsCache.WithLabelValues(EndpointVotableTags, outcome).Inc()
}

// ObserveCheckNotificationsDegraded is checknotifications.Deps.Observe.
func (m *Metrics) ObserveCheckNotificationsDegraded(part string) {
	m.CheckNotificationsDegraded.WithLabelValues(EndpointCheckNotifications, part).Inc()
}

// ObserveGenerationDataResourcesCache is generationdata.Deps.Observe.
func (m *Metrics) ObserveGenerationDataResourcesCache(outcome string) {
	m.GenerationDataResourcesCache.WithLabelValues(EndpointGenerationData, outcome).Inc()
}

// ObserveGenerationDataOnSite is generationdata.Deps.ObserveOnSite.
func (m *Metrics) ObserveGenerationDataOnSite(switchState, outcome string) {
	m.GenerationDataOnSite.WithLabelValues(EndpointGenerationData, switchState, outcome).Inc()
}

// ObserveHiddenPrefsFill is hiddenprefs.Deps.Observe.
func (m *Metrics) ObserveHiddenPrefsFill(field, outcome string) {
	m.HiddenPrefsFill.WithLabelValues(EndpointHiddenPrefs, field, outcome).Inc()
}

// ObserveHiddenPrefsFillLatency is hiddenprefs.Deps.ObserveFillLatency.
func (m *Metrics) ObserveHiddenPrefsFillLatency(outcome string, took time.Duration) {
	m.HiddenPrefsFillDuration.WithLabelValues(EndpointHiddenPrefs, outcome).Observe(took.Seconds())
}

// HiddenPrefsFillObservers are hiddenprefs.Deps.Observe and ObserveFillLatency for another route's use of
// the fill (the remix gallery's: EndpointRemixCards, EndpointRemixVisibility), counted under its endpoint.
func (m *Metrics) HiddenPrefsFillObservers(endpoint string) (func(field, outcome string), func(outcome string, took time.Duration)) {
	return func(field, outcome string) {
			m.HiddenPrefsFill.WithLabelValues(endpoint, field, outcome).Inc()
		}, func(outcome string, took time.Duration) {
			m.HiddenPrefsFillDuration.WithLabelValues(endpoint, outcome).Observe(took.Seconds())
		}
}

// remixPrefsFillFields are the hidden-preferences fields each remix-gallery route fills (seeded).
var remixPrefsFillFields = map[string][]string{
	EndpointRemixCards:      {hiddenprefs.FieldHiddenUsers, hiddenprefs.FieldBlockedByUsers, hiddenprefs.FieldBlockedUsers},
	EndpointRemixVisibility: {hiddenprefs.FieldBlockedByUsers},
}

// ObserveUserCreatorFill is usercreator.Deps.Observe.
func (m *Metrics) ObserveUserCreatorFill(lookup, outcome string) {
	m.UserCreatorFill.WithLabelValues(EndpointUserCreator, lookup, outcome).Inc()
}

// ObserveUserCreatorFillLatency is usercreator.Deps.ObserveFillLatency.
func (m *Metrics) ObserveUserCreatorFillLatency(lookup, outcome string, took time.Duration) {
	m.UserCreatorFillDuration.WithLabelValues(EndpointUserCreator, lookup, outcome).Observe(took.Seconds())
}

// ObservePersonalLeadMiss is modelfeed.PersonalLeadStore's Observe.
func (m *Metrics) ObservePersonalLeadMiss(miss string) {
	m.PersonalLeadMiss.WithLabelValues(EndpointModelGetAll, miss).Inc()
}

// ObserveMultiBaseMerge is modelfeed.Deps' ObserveMultiBaseMerge.
func (m *Metrics) ObserveMultiBaseMerge(outcome, legs string, took time.Duration) {
	m.MultiBaseMerge.WithLabelValues(EndpointModelGetAll, outcome, legs).Observe(took.Seconds())
}

// ObservePersonalLeadCompute is modelfeed.Deps' ObservePersonalLeadCompute.
func (m *Metrics) ObservePersonalLeadCompute(outcome string, took time.Duration) {
	m.PersonalLeadCompute.WithLabelValues(EndpointModelGetAll, outcome).Observe(took.Seconds())
	if outcome == "timeout" {
		m.PersonalLeadTimeout.WithLabelValues(EndpointModelGetAll).Inc()
	}
}

// ObserveCacheWrite is hydrate.MissCompute's ObserveWrite.
func (m *Metrics) ObserveCacheWrite(cache, result string, n int) {
	m.CacheWrites.WithLabelValues(cache, result).Add(float64(n))
}

// ObserveBearerLastUsed is auth.APIKeys' OnLastUsed.
func (m *Metrics) ObserveBearerLastUsed(result string) {
	m.BearerLastUsed.WithLabelValues(result).Inc()
}

// ObserveBearerKeyHash is auth.APIKeys' OnKeyHash.
func (m *Metrics) ObserveBearerKeyHash(result string) {
	m.BearerKeyHash.WithLabelValues(result).Inc()
}

// ObserveAPIKeyClientSignal is auth.ClientSignals' Observe.
func (m *Metrics) ObserveAPIKeyClientSignal(result string) {
	m.APIKeyClientSignal.WithLabelValues(result).Inc()
}

// ReportAPIKeyClientSignal is auth.ClientSignals' Report.
func (m *Metrics) ReportAPIKeyClientSignal(signal string) {
	m.APIKeyClientSignalReports.WithLabelValues(signal).Inc()
}

// CountAPIKeyAuthFailure is auth.KeyThrottle's Failure.
func (m *Metrics) CountAPIKeyAuthFailure(bucket string) {
	m.APIKeyAuthFailures.WithLabelValues(bucket).Inc()
}

// CountAPIKeyAuthThrottled is auth.KeyThrottle's Throttled.
func (m *Metrics) CountAPIKeyAuthThrottled(mode, bucket string) {
	m.APIKeyAuthThrottle.WithLabelValues(mode, bucket).Inc()
}

// CountAPIKeyAuthThrottleError is auth.KeyThrottle's Error.
func (m *Metrics) CountAPIKeyAuthThrottleError(kind string) {
	m.APIKeyAuthThrottleErrors.WithLabelValues(kind).Inc()
}

// CountTRPCCallerLimit is CallerLimit's Count.
func (m *Metrics) CountTRPCCallerLimit(endpoint, mode, outcome string) {
	m.TRPCCallerLimit.WithLabelValues(endpoint, mode, outcome).Inc()
}

// SeedTRPCCallerLimit creates the caller limit's series for every public tRPC endpoint, so a wired
// process that has decided nothing reads 0 rather than an absent series.
func (m *Metrics) SeedTRPCCallerLimit() {
	for e := range trpcProcedures {
		for _, mode := range CallerLimitModes {
			for _, o := range CallerLimitOutcomes {
				m.TRPCCallerLimit.WithLabelValues(e, mode, o)
			}
		}
	}
}

// SeedAPIKeyAuthThrottle creates the throttle's series, so a wired process that has counted nothing
// reads 0 rather than an absent series.
func (m *Metrics) SeedAPIKeyAuthThrottle() {
	for _, b := range auth.ThrottleBuckets {
		m.APIKeyAuthFailures.WithLabelValues(b)
		for _, mode := range auth.ThrottleModes {
			m.APIKeyAuthThrottle.WithLabelValues(mode, b)
		}
	}
	for _, k := range auth.KeyThrottleErrors {
		m.APIKeyAuthThrottleErrors.WithLabelValues(k)
	}
}

// SeedAPIKeyClientSignal creates both client-signal counters' series, so a process with the switch on
// that has recorded nothing reads 0 rather than an absent series.
func (m *Metrics) SeedAPIKeyClientSignal() {
	for _, r := range auth.ClientSignalResults {
		m.APIKeyClientSignal.WithLabelValues(r)
	}
	for _, s := range auth.ClientSignalReports {
		m.APIKeyClientSignalReports.WithLabelValues(s)
	}
}

// CountPersonalKeyAuth is auth.PersonalKeyAuth's Count.
func (m *Metrics) CountPersonalKeyAuth(l auth.PersonalKeyAuthLabels) {
	m.PersonalKeyAuth.WithLabelValues(l.Transport, l.KeyFormat, l.RouteGroup, l.UAFamily).Inc()
}

// ObservePersonalKeyQueryHLL is auth.PersonalKeyAuth's Observe.
func (m *Metrics) ObservePersonalKeyQueryHLL(result string) {
	m.PersonalKeyQueryHLL.WithLabelValues(result).Inc()
}

// SeedPersonalKeyQueryHLL creates the HyperLogLog result counter's series, so a process with the
// metrics wired that has written nothing reads 0 rather than an absent series.
func (m *Metrics) SeedPersonalKeyQueryHLL() {
	for _, r := range auth.PersonalKeyQueryResults {
		m.PersonalKeyQueryHLL.WithLabelValues(r)
	}
}

// ObserveAPIKeySessionHub is auth.Resolver's OnHubByID.
func (m *Metrics) ObserveAPIKeySessionHub(result string) {
	m.APIKeySessionHub.WithLabelValues(result).Inc()
}

// SeedAPIKeySessionHub creates the by-id hub read counter's series for every result, so a process with
// the read on that has made none reads 0 rather than an absent series.
func (m *Metrics) SeedAPIKeySessionHub() {
	for _, r := range auth.HubByIDResults {
		m.APIKeySessionHub.WithLabelValues(r)
	}
}

// SeedBearerLastUsed creates the lastUsedAt write counter's series for every result, so a process with
// the write on that has made none reads 0 rather than an absent series.
func (m *Metrics) SeedBearerLastUsed() {
	for _, r := range auth.LastUsedResults {
		m.BearerLastUsed.WithLabelValues(r)
	}
}

// SeedBearerKeyHash creates the key-hash check counter's series for every result, so a build that
// checks reads 0 rather than an absent series.
func (m *Metrics) SeedBearerKeyHash() {
	for _, r := range auth.KeyHashResults {
		m.BearerKeyHash.WithLabelValues(r)
	}
}

// SeedCacheWrites creates the write counter's series of caches (the written-back ones) for every
// result, so a write-back cache that has written nothing, or lost no race, reads 0 rather than an
// absent series.
func (m *Metrics) SeedCacheWrites(caches []string) {
	for _, c := range caches {
		for _, r := range hydrate.WriteResults {
			m.CacheWrites.WithLabelValues(c, r)
		}
	}
}

// probeLagBuckets resolve the first tens of milliseconds, where the probe races Node's fills.
var probeLagBuckets = []float64{.001, .0025, .005, .01, .015, .025, .05, .075, .1, .25, .5, 1, 2.5}

// NewMetrics registers the series on reg.
func NewMetrics(reg prometheus.Registerer) *Metrics {
	m := &Metrics{
		Requests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_requests_total",
			Help: "Requests by mode (serve|shadow|ssr) and outcome (served|served_empty|served_cached|fallback|error|region_blocked|feed_unavailable|not_found|fixed_answer; ssr also bad_request).",
		}, []string{EndpointLabel, "mode", "outcome"}),
		Fallbacks: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_fallback_total",
			Help: "Requests this service did not answer itself, by reason.",
		}, []string{EndpointLabel, "mode", "reason"}),
		Duration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "feed_go_request_duration_seconds",
			Help:    "Wall time computing a response (excludes a proxied fallback).",
			Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10},
		}, []string{EndpointLabel, "mode", "outcome"}),
		ShadowViewer: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_shadow_compare_viewer_total",
			Help: "Shadow comparison results by the sample's viewer class (anon, user, owner, moderator), for the endpoints whose answer reports one.",
		}, []string{EndpointLabel, "viewer", "result"}),
		EvalCapture: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_eval_capture_total",
			Help: "Eval capture taps (DESIGN.md §19.6) by source (shadow | serve-parity | serve | corpus-only) and outcome: written (admitted: sample and case rows queued), deduped (sample row queued, not admitted), unresolved (the viewer could not be resolved; nothing captured), invalid (the request built no case), dropped (lost to load or shutdown: a row not queued, a T3 capture with every worker busy), refused (corpus-only: a sample still carrying a credential or Node's answer).",
		}, []string{EndpointLabel, "source", "outcome"}),
		EvalCaptureUnresolved: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_eval_capture_unresolved_total",
			Help: "Eval capture taps whose viewer could not be resolved (feed_go_eval_capture_total outcome unresolved), by reason: bearer-token (an API credential), session-cache-miss, session-cache-cleared, session-id-mismatch, other.",
		}, []string{EndpointLabel, "source", "reason"}),
		EvalCaptureRowsDropped: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_eval_capture_rows_dropped_total",
			Help: "Eval capture rows the ClickHouse writers dropped, by table (samples | cases) and reason (queue_full, marshal, http_4xx, http_5xx, http_other, transport, shutdown).",
		}, []string{"table", "reason"}),
		ServeParity: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_serve_parity_total",
			Help: "Serve-side parity replays (a served answer re-asked of the Node app after the response), by outcome: compared, dropped_queue, skipped_bulkhead, skipped_credential, skipped_closing, upstream_error, upstream_status, timeout, bad_body, node_not_found (remix-gallery-visibility: Node answered NOT_FOUND where Go served).",
		}, []string{EndpointLabel, "outcome"}),
		ServeParitySigned: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_serve_parity_signed_total",
			Help: "The signed API-key replays among feed_go_serve_parity_total (FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS), by the same outcome.",
		}, []string{EndpointLabel, "outcome"}),
		ShadowResponseViewer: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_shadow_response_viewer_total",
			Help: "feed_go_shadow_response_total's match and mismatch by the sample's viewer class (anon, crawler, banned, user, moderator), for the tRPC feed endpoints (Node shadow samples only).",
		}, []string{EndpointLabel, "viewer", "result"}),
		ShadowDropped: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_shadow_dropped_total",
			Help: "Shadow requests dropped because the comparison queue was full.",
		}, []string{EndpointLabel}),
		ShadowPhase: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "feed_go_shadow_phase_seconds",
			Help:    "Wall time per shadow-sample phase (decode|compute|compare), by outcome.",
			Buckets: []float64{.0005, .001, .0025, .005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10},
		}, []string{EndpointLabel, "phase", "outcome"}),
		ShadowPhaseCPU: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_shadow_phase_cpu_seconds_total",
			Help: "Process CPU seconds spent during a shadow-sample phase, counted only when no other shadow sample overlapped it.",
		}, []string{EndpointLabel, "phase", "outcome"}),
		ShadowPhaseSolo: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_shadow_phase_solo_total",
			Help: "Shadow-sample phases counted in feed_go_shadow_phase_cpu_seconds_total (the denominator for CPU per phase).",
		}, []string{EndpointLabel, "phase", "outcome"}),
		ShadowPhaseSoloWall: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_shadow_phase_solo_wall_seconds_total",
			Help: "Wall seconds of the shadow-sample phases counted in feed_go_shadow_phase_cpu_seconds_total.",
		}, []string{EndpointLabel, "phase", "outcome"}),
		GoFirst: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_gofirst_total",
			Help: "Go-first probes by result: would_serve, would_miss (a cache Go falls back on missed), raced (an entry of a cache Go falls back on, filled after the request began), unsupported (another fallback), error; and viewer class (anon, crawler, banned, user, moderator; unknown: the probe ended before its viewer was resolved, or the endpoint reports none).",
		}, []string{EndpointLabel, "result", "viewer"}),
		GoFirstMiss: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_gofirst_miss_total",
			Help: "Go-first probes in which the cache missed at least one id, by cache (whatever the probe's result).",
		}, []string{EndpointLabel, "cache"}),
		GoFirstDropped: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_gofirst_dropped_total",
			Help: "Go-first probes dropped because the probe queue was full or the service was shutting down.",
		}, []string{EndpointLabel}),
		GoFirstRaced: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_gofirst_raced_total",
			Help: "Go-first probes in which the cache held an entry filled at or after the request began (less the skew margin), every cache whatever the probe's result: the probe likely lost the race to Node's fill there.",
		}, []string{EndpointLabel, "cache"}),
		GoFirstDBReads: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_gofirst_db_reads_total",
			Help: "Database queries a Go-first serve would make for the cache misses, and the entries filled after the request began, of the caches Go answers itself (replica path or computed), by cache; served probes (would_serve, raced) only. A lower bound.",
		}, []string{EndpointLabel, "cache"}),
		GoFirstPages: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_gofirst_pages_total",
			Help: "Page hydrations checked by served Go-first probes (would_serve, raced): the denominator of DB reads per page.",
		}, []string{EndpointLabel}),
		GoFirstCheckLag: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "feed_go_gofirst_check_lag_seconds",
			Help:    "Seconds from the start of the sampled Node request to the probe's first page-cache read (the margin over Node's own fills).",
			Buckets: probeLagBuckets,
		}, []string{EndpointLabel}),
		Panics: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_panics_total",
			Help: "Recovered panics, by where they were caught (serve: a public request, answered by the fallback; shadow: a shadow sample, dropped; probe: a Go-first probe, counted as error).",
		}, []string{"where"}),
		RevocationDegraded: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_revocation_degraded_total",
			Help: "Session revocation reads that failed (store slow or down), by verdict: deny_cached (a revocation marker this process had already read applied; signed out) or allow_unknown (no known marker applied; the session was allowed), as the app's session_revocation_degraded_total.",
		}, []string{"verdict"}),
		JWKSRefresh: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_jwks_refresh_total",
			Help: "Periodic JWKS refreshes by result (ok|error); an error keeps the last good key set.",
		}, []string{"result"}),
		CacheMisses: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_cache_miss_total",
			Help: "Per-entity cache miss ids this service computed itself (result=computed) or failed to (result=error, the request falls back), by cache.",
		}, []string{"cache", "result"}),
		PersonalLeadMiss: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_personal_lead_miss_total",
			Help: "model.getAll page 1 personal-lead cases answered as Node answers them: candidates-stale (a stale candidate list served), candidates-missing / candidates-unavailable (no list: no lead, nothing written), hidden-filled (a hidden-preferences field read from the database).",
		}, []string{EndpointLabel, "case"}),
		PersonalLeadCompute: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name: "feed_go_personal_lead_compute_seconds",
			Help: "model.getAll page 1 personal-lead compute wall time (a cached lead is not observed), by outcome: computed (inside the 150ms budget), timeout (the budget passed: no lead), no-candidates, failed (an error, or a read that hands the page back), canceled (the request ended first).",
			// Resolves the 150ms budget: timeouts land just above it.
			Buckets: []float64{.005, .01, .025, .05, .075, .1, .125, .15, .2, .3, .5},
		}, []string{EndpointLabel, "outcome"}),
		MultiBaseMerge: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "feed_go_multi_base_merge_seconds",
			Help:    "model.getAll multi-pick Hot pages by shape-5 outcome: served (the per-base-model merge answered), timeout (its 250ms statement_timeout), error (any other shape-5 error): today's statement answered, or, on a page of a shape-5 scroll, the scroll ended; skipped_no_tx / skipped_flag_off / skipped_cursor / skipped_input / skipped_rare (observed as 0). legs: the distinct base models picked, 2-3 / 4-10 / 11-50, or n/a for the skips decided before them. Shape-5 time only.",
			Buckets: []float64{.005, .01, .025, .05, .1, .15, .2, .25, .3, .5},
		}, []string{EndpointLabel, "outcome", "legs"}),
		PersonalLeadTimeout: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_personal_lead_timeout_total",
			Help: "model.getAll page 1 personal-lead computes that passed their 150ms budget (the page served with no lead, the empty lead cached for 60s).",
		}, []string{EndpointLabel}),
		HiddenPrefsFill: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_hidden_prefs_fill_total",
			Help: "hiddenPreferences.getHidden hash fields read from the database on a miss (FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS), by field and outcome: filled, failed (the read failed: handed back), then with FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK written_back, writeback_skipped (the field's lease was gone: another writer, a write path's delete or a reader touched it; nothing written) or writeback_failed.",
		}, []string{EndpointLabel, "field", "outcome"}),
		HiddenPrefsFillDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "feed_go_hidden_prefs_fill_seconds",
			Help:    "hiddenPreferences.getHidden database fill wall time per request (every missing field, the implicit images last), by outcome: filled or failed.",
			Buckets: []float64{.002, .005, .01, .025, .05, .1, .25, .5, 1},
		}, []string{EndpointLabel, "outcome"}),
		UserCreatorFill: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_user_creator_fill_total",
			Help: "user.getCreator database lookups, by lookup (cache_miss: a missing creator-card entry, FEED_GO_USER_CREATOR_SERVE_CACHE_MISS; username: a username lookup, FEED_GO_USER_CREATOR_SERVE_USERNAME) and outcome: filled, not_found (no creator: handed back), failed (the read failed: handed back), then for a filled miss with the write-back on written_back, writeback_skipped (the lease was held by another fill, or gone: a bust, another writer or a reader touched the entry; nothing written) or writeback_failed.",
		}, []string{EndpointLabel, "lookup", "outcome"}),
		UserCreatorFillDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "feed_go_user_creator_fill_seconds",
			Help:    "user.getCreator database lookup wall time (the user statement, then its stats on the same connection), by lookup (cache_miss, username) and outcome: filled, not_found or failed.",
			Buckets: []float64{.002, .005, .01, .025, .05, .1, .25, .5, 1},
		}, []string{EndpointLabel, "lookup", "outcome"}),
		CacheWrites: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_cache_writes_total",
			Help: "Cache writes of write-back (FEED_GO_CACHE_WRITEBACK), per key, by cache and result: written, nx_lost (a SET NX found the key filled by another writer since the read; nothing written) or error (the write failed). Series exist only for the written-back caches.",
		}, []string{"cache", "result"}),
		BearerLastUsed: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_bearer_last_used_total",
			Help: "Due API-key lastUsedAt writes (FEED_GO_BEARER_LAST_USED_WRITE), by result: written (the row updated), failed (the update failed or matched no row; the hour's claim released), nx_lost (another request, here or in the app, holds the hour's claim: no write) or busy (too many writes in flight: handed back unclaimed, bearer-last-used-busy).",
		}, []string{"result"}),
		BearerKeyHash: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_bearer_key_hash_total",
			Help: "API-key principal-cache entries (read, or just filled) that did not name their own key, by result: mismatch (named another key: handed back, bearer-key-hash-mismatch), missing_accepted (named no key: used as before) or missing_refused (named no key with FEED_GO_BEARER_KEY_HASH_REQUIRED: handed back, bearer-key-hash-missing).",
		}, []string{"result"}),
		APIKeyClientSignal: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_api_key_client_signal_total",
			Help: "Public requests whose personal API key was read here and whose API-key client signals ran (FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL), by result: recorded (each enabled signal's cache-cluster calls answered), error (one failed or passed its deadline), busy (too many in flight: dropped) or no_session (the key's user, read in the background, stands for no session or was not in the session cache: nothing recorded).",
		}, []string{"result"}),
		APIKeyClientSignalReports: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_api_key_client_signal_reports_total",
			Help: "API-key client signal reports this service made (FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL), by signal: multi_account (the app's civitai_api_key_multi_account_client_total: one address presented personal keys of API_KEY_CLIENT_ACCOUNTS_THRESHOLD accounts in a window) or rejected_client (the app's civitai_api_key_used_by_rejected_client_total: a personal key authenticated from an address with API_KEY_REJECTED_CLIENT_THRESHOLD privileged-route refusals in the window). Each window reports once across this service and the app: add the two.",
		}, []string{"signal"}),
		TRPCCallerLimit: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_trpc_caller_limit_total",
			Help: "The signed-in tRPC caller rate limit's decisions on the calls this service answers (FEED_GO_TRPC_CALLER_LIMIT, the app's trpc-caller-rate-limit flag), by feed_endpoint, mode (log | enforce | none: decided before a mode was read) and outcome: counted (under every limit), over (log: over a limit, admitted), limited (enforce: refused with the app's 429, or handed back for the app to refuse when batched), handed_back (a caller this service cannot key: handed to the app uncounted), refunded (counted, then handed back to the app, which counts it: taken back), error (the cache cluster failed or passed its deadline: admitted uncounted; or a background count or refund dropped or failed). The app's civitai_trpc_caller_limited_calls_total counts the calls it decides. UNSAMPLED.",
		}, []string{EndpointLabel, "mode", "outcome"}),
		APIKeyAuthFailures: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_api_key_auth_failures_total",
			Help: "Failed API-key authentications (a key presented that matched no ApiKey row) recorded by this service against a source, by bucket (ip | net), while the api-key-auth-throttle flag is shadow or enforce, for requests with an edge-attested client address that this service answered (a request handed back is counted by the app's civitai_app_api_key_auth_failures_total instead): add the two. UNSAMPLED.",
		}, []string{"bucket"}),
		APIKeyAuthThrottle: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_api_key_auth_throttle_total",
			Help: "Public API-key requests from a source in its failed-authentication cooldown, by mode (shadow: would have been refused; enforce: refused with 429 here, or handed back for the app to refuse) and bucket (ip | net, the more specific when both are throttled). The app's civitai_app_api_key_auth_throttle_total counts the requests it decides; a request decided here and handed back is counted by both. UNSAMPLED.",
		}, []string{"mode", "bucket"}),
		APIKeyAuthThrottleErrors: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_api_key_auth_throttle_errors_total",
			Help: "Failed-API-key throttle calls that failed open, by kind: redis (a cache-cluster call failed or passed its deadline: the request treated as not throttled, or the failure not counted) or busy (too many recordings in flight: the failure dropped).",
		}, []string{"kind"}),
		PersonalKeyAuth: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_personal_key_auth_total",
			Help: "Public requests whose personal (User) API key was read here, once per request, while the personal-key-auth-metrics flag is on: by transport (header | query | other), key_format (legacy32hex | prefixed | other), route_group (download | api_v1 | trpc | other) and ua_family (an allowlist of client families, everything else other). The app's civitai_personal_key_auth_total counts the requests it answers; a request this service reads a key for and then hands back is counted by both.",
		}, []string{"transport", "key_format", "route_group", "ua_family"}),
		PersonalKeyQueryHLL: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_personal_key_query_hll_total",
			Help: "Requests whose personal API key was sent in ?token= and whose key id and user id were added to the day's HyperLogLogs (personal-key-auth-metrics flag), by result: written (both adds answered), error (one failed or passed its deadline) or busy (too many in flight: dropped).",
		}, []string{"result"}),
		APIKeySessionHub: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_apikey_session_hub_total",
			Help: "By-id auth hub reads of an API key's session user the session cache did not hold (FEED_GO_APIKEY_SESSION_HUB_FETCH), by result: user (the hub answered a user, then held to the cached user's checks), no_user (the hub answered 404 or null: the key stands for no session, answered signed out) or unavailable (any other failure: handed back session-hub-by-id-unavailable). A no_user rise with user flat is the signature of a hub answering 404 for users who exist.",
		}, []string{"result"}),
		SearchRejected: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_search_rejected_total",
			Help: "Text searches (GET /api/v1/models `query`) not made, by why: open (the search circuit is open, or its half-open trial is in flight) or busy (the per-process concurrency cap is reached). Each is handed back to the app as a v1-models-query fallback.",
		}, []string{"why"}),
		Errors: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_errors_total",
			Help: "Compute errors (mode serve|shadow|probe) and fallback-proxy errors (mode proxy), by the error's class (fallback.ErrorClasses: deadline, canceled, pg_no_rows, pg_<SQLSTATE class>, redis_nil, timeout, conn_refused, http_5xx, ...). Every error is counted, whether or not its log line was rate-limited.",
		}, []string{EndpointLabel, "mode", "class"}),
		JWKSStale: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "feed_go_jwks_stale_total",
			Help: "Times the JWKS key set was dropped (sessions verify as signed out) because no fetch had succeeded for FEED_GO_JWKS_MAX_STALENESS_MS.",
		}),
		DevalueWrites: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_devalue_write_total",
			Help: "Answers written on a public tRPC route, by format: devalue (TRPC_WRITE_DEVALUE on, a capable web bundle, not edge-cacheable), superjson_fallback (would have been devalue, but devalue refused the value), superjson (every other answer).",
		}, []string{EndpointLabel, "result"}),
		SessionCookieSlot: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_session_cookie_slot_total",
			Help: "Sessions resolved from a session cookie, by the cookie slot they were read from (host | shared).",
		}, []string{"slot"}),
		FeedUnavailable: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_feed_unavailable_total",
			Help: "image.getInfinite 503s written here for a failed feed-service call (outcome feed_unavailable), by the fallback they replace: reason feed-unavailable (the call failed; detail is the error's class: deadline, timeout, conn_refused, conn_reset, dns, net_*, eof, json, other, ...) or feed-status (the feed answered a 5xx; detail is the status). A value outside those sets is other.",
		}, []string{EndpointLabel, "reason", "detail"}),
		TRPCEntry: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_trpc_entry_total",
			Help: "Requests reaching a public tRPC route, by endpoint, entry (trpc-go: rewritten from /api/trpc-go/<procedure>, X-Replaced-Path set; node-path: sent on /api/trpc/<procedure>) and session (cookie: names a session cookie; none). Counted on arrival, whatever the outcome; it sees only the requests the ingress split sends to this service, never the Node share of a weighted route.",
		}, []string{EndpointLabel, "entry", "session"}),
		V1ModelsListKey: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_models_list_key_total",
			Help: "Public GET /api/v1/models requests carrying an API credential (an Authorization header or a token query value) decided with FEED_GO_V1_MODELS_SERVE_CREDENTIAL on, by key class: full (a cached full-scope personal key: handed back), scoped (any other cached key with no write due: answered signed out, unless the query names an own list), miss (no principal-cache entry: handed back), other (no bearer, a provider or service token, a malformed or repeated credential, or a cached entry the app would not answer from the cache: handed back); with FEED_GO_V1_MODELS_SERVE_SIGNED_IN on, a full-scope personal key is full-viewer (its user read: answered as that viewer, or handed back under a v1-models-signed-in-* or v1-models-key-own-list reason), full-no-session (a banned or memorialized user, the moderation account, or with FEED_GO_APIKEY_SESSION_HUB_FETCH a user the auth hub does not know: answered signed out) or full (its user not read here: handed back under its own reason); with FEED_GO_V1_MODELS_SERVE_OAUTH_KEY on, a key the app never caches (an OAuth client's key, an Access token) read from the primary with no write due is uncacheable (answered signed out, unless the query names an own list; off, the same key is other). Counted whatever the outcome.",
		}, []string{EndpointLabel, "class"}),
		V1ImagesQueryToken: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_images_query_token_total",
			Help: "Public GET /api/v1/images requests carrying a token query value and no Authorization header, read with FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN on, by class: full (a cached full-scope personal key: decided as the same key in the header), scoped (any other cached key: decided as the header key), miss (no principal-cache entry and no ApiKey row to fill it from, possibly the webhook token, or a failed read: handed back v1-images-query-token-miss), signed-out (a provider or service token: answered signed out, or handed back v1-images-query-token-cookie with a session cookie), other (several token values, an ambiguous escape, a malformed value, or a cached entry the app would not answer from the cache: handed back). Counted whatever the outcome.",
		}, []string{EndpointLabel, "class"}),
		V1ImagesMetaViewerUnread: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_images_meta_viewer_unread_total",
			Help: "Signed-in or keyed GET /api/v1/images?withMeta=true requests decided on the per-color answer (counted against the images-meta rate limit when the flag is on for the host's color, uncounted when it is off or unknown) because the per-viewer generation-data-requires-login evaluation could not be made, by cause: read-failed (the Flipt read failed, timed out or was backing off after a failure), targeting-doubt (a session targeting property of a type the app's session does not carry).",
		}, []string{EndpointLabel, "cause"}),
		VotableTagsCache: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_votable_tags_cache_total",
			Help: "tag.getVotableTags calls past their hand-backs, by how the image-tags cache answered: hit (an entry with tags), not_found (a notFound marker: no tags, no statement), lookup (no key, a debounce marker, an unreadable value or a failed read: looked up on the replica with Node's own statement and not written back).",
		}, []string{EndpointLabel, "outcome"}),
		CheckNotificationsDegraded: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_check_notifications_degraded_total",
			Help: "user.checkNotifications answers served with one part degraded to zero on a failure of its own, as the app degrades it, by part: notifications (the notification service's count failed after its retry), boxes, prizes, placements, collection-reviews (a replica read failed).",
		}, []string{EndpointLabel, "part"}),
		GenerationDataResourcesCache: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_generation_data_resources_cache_total",
			Help: "image.getGenerationData calls that reached the image-resources cache, by how it answered: hit (an entry with resources), not_found (a notFound marker: no resources), lookup (a miss looked up on the replica with FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP, rows or none; nothing written back), miss (no key, a debounce marker, an unreadable value or a failed read, not looked up or its lookup failed: handed back generation-data-resources-miss or generation-data-resources-lookup-failed, Node looks it up and writes it back).",
		}, []string{EndpointLabel, "outcome"}),
		GenerationDataOnSite: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_generation_data_on_site_total",
			Help: "image.getGenerationData calls (public route and SSR prefetch) whose meta is an on-site generation, past every hand-back before the on-site check, by switch (FEED_GO_GENERATION_DATA_ON_SITE: off, the call was handed back generation-data-on-site and outcome is what it would have come to with the switch on, decided with no read of its own; on, outcome is how it ended) and outcome: served, lookup-unread (off only: an image-resources miss the replica lookup would read, not read for this), error (a failed statement), or the hand-back reason reached past the on-site check (generation-data-resources-miss, generation-data-resources-lookup-failed, generation-data-cache-value, generation-data-meta-value, generation-data-value, generation-data-level-prefs-unread). Off, served over all is the share the switch would answer.",
		}, []string{EndpointLabel, "switch", "outcome"}),
		CommentSectionEntityOther: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_comment_section_entity_other_total",
			Help: "commentv3.getSection requests handed back as comment-entity-other (feed_go_fallback_total's reason), by the entity type they named: one of CommentEntityType's members other than image and model, or invalid (any other value). Counted only where the input is parsed: with FEED_GO_SERVE_COMMENT_SECTION on, on a GET whose tRPC envelope decodes.",
		}, []string{EndpointLabel, "entity_type"}),
		V1ImagesInputPort: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_images_input_port_total",
			Help: "Public GET /api/v1/images requests a port switch decided, each counted only with its switch on, by port: input-number, input-username, input-period, input-type, input-ids, tags, date-cursor (FEED_GO_V1_IMAGES_ANSWER_*: the app's 400 written here, answered; a shape the port leaves, handed back under the port's reason), other-methods (FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS: a bodyless PUT, PATCH or DELETE computed as a GET, answered; a body or another method, handed back method-body / method-other), crawlers (FEED_GO_V1_IMAGES_SERVE_CRAWLERS: a crawler user agent's verified-crawler header decided here, answered; crawler-unreadable, handed back). For other-methods and crawlers, answered means computed onward: the page may still hand back for a reason of its own.",
		}, []string{EndpointLabel, "port", "outcome"}),
		V1ImagesUsernameMiss: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_images_username_miss_total",
			Help: "Public GET /api/v1/images username lookups the replica missed, read on the primary with FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS on (as findUserIdByUsername and getAllImagesUncaptured read dbWrite next), by outcome: found (the primary has the user: the page is computed for it), empty (none, on the feed path: the app's empty page, answered), not-found (none, on the legacy path: the app's 404 User not found, answered), failed (the primary read failed: handed back v1-username-miss-failed).",
		}, []string{EndpointLabel, "outcome"}),
		V1ModelVersionsEtagChecks: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_model_versions_etag_checks_total",
			Help: "Public GET /api/v1/model-versions/{id} etag-query checks of the replicas' replay positions on the primary (FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG, checkNotUpToDate's statement), by outcome: ok (this check read the primary, which answered), error (its read failed: no EXECUTE on get_replication_status(), the primary unreachable; or its request ended waiting for the read in flight), timeout (its read got no answer within the check's own 200 ms), cached (no read: the one-second shared read, or the read in flight, answered it). error and timeout are answered with X-Expires, as the app's catch answers a failed check; reads are at most one a second per pod, whatever the request rate.",
		}, []string{EndpointLabel, "outcome"}),
		V1ImagesKeyPort: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_images_key_port_total",
			Help: "Public GET /api/v1/images credential decisions of the key ports, each counted only with its switch on, by port: key-none (FEED_GO_V1_IMAGES_SERVE_KEY_NONE: an Authorization header with no token part, read as no credential), key-scope (FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE: a key holding neither MediaRead nor AIServicesRead, decided under REST_SCOPE_ENFORCE), oauth-key (FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY: a key the app never caches, read from the primary); and outcome: decided (the credential step answered; the page may still hand back for its own reason) or handed-back (the credential step fell back under its own reason).",
		}, []string{EndpointLabel, "port", "outcome"}),
		V1UnknownKey: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_unknown_key_total",
			Help: "Public GET /api/v1/images, /api/v1/models and /api/v1/models/{id} requests, and public POST /api/search/* requests (feed_endpoint site-search), whose API key (Authorization header, or on the v1 routes a token query value) has no ApiKey row on the primary (a principal-cache miss filled with FEED_GO_BEARER_KEY_MISS_FILL that found none), by outcome: signed-out (the route's switch on, FEED_GO_V1_ANSWER_UNKNOWN_KEY or FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY: decided as signed out, as Node answers it), cookie (v1 only, on: a token query value sent with a session cookie, which may be the webhook token: handed back v1-unknown-key-cookie), off (the switch off: handed back under its usual reason). Counted whatever the outcome.",
		}, []string{EndpointLabel, "outcome"}),
		OAuthAuditWrites: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_oauth_audit_writes_total",
			Help: "External-OAuth scope-usage audit rows (block_scope_invocations, source external-oauth) written for the public image.getInfinite and image.getGenerationData calls from an OAuth client's key this service answers (FEED_GO_INFINITE_OAUTH_AUDIT_WRITE, FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY), by result: written, failed (the insert failed: logged, the answer unchanged), busy (too many inserts running: not written).",
		}, []string{EndpointLabel, "result"}),
		V1ModelsListSession: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_models_list_session_total",
			Help: "Public GET /api/v1/models requests carrying a session cookie and no API credential, read with FEED_GO_V1_MODELS_SERVE_SESSION_ANON on, by what the cookie resolved to: unresolved (nobody: a token that does not verify, a revoked one, the moderation account's, a memorialized account's, or no cookie under the host's names: answered signed out), resolved (a user, FEED_GO_V1_MODELS_SERVE_SIGNED_IN off: handed back v1-models-session), banned (a banned user: handed back v1-models-session-banned, the app answers 403), error (the resolve fell back, e.g. a session-cache miss: handed back under its own reason), signed-in (a user, with FEED_GO_V1_MODELS_SERVE_SIGNED_IN on: answered as that viewer, or handed back under a v1-models-signed-in-* reason; resolved is then never counted). Counted whatever the outcome.",
		}, []string{EndpointLabel, "class"}),
		V1ModelsOwnList: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_models_own_list_total",
			Help: "Public GET /api/v1/models requests naming the caller's own hidden, followed or favorites list, decided with FEED_GO_V1_MODELS_SERVE_OWN_LIST on, by caller (session: a session cookie's user; full-key: a full-scope personal key's user; scoped-key: any other cached key) and outcome: answered (answered here for that caller), unauthorized (the app's 401, answered here: a key with no session for the list, or no CollectionsRead under REST_SCOPE_ENFORCE=enforce), fixed (another answer the app gives the request alone: a 400 or 429), favorites-missing (a favorites request whose bookmark collections the app creates first: handed back), handed-back (any other reason), and reason: on handed-back, the request's fallback reason (feed_go_fallback_total's) when it is one the list route knows, error for a failure that is no fallback, other for any other reason; empty on every other outcome. A moderator's session or full key is handed back before its caller is decided, and not counted here.",
		}, []string{EndpointLabel, "caller", "outcome", "reason"}),
		V1ModelsListOwnUsername: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_v1_models_list_own_username_total",
			Help: "Public GET /api/v1/models requests for a signed-in viewer (FEED_GO_V1_MODELS_SERVE_SIGNED_IN) whose username filter may name the viewer, by outcome: answered (FEED_GO_V1_MODELS_SERVE_OWN_USERNAME on: answered with the browsing-settings addon tag exclusions left out, as Node's own scope leaves them), off (the switch off: handed back v1-models-signed-in-own-username). Counted whatever the outcome.",
		}, []string{EndpointLabel, "outcome"}),
		ParityLongRefused: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_parity_long_refused_total",
			Help: "FEED_GO_NODE_TIMEOUT_PARITY (image.getInfinite, model.getAll) and FEED_GO_V1_NODE_TIMEOUT_PARITY (GET /api/v1/models, GET /api/v1/images) computations that reached the request budget with every long slot of the pod taken (FEED_GO_NODE_PARITY_LONG_IN_FLIGHT), and so ended as the deadline fallback, as without the switch.",
		}, []string{EndpointLabel}),
		FeedRetry: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_feed_retry_total",
			Help: "image.getInfinite feed-service calls that failed as the app's 503 with FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE on, by what became of the one retry: recovered (the second call answered 200), failed (it failed again: the 503), other (another answer, handled as before), handed_back (too little of the request budget left for a whole call: handed back, the app's call is the retry), short_recovered (less than a whole call left, so a short second call was made with the time left under FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME, and it answered 200), short_handed_back (that short call failed too: handed back as before).",
		}, []string{EndpointLabel, "outcome"}),
		HydrateRetry: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_feed_hydrate_retry_total",
			Help: "image.getImagesAsPostsInfinite feed pages whose ids the replica hydrated none of, read once more after a pause with FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY on, by outcome: rescued (the second read found rows: replica lag), still_empty (it found none either: the empty page with the feed's cursor, as Node answers), error (the second read failed or the request ended), skipped (no retry: the request already spent its one, or its deadline left too little; handed back as feed-hydrate-empty).",
		}, []string{EndpointLabel, "outcome"}),
		MetricsFullWait: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_metrics_full_wait_total",
			Help: "image.getImagesAsPostsInfinite metrics lookups whose wait on another process's populate lock ran out and was continued to Node's 3 s budget (FEED_GO_AS_POSTS_METRICS_FULL_WAIT), by outcome: filled (every hash landed in time: counts), unknown (one still absent at the budget: those images statsUnknown, as Node answers), busy (FEED_GO_METRICS_FULL_WAIT_MAX waits already held: fell back metrics-full-wait-busy), failed (a re-read failed or the request ended: fell back).",
		}, []string{EndpointLabel, "outcome"}),
		FallbackProxyErrors: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "feed_go_fallback_proxy_errors_total",
			Help: "Fallback requests the proxy answered 502 because the Node app failed before a response started, by reason (upstream: unreachable or connection broken; canceled: the client left first). A failure mid-body aborts the response (http.ErrAbortHandler) and is not counted.",
		}, []string{"reason"}),
	}
	serveInFlight := prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "feed_go_serve_in_flight",
		Help: "Public requests computing now, by the route holding the serve slot; the slots are shared by every public route, and at FEED_GO_MAX_IN_FLIGHT the next one is not computed but proxied to the Node app (feed_go_fallback_total{reason=\"bulkhead\"}).",
	}, []string{EndpointLabel})
	// A pod that never shed reads 0 rather than an absent series, on each served endpoint.
	m.ServeInFlight = map[string]prometheus.Gauge{}
	for _, e := range ServedEndpoints {
		m.ServeInFlight[e] = serveInFlight.WithLabelValues(e)
		m.Fallbacks.WithLabelValues(e, "serve", "bulkhead")
	}
	// The SSR-only endpoints take their slot from the same pool (computeInSlot reads this map).
	for _, e := range SSROnlyEndpoints {
		m.ServeInFlight[e] = serveInFlight.WithLabelValues(e)
	}
	// One family per comparison, with `source` (SourceLabel) last so the curried vectors keep the
	// label order every caller uses.
	shadowResults := prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_shadow_compare_total",
		Help: "Body comparisons by result (match, match_empty, match_cached, fields, order, membership, unsupported, deadline, go_error, bad_request) and source (shadow: a Node sample; serve-parity: a served answer re-asked of the Node app).",
	}, []string{EndpointLabel, "result", SourceLabel})
	shadowDiffs := prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_shadow_field_diffs_total",
		Help: "Differing paths found by the body and header comparisons, by path category, kind and source (shadow | serve-parity).",
	}, []string{EndpointLabel, "category", "kind", SourceLabel})
	shadowResponse := prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_shadow_response_total",
		Help: "Comparisons of the compared response headers (shadow.ComparedHeaders), by result: match, mismatch (the diffs are in feed_go_shadow_field_diffs_total as header:<name>), uncompared (a REST endpoint, whose port writes no headers yet, or a sample that carried none); and source (shadow | serve-parity). Separate from feed_go_shadow_compare_total, which is the body's.",
	}, []string{EndpointLabel, "result", SourceLabel})
	m.ShadowResults = shadowResults.MustCurryWith(prometheus.Labels{SourceLabel: SourceShadow})
	m.ShadowDiffs = shadowDiffs.MustCurryWith(prometheus.Labels{SourceLabel: SourceShadow})
	m.ShadowResponse = shadowResponse.MustCurryWith(prometheus.Labels{SourceLabel: SourceShadow})
	m.ParityResults = shadowResults.MustCurryWith(prometheus.Labels{SourceLabel: SourceServeParity})
	m.ParityDiffs = shadowDiffs.MustCurryWith(prometheus.Labels{SourceLabel: SourceServeParity})
	m.ParityResponse = shadowResponse.MustCurryWith(prometheus.Labels{SourceLabel: SourceServeParity})
	m.SSRShadowResults = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_ssr_shadow_compare_total",
		Help: "Body comparisons of the shadow samples the Node app posts of its page prefetches (source ssr), by result (feed_go_shadow_compare_total's values). Not in feed_go_shadow_compare_total.",
	}, []string{EndpointLabel, "result"})
	m.SSRShadowDiffs = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_ssr_shadow_field_diffs_total",
		Help: "Differing paths found by the page-prefetch shadow comparisons (source ssr), by path category and kind. Not in feed_go_shadow_field_diffs_total.",
	}, []string{EndpointLabel, "category", "kind"})
	m.SSRShadowResponse = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_ssr_shadow_response_total",
		Help: "Header comparisons of the page-prefetch shadow samples (source ssr; a prefetch has no response headers, so uncompared). Not in feed_go_shadow_response_total.",
	}, []string{EndpointLabel, "result"})
	m.SSRShadowViewer = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "feed_go_ssr_shadow_compare_viewer_total",
		Help: "feed_go_ssr_shadow_compare_total by the sample's viewer class (anon, crawler, banned, user, moderator). Not in feed_go_shadow_compare_viewer_total.",
	}, []string{EndpointLabel, "viewer", "result"})
	reg.MustRegister(m.SSRShadowResults, m.SSRShadowDiffs, m.SSRShadowResponse, m.SSRShadowViewer)
	m.seedOutcomes()
	m.registerTRPCBatch(reg)
	m.seedServeParity()
	m.seedEvalCapture()
	for _, e := range []string{EndpointAsPosts, EndpointModelGetAll, EndpointInfinite} {
		for _, r := range []string{DevalueWriteDevalue, DevalueWriteFallback, DevalueWriteSuperjson} {
			m.DevalueWrites.WithLabelValues(e, r)
		}
	}
	// Seed the dropped counter per endpoint, and the panic and refresh counters, so "none" reads 0
	// rather than an absent series (the shadow results: seedOutcomes).
	for _, e := range ShadowEndpoints {
		m.ShadowDropped.WithLabelValues(e)
		for _, r := range []string{"match", "mismatch", "uncompared"} {
			m.ShadowResponse.WithLabelValues(e, r)
		}
	}
	for _, e := range ProbeEndpoints {
		for _, r := range []string{ProbeWouldServe, ProbeWouldMiss, ProbeRaced, ProbeUnsupported, ProbeError} {
			for _, v := range GoFirstViewers(e) {
				m.GoFirst.WithLabelValues(e, r, v)
			}
		}
		for _, c := range probeCaches() {
			m.GoFirstMiss.WithLabelValues(e, c)
			m.GoFirstRaced.WithLabelValues(e, c)
		}
		m.GoFirstPages.WithLabelValues(e)
		m.GoFirstDropped.WithLabelValues(e)
	}
	for _, w := range []string{"serve", "shadow", "probe", "serve-parity", "eval-capture"} {
		m.Panics.WithLabelValues(w)
	}
	for _, r := range []string{"ok", "error"} {
		m.JWKSRefresh.WithLabelValues(r)
	}
	for _, r := range []string{"upstream", "canceled"} {
		m.FallbackProxyErrors.WithLabelValues(r)
	}
	for _, v := range []string{auth.VerdictDenyCached, auth.VerdictAllowUnknown} {
		m.RevocationDegraded.WithLabelValues(v)
	}
	for _, c := range hydrate.MissCaches {
		for _, r := range []string{"computed", "error"} {
			m.CacheMisses.WithLabelValues(c, r)
		}
	}
	for _, c := range modelfeed.PersonalLeadMissCases {
		m.PersonalLeadMiss.WithLabelValues(EndpointModelGetAll, c)
	}
	for _, o := range modelfeed.PersonalLeadComputeOutcomes {
		m.PersonalLeadCompute.WithLabelValues(EndpointModelGetAll, o)
	}
	m.PersonalLeadTimeout.WithLabelValues(EndpointModelGetAll)
	for _, o := range modelfeed.MultiBaseMergeOutcomes {
		if !modelfeed.MultiBaseMergeWithLegs(o) {
			m.MultiBaseMerge.WithLabelValues(EndpointModelGetAll, o, modelfeed.MultiBaseMergeLegsNone)
			continue
		}
		for _, l := range modelfeed.MultiBaseMergeLegs {
			m.MultiBaseMerge.WithLabelValues(EndpointModelGetAll, o, l)
		}
	}
	for _, f := range hiddenprefs.Fields {
		for _, o := range hiddenprefs.FillOutcomes {
			m.HiddenPrefsFill.WithLabelValues(EndpointHiddenPrefs, f, o)
		}
	}
	for _, o := range []string{hiddenprefs.FillFilled, hiddenprefs.FillFailed} {
		m.HiddenPrefsFillDuration.WithLabelValues(EndpointHiddenPrefs, o)
	}
	for ep, fields := range remixPrefsFillFields {
		for _, f := range fields {
			for _, o := range hiddenprefs.FillOutcomes {
				m.HiddenPrefsFill.WithLabelValues(ep, f, o)
			}
		}
		for _, o := range []string{hiddenprefs.FillFilled, hiddenprefs.FillFailed} {
			m.HiddenPrefsFillDuration.WithLabelValues(ep, o)
		}
	}
	for _, o := range usercreator.FillOutcomes {
		m.UserCreatorFill.WithLabelValues(EndpointUserCreator, usercreator.LookupCacheMiss, o)
	}
	for _, o := range usercreator.FillLatencyOutcomes {
		m.UserCreatorFill.WithLabelValues(EndpointUserCreator, usercreator.LookupUsername, o)
		for _, l := range []string{usercreator.LookupCacheMiss, usercreator.LookupUsername} {
			m.UserCreatorFillDuration.WithLabelValues(EndpointUserCreator, l, o)
		}
	}
	for _, v := range modelfeed.ViewerClasses {
		m.ShadowViewer.WithLabelValues(EndpointAssociated, v, "match")
	}
	for _, e := range FeedViewerEndpoints {
		for _, v := range FeedViewerClasses {
			m.ShadowViewer.WithLabelValues(e, v, "match")
			for _, r := range []string{"match", "mismatch"} {
				m.ShadowResponseViewer.WithLabelValues(e, v, r)
			}
		}
	}
	for _, v := range V1ImagesViewerClasses {
		m.ShadowViewer.WithLabelValues(EndpointV1Images, v, "match")
		for _, r := range []string{"match", "mismatch"} {
			m.ShadowResponseViewer.WithLabelValues(EndpointV1Images, v, r)
		}
	}
	reg.MustRegister(m.ShadowViewer, m.ShadowResponseViewer)
	reg.MustRegister(m.Requests, m.Fallbacks, m.Duration, shadowResults, shadowDiffs, shadowResponse, m.ShadowDropped, m.ServeParity, m.ServeParitySigned, m.EvalCapture, m.EvalCaptureUnresolved, m.EvalCaptureRowsDropped,
		m.ShadowPhase, m.ShadowPhaseCPU, m.ShadowPhaseSolo, m.ShadowPhaseSoloWall,
		m.GoFirst, m.GoFirstMiss, m.GoFirstDropped, m.GoFirstRaced, m.GoFirstDBReads, m.GoFirstPages, m.GoFirstCheckLag,
		m.Panics, m.RevocationDegraded, m.JWKSRefresh, m.JWKSStale, m.FallbackProxyErrors, m.CacheMisses, m.PersonalLeadMiss, m.PersonalLeadCompute, m.PersonalLeadTimeout, m.MultiBaseMerge, m.HiddenPrefsFill, m.HiddenPrefsFillDuration, m.UserCreatorFill, m.UserCreatorFillDuration, m.CacheWrites, m.BearerLastUsed, m.BearerKeyHash, m.APIKeyClientSignal, m.APIKeyClientSignalReports, m.TRPCCallerLimit, m.APIKeyAuthFailures, m.APIKeyAuthThrottle, m.APIKeyAuthThrottleErrors, m.PersonalKeyAuth, m.PersonalKeyQueryHLL, m.APIKeySessionHub, m.Errors, serveInFlight, m.SearchRejected,
		m.SessionCookieSlot, m.DevalueWrites, m.FeedUnavailable, m.FeedRetry, m.HydrateRetry, m.MetricsFullWait, m.ParityLongRefused, m.TRPCEntry, m.V1ModelsListKey, m.V1ModelsListSession, m.V1ImagesQueryToken, m.V1ImagesMetaViewerUnread, m.V1ImagesKeyPort, m.V1ImagesInputPort, m.VotableTagsCache, m.CheckNotificationsDegraded, m.GenerationDataResourcesCache, m.GenerationDataOnSite, m.CommentSectionEntityOther, m.V1ImagesUsernameMiss, m.V1ModelVersionsEtagChecks, m.V1UnknownKey, m.V1ModelsListOwnUsername, m.V1ModelsOwnList, m.OAuthAuditWrites)
	for _, e := range []string{EndpointAsPosts, EndpointModelGetAll, EndpointInfinite, EndpointHomeBlock, EndpointResourceSelect, EndpointRemixCards, EndpointCommentSection, EndpointRemixVisibility, EndpointUserCreator, EndpointActiveSales, EndpointStorylinePosts, EndpointStickerPlacements, EndpointVotableTags, EndpointEngagedModels, EndpointDonationGoal, EndpointPlacementSpace, EndpointCheckNotifications, EndpointGenerationData, EndpointAssociated, EndpointLiveNow, EndpointSiteStatus, EndpointBugLatest, EndpointChatUnreadCount, EndpointDismissedAnnouncements, EndpointStickerCosmetics, EndpointFreeStanding, EndpointSearchHydration, EndpointEntityCollaborators, EndpointAuctions, EndpointFollowedAnnouncements, EndpointContestDetails} {
		for _, entry := range []string{TRPCEntryTRPCGo, TRPCEntryNodePath} {
			for _, sess := range []string{TRPCEntrySessionCookie, TRPCEntrySessionNone} {
				m.TRPCEntry.WithLabelValues(e, entry, sess)
			}
		}
	}
	for _, o := range hydrate.FullWaitOutcomes {
		m.MetricsFullWait.WithLabelValues(EndpointAsPosts, o)
	}
	for _, o := range feed.RetryOutcomes {
		m.FeedRetry.WithLabelValues(EndpointInfinite, o)
	}
	for _, o := range feed.HydrateRetryOutcomes {
		m.HydrateRetry.WithLabelValues(EndpointAsPosts, o)
	}
	for _, e := range []string{EndpointInfinite, EndpointModelGetAll, EndpointV1Models, EndpointV1Images} {
		m.ParityLongRefused.WithLabelValues(e)
	}
	for _, c := range auth.ListKeyClasses {
		m.V1ModelsListKey.WithLabelValues(EndpointV1Models, c)
	}
	for _, c := range auth.ImagesQueryTokenClasses {
		m.V1ImagesQueryToken.WithLabelValues(EndpointV1Images, c)
	}
	for _, c := range V1MetaViewerUnreadCauses {
		m.V1ImagesMetaViewerUnread.WithLabelValues(EndpointV1Images, c)
	}
	for _, p := range V1ImagesPorts() {
		for _, o := range []string{V1ImagesPortAnswered, V1ImagesPortHandedBack} {
			m.V1ImagesInputPort.WithLabelValues(EndpointV1Images, p, o)
		}
	}
	for _, o := range votabletags.CacheOutcomes {
		m.VotableTagsCache.WithLabelValues(EndpointVotableTags, o)
	}
	for _, p := range checknotifications.Parts {
		m.CheckNotificationsDegraded.WithLabelValues(EndpointCheckNotifications, p)
	}
	for _, o := range generationdata.CacheOutcomes {
		m.GenerationDataResourcesCache.WithLabelValues(EndpointGenerationData, o)
	}
	for _, sw := range []string{generationdata.OnSiteSwitchOff, generationdata.OnSiteSwitchOn} {
		for _, o := range append(slices.Clone(generationdata.OnSiteOutcomes), ReasonGenerationDataLevelUnread) {
			m.GenerationDataOnSite.WithLabelValues(EndpointGenerationData, sw, o)
		}
	}
	for _, e := range append(slices.Clone(commentv3.OtherEntityTypes), commentv3.EntityInvalid) {
		m.CommentSectionEntityOther.WithLabelValues(EndpointCommentSection, e)
	}
	for _, o := range feed.UsernameMissOutcomes {
		m.V1ImagesUsernameMiss.WithLabelValues(EndpointV1Images, o)
	}
	for _, o := range v1models.ReplicationCheckOutcomes {
		m.V1ModelVersionsEtagChecks.WithLabelValues(EndpointV1ModelVersions, o)
	}
	for _, p := range V1ImagesKeyPorts {
		for _, o := range []string{V1ImagesKeyPortDecided, V1ImagesKeyPortHandedBack} {
			m.V1ImagesKeyPort.WithLabelValues(EndpointV1Images, p, o)
		}
	}
	for _, e := range []string{EndpointV1Images, EndpointV1Models, EndpointV1ModelsID} {
		for _, o := range V1UnknownKeyOutcomes {
			m.V1UnknownKey.WithLabelValues(e, o)
		}
	}
	for _, r := range OAuthAuditResults {
		m.OAuthAuditWrites.WithLabelValues(EndpointInfinite, r)
		m.OAuthAuditWrites.WithLabelValues(EndpointGenerationData, r)
	}
	// Site search hands back every `?token=` unread, so its unknown key is never a cookie case.
	for _, o := range []string{V1UnknownKeySignedOut, V1UnknownKeyOff} {
		m.V1UnknownKey.WithLabelValues(EndpointSearch, o)
	}
	for _, c := range V1ModelsListSessionClasses {
		m.V1ModelsListSession.WithLabelValues(EndpointV1Models, c)
	}
	handBackReasons := OwnListHandBackReasons()
	for _, c := range OwnListCallers {
		for _, o := range OwnListOutcomes {
			if o != OwnListHandedBack {
				m.V1ModelsOwnList.WithLabelValues(EndpointV1Models, c, o, "")
				continue
			}
			for _, r := range handBackReasons {
				m.V1ModelsOwnList.WithLabelValues(EndpointV1Models, c, o, r)
			}
		}
	}
	for _, o := range V1ModelsOwnUsernameOutcomes {
		m.V1ModelsListOwnUsername.WithLabelValues(EndpointV1Models, o)
	}
	for _, s := range []string{"host", "shared"} {
		m.SessionCookieSlot.WithLabelValues(s)
	}
	for _, why := range []string{v1models.SearchRejectedOpen, v1models.SearchRejectedBusy} {
		m.SearchRejected.WithLabelValues(why)
	}
	return m
}

// ShadowResultValues are the `result` values of feed_go_shadow_compare_total: the classifiers' match,
// fields, order and membership, the trivial and cached matches, and the compare path's own outcomes.
var ShadowResultValues = []string{"match", "match_empty", "match_cached", "fields", "order", "membership", "unsupported", "deadline", "go_error", "bad_request"}

// RequestOutcomes are the `outcome` values of feed_go_requests_total. region_blocked
// (OutcomeRegionBlocked) is the app's 451 written here for a blocked region: neither a served answer
// nor a fallback, so the served-traffic and fallback-rate figures keep their meaning. feed_unavailable
// (OutcomeFeedUnavailable) is, the same way, the app's 503 written here on image.getInfinite for a
// failed feed-service call. not_found (OutcomeNotFound) is, the same way, Node's 404 written here on
// GET /api/v1/models/{id} for a model the statement finds no row for. fixed_answer
// (OutcomeFixedAnswer) is, the same way, a fixed Node response written here without computing an
// answer: one the request alone decides (a 405, a CORS preflight, a 401, a paging 429, a refused feed
// cursor's 400; fixed_answer.go), and on site search the profanity refusal's 422, whose verdict also
// reads the moderators' lists (writeSearchRefusal). training_data_omitted (OutcomeTrainingDataOmitted)
// is a public model answer written here with every Training Data file left out on a rules drift: an
// answer, but not one counted as served, since it is not Node's while Node lists one of those files.
var RequestOutcomes = []string{"served", "served_empty", "served_cached", "fallback", "error", OutcomeRegionBlocked, OutcomeFeedUnavailable, OutcomeNotFound, OutcomeFixedAnswer, OutcomeTrainingDataOmitted}

// computeFallbackReasons are the fallback reasons every compute can end in, whatever its endpoint
// (Server.within: a panic, a gone client, the budget), so feed_go_fallback_total is seeded with them
// for each mode that computes. Serving, the request-determined reasons are seeded too
// (RequestFallbackReasons); every other reason is endpoint-specific and stays lazy.
var computeFallbackReasons = []string{"deadline", "canceled", "panic"}

// keyStateFallbackReasons are, per public route, the hand-back reasons seeded at 0 for mode serve that
// the request alone does not decide (so not RequestFallbackReasons, nor the request-determined class an
// external consumer subtracts): an API key's scope, which is key state, decides them. On
// image.getInfinite, a malformed envelope on the refused-Origin path with a scoped key
// (originKeyEnvelope, FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS), and the same shape on model.getAll
// (FEED_GO_GETALL_SERVE_CREDENTIAL): seeded so the switch's first such hand-back is an increase from 0.
var keyStateFallbackReasons = map[string][]string{
	EndpointInfinite:    {"infinite-key-scope-envelope"},
	EndpointModelGetAll: {"getall-key-scope-envelope"},
}

// viewerStateFallbackReasons are, per public route, the hand-back reasons seeded at 0 for mode serve
// that the session's viewer (signed in, moderator, key user) decides with the input, not the request
// alone: on model.getAll, a `pending` page whose image read the review-hold rule changes
// (modelfeed.ReasonPendingHeld, FEED_GO_GETALL_HANDBACK_PENDING_HELD). Seeded so the switch's first
// such hand-back is an increase from 0.
var viewerStateFallbackReasons = map[string][]string{
	EndpointModelGetAll: {modelfeed.ReasonPendingHeld},
	// model.getAssociatedResourcesCardData: the resolved session is an API key's user, or, with
	// FEED_GO_SERVE_ASSOCIATED_SIGNED_IN off, any session (associated.go).
	EndpointAssociated: {ReasonAssociatedAPIKey, ReasonAssociatedSignedIn},
	// image.getInfinite: the session viewer's own media tab in Newest or Oldest order (infinite.go).
	EndpointInfinite: {feed.ReasonOwnMediaTab},
}

// flagStateFallbackReasons are, per public route, the hand-back reasons seeded at 0 for mode serve
// that generationDataRequiresLogin's state decides with the viewer and the window (gendata.go), not
// the request alone: the flag not read yet or stale (`generation-data-flag`), a viewer Node evaluates as
// its user (`generation-data-viewer`), and on the images route the `images-meta` window's hand-backs
// and imageHotSort's unread evaluation (ReasonV1HotSortFlag, v1hotsort.go). Seeded so the hand-back volume, a pod's first included, reads as an increase from 0.
var flagStateFallbackReasons = map[string][]string{
	EndpointInfinite: {"generation-data-flag", "generation-data-viewer"},
	EndpointV1Images: {"generation-data-flag", "generation-data-viewer", "v1-images-meta-rate-ip",
		"v1-images-meta-rate-limited", "v1-images-meta-rate-unconfigured", ReasonV1HotSortFlag},
}

// RequestFallbackReasons is, per public route, every fallback reason the request alone decides (its
// method, region, user agent, headers, credential form, path, query or input, never a store's state
// or this process's config) that the route's serve path can reach: the series seedOutcomes creates at
// 0 for mode serve. A comparison of fallback rates between a new process and an old one subtracts
// these reasons, as they measure the traffic rather than the port; a reason series born inside the
// window would lose its first event to increase() and bias that comparison against the new process.
//
// Each list holds only the reasons that route's code can produce: the input-<key> and
// v1-models-<key> reasons are the parsers' own key lists, so a key added there is seeded here.
// `bearer-token` is seeded on the REST routes only: on the tRPC routes it means the API keys are not
// configured.
func RequestFallbackReasons() map[string][]string {
	// Every public route: the API request policy (apiRequestPolicy) and a method other than GET.
	policy := []string{"method", "region-blocked", "crawler-user-agent"}
	// The tRPC feed routes' policy (trpcRequestPolicy): with ServeCrawlers on, a crawler request only
	// the app reads exactly.
	trpcPolicy := sortedUnion(policy, []string{"crawler-unreadable"})
	// The tRPC routes resolve a bearer credential (auth.bearerToken, resolveBearer).
	bearer := []string{"bearer-malformed", "bearer-multiple-headers", "bearer-query-token"}
	// The images input (feed.parseInput), on both image procedures.
	imagesInput := []string{
		"input-envelope", "input-invalid", "input-unknown-key", "input-sort", "input-include",
		"input-cursor", "input-tools", "input-techniques",
	}
	// Both REST model routes: preflight's credential check, the conditional request, the host.
	v1 := []string{"bearer-token", "v1-models-conditional", "v1-models-host"}

	asPosts := sortedUnion(trpcPolicy, bearer, imagesInput, []string{"verified-bot", "input-include-no-cosmetics"},
		prefixed("input-", feed.UnsupportedInputKeys()))
	infinite := sortedUnion(trpcPolicy, bearer, imagesInput, []string{
		"input-collectionTagId", "ids-not-int4", "collection-id", "collection-tag-id",
		"infinite-user-zero", "prioritized-cursor", "collection-random-cursor", "collection-random-post-id",
	}, prefixed("input-", feed.InfiniteUnsupportedInputKeys()))
	modelGetAll := sortedUnion(trpcPolicy, bearer, []string{
		"verified-bot", "input-envelope", "input-invalid", "input-unknown-key", "input-ids",
		"model-cursor", "model-sort-recently-added", "model-collection-id", "model-ids", "model-version-ids",
		"input-hidePaid", "input-published-range",
		// The price port's leftovers (FEED_GO_GETALL_SERVE_PRICE on): a value the schema refuses, and a
		// string JS Number may read otherwise (modelfeed.priceBound).
		"input-price-invalid", "input-price-unread",
	}, prefixed("input-", modelfeed.UnsupportedInputKeys()))
	v1Models := sortedUnion(policy, v1, []string{
		"v1-models-session-cookie", "v1-models-etag", "v1-models-query-encoding", "v1-models-authed-only",
		"v1-models-query", "v1-models-limit", "v1-models-input-number", "v1-models-sort",
		"v1-models-input-enum", "v1-models-input-duplicate", "v1-models-input-bool", "v1-models-ids",
		"v1-models-page-limit", "v1-models-cursor",
		// The input ports' narrower reasons (each only with its switch on).
		"v1-models-input-enum-array", "v1-models-ids-number", "v1-models-query-cursor",
		"v1-models-sort-recently-added-query",
		// What the numbers and encoding ports leave handed back (each only with its switch on).
		"v1-models-ids-db-error", "v1-models-query-utf8",
		// A lone empty baseModels with no text query (FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY off).
		"v1-models-base-models-empty",
	}, prefixed("v1-models-", v1models.UnportedFallbackKeys()))
	v1ModelsID := sortedUnion(policy, v1, []string{"v1-models-origin", "v1-models-path", "v1-models-id", "v1-models-id-unread"})
	// The REST images route: preflight's credential check, its serve-only checks, and feed.ParseV1 /
	// feed.ServeV1's request-determined reasons (the query, the shapes not ported, nextPage's host, the
	// paging guard, the cursors). Not `v1-path`: the route's pattern is the images path itself.
	v1Images := sortedUnion(policy, []string{
		"bearer-token", "v1-images-conditional", "v1-images-session-cookie", "input-unknown-key",
		"v1-host", "v1-query-encoding", "v1-input-duplicate", "v1-input-number",
		"v1-input-username", "v1-input-period", "v1-input-type", "v1-input-ids", "v1-input-bool",
		"v1-image-id", "v1-tags", "v1-base-models", "v1-user-zero", "v1-model-only", "v1-sort",
		"v1-with-tags", "v1-cursor", "v1-legacy-cursor", "v1-page-limit",
	})
	// The site-search route (sitesearch.go): its region block (no user-agent check: the path is not
	// bot-aware), the method, the credential form, the path, the etag query, the body, the indexes, the
	// address the rate limit keys on, and the profanity refusal civitai.com applies to any text; with
	// FEED_GO_SEARCH_ANSWER_METHOD on, the method hand-backs it cannot answer (searchMethod).
	search := sortedUnion([]string{
		"method", "region-blocked", "bearer-token", "search-path", "search-etag", "search-content-type",
		"search-body-size", "search-input", "search-input-invalid", "search-input-duplicate",
		"input-unknown-key", "search-index", "search-rate-limit-ip", "search-profanity",
		"search-method-method", "search-method-path", "search-method-body", "search-method-conditional",
	})
	// homeBlock.getHomeBlock (homeblock.go): the tRPC policy, the bearer forms, the verified-crawler
	// header, and the input's envelope, schema and stripped keys (homeblock.ParseInput).
	homeBlock := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// placement.getRemixGalleryCardSummaries (remixgallery.go): the same set (remixgallery.ParseCardsInput).
	remixCards := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// placement.getRemixGalleryVisibility (remixvisibility.go): the same set (remixgallery.ParseVisibilityInput).
	remixVisibility := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// model.getResourceSelect (resourceselect.go): the same set (resourceselect.Parse).
	resourceSelect := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// commentv3.getSection (commentv3.go): the same set (commentv3.ParseInput).
	commentSection := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// user.getCreator (usercreator.go): the same set (usercreator.ParseLookup).
	userCreator := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// model.getActiveSales (activesales.go): the same set (activesales.ParseInput).
	activeSales := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// storyline.getForPosts (storylineposts.go): the same set (storylineposts.ParseInput).
	storylinePosts := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// placement.getStickerPlacementsAndCounts (stickerplacements.go): the same set
	// (stickerplacements.ParseInput).
	stickerPlacements := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// tag.getVotableTags (votabletags.go): the same set (votabletags.ParseInput).
	votableTags := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// user.getEngagedModelsByIds (engagedmodels.go): the same set (engagedmodels.ParseInput).
	engagedModels := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// modelVersion.donationGoal (donationgoal.go): the same set (donationgoal.ParseInput).
	donationGoal := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// placement.getSpace (placementspace.go): the same set (placementspace.ParseInput).
	placementSpace := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// user.checkNotifications (checknotifications.go): no input to refuse, so no input-invalid or
	// input-unknown-key; a batch or an envelope the app reads differently is input-envelope.
	checkNotifications := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope"})
	// image.getGenerationData (generationdata.go): the same set (generationdata.ParseInput).
	generationData := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// model.getAssociatedResourcesCardData (associated.go): the same set (modelfeed.ParseAssociated).
	// Its viewer hand-backs (an API key's user, a session) are viewer state: viewerStateFallbackReasons.
	associated := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// system.getLiveNow and system.getSiteStatus (sitechrome.go): as user.checkNotifications, no input to
	// refuse.
	siteChrome := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope"})
	// bug.getLatest (sitechrome.go): the same, plus a `domain` outside the enum (input-invalid).
	bugLatest := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid"})
	// chat.getUnreadCount (sitechrome.go): no input to refuse, as user.checkNotifications.
	chatUnreadCount := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope"})
	// announcement.getDismissedAnnouncements (sitechrome.go): as bug.getLatest, a `domain` outside the
	// enum is input-invalid and other keys are stripped.
	dismissedAnnouncements := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid"})
	// cosmetic.getSticker (stickercosmetics.go): the input set (stickercosmetics.ParseInput).
	stickerCosmetics := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// placement.getFreeStanding (freestanding.go): placement.getSpace's input set (placementspace.ParseInput).
	freeStanding := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// user.getSearchHydration (searchhydration.go): the input set (searchhydration.ParseInput).
	searchHydration := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// entityCollaborator.get (signedinreads.go): the input set (entitycollaborators.ParseInput).
	entityCollaborators := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// auction.getAll (signedinreads.go): no input to refuse, as chat.getUnreadCount.
	auctionsAll := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope"})
	// announcement.getFollowedAnnouncements (emptyreads.go): the input set (followedannouncements.ParseInput).
	followedAnnouncements := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	// image.getContestCollectionDetails (emptyreads.go): the input set (contestdetails.ParseInput).
	contestDetails := sortedUnion(trpcPolicy, bearer, []string{"verified-bot", "input-envelope", "input-invalid", "input-unknown-key"})
	return map[string][]string{
		EndpointAsPosts:                asPosts,
		EndpointInfinite:               infinite,
		EndpointModelGetAll:            modelGetAll,
		EndpointV1Models:               v1Models,
		EndpointV1ModelsID:             v1ModelsID,
		EndpointV1ModelVersions:        sortedUnion(V1ModelVersionsRequestReasons),
		EndpointV1Images:               v1Images,
		EndpointSearch:                 search,
		EndpointHomeBlock:              homeBlock,
		EndpointResourceSelect:         resourceSelect,
		EndpointRemixCards:             remixCards,
		EndpointCommentSection:         commentSection,
		EndpointRemixVisibility:        remixVisibility,
		EndpointUserCreator:            userCreator,
		EndpointActiveSales:            activeSales,
		EndpointStorylinePosts:         storylinePosts,
		EndpointStickerPlacements:      stickerPlacements,
		EndpointVotableTags:            votableTags,
		EndpointEngagedModels:          engagedModels,
		EndpointDonationGoal:           donationGoal,
		EndpointPlacementSpace:         placementSpace,
		EndpointCheckNotifications:     checkNotifications,
		EndpointGenerationData:         generationData,
		EndpointAssociated:             associated,
		EndpointLiveNow:                siteChrome,
		EndpointSiteStatus:             siteChrome,
		EndpointBugLatest:              bugLatest,
		EndpointChatUnreadCount:        chatUnreadCount,
		EndpointDismissedAnnouncements: dismissedAnnouncements,
		EndpointStickerCosmetics:       stickerCosmetics,
		EndpointFreeStanding:           freeStanding,
		EndpointSearchHydration:        searchHydration,
		EndpointEntityCollaborators:    entityCollaborators,
		EndpointAuctions:               auctionsAll,
		EndpointFollowedAnnouncements:  followedAnnouncements,
		EndpointContestDetails:         contestDetails,
	}
}

// sortedUnion joins lists into one sorted list without duplicates.
func sortedUnion(lists ...[]string) []string {
	var out []string
	for _, l := range lists {
		out = append(out, l...)
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func prefixed(prefix string, keys []string) []string {
	out := make([]string, len(keys))
	for i, k := range keys {
		out[i] = prefix + k
	}
	return out
}

// cachedEndpoint reports whether endpoint's served_cached / match_cached series are seeded: the
// single-model route only. Its origin response cache is no longer read (DESIGN.md §20.7), so they stay 0.
func cachedEndpoint(e string) bool { return e == EndpointV1ModelsID }

// emptyReachable reports whether endpoint can count a trivial answer (served_empty, match_empty) in
// mode: never on as-posts, site-search, home-block, resource-select, remix-gallery-cards, comment-section, remix-gallery-visibility, user-creator, active-sales, storyline-posts, sticker-placements, votable-tags, engaged-models, donation-goal, placement-space, check-notifications, generation-data, live-now, site-status, bug-latest, chat-unread-count, dismissed-announcements, sticker-cosmetics, free-standing, search-hydration, entity-collaborators, auctions, followed-announcements or contest-details, whose computes do not mark one, and on the single-model route
// only in the shadow, as its trivial answer is the not-found body, which the public route answers as
// not_found (OutcomeNotFound) or falls back on, never as served_empty.
func emptyReachable(endpoint, mode string) bool {
	return endpoint != EndpointAsPosts && endpoint != EndpointSearch && endpoint != EndpointHomeBlock && endpoint != EndpointResourceSelect && endpoint != EndpointRemixCards && endpoint != EndpointCommentSection && endpoint != EndpointRemixVisibility && endpoint != EndpointUserCreator && endpoint != EndpointActiveSales && endpoint != EndpointStorylinePosts && endpoint != EndpointStickerPlacements && endpoint != EndpointVotableTags && endpoint != EndpointEngagedModels && endpoint != EndpointDonationGoal && endpoint != EndpointPlacementSpace && endpoint != EndpointCheckNotifications && endpoint != EndpointGenerationData &&
		endpoint != EndpointLiveNow && endpoint != EndpointSiteStatus && endpoint != EndpointBugLatest && endpoint != EndpointStickerCosmetics &&
		endpoint != EndpointChatUnreadCount && endpoint != EndpointDismissedAnnouncements &&
		endpoint != EndpointFreeStanding && endpoint != EndpointSearchHydration &&
		endpoint != EndpointEntityCollaborators && endpoint != EndpointAuctions &&
		endpoint != EndpointFollowedAnnouncements && endpoint != EndpointContestDetails &&
		endpoint != EndpointV1ModelVersions && (endpoint != EndpointV1ModelsID || mode == "shadow")
}

// outcomeReachable reports whether the mode's path can count outcome for endpoint.
func outcomeReachable(endpoint, mode, outcome string) bool {
	switch outcome {
	case "served_cached":
		return cachedEndpoint(endpoint)
	case "served_empty":
		return emptyReachable(endpoint, mode)
	case OutcomeRegionBlocked:
		// site-search always hands a blocked region back (ServeSearchHTTP).
		return mode == "serve" && endpoint != EndpointSearch
	case OutcomeFeedUnavailable:
		return mode == "serve" && endpoint == EndpointInfinite
	case OutcomeNotFound:
		return mode == "serve" && (endpoint == EndpointV1ModelsID || endpoint == EndpointV1ModelVersions)
	case OutcomeTrainingDataOmitted:
		return mode == "serve" && (endpoint == EndpointV1Models || endpoint == EndpointV1ModelsID || endpoint == EndpointV1ModelVersions)
	case OutcomeFixedAnswer:
		// Every public route (site search's is the profanity refusal, FEED_GO_SEARCH_SERVE_PROFANITY).
		return mode == "serve"
	}
	return true
}

// shadowResultReachable reports whether the compare path can count result for endpoint: match_cached
// needs a cached answer, match_empty a trivial one, and the single-model route's classifier
// (ClassifyV1ModelID) has no order, nor has site-search's (ClassifySearch).
func shadowResultReachable(endpoint, result string) bool {
	switch result {
	case "match_cached":
		return cachedEndpoint(endpoint)
	case "match_empty":
		return emptyReachable(endpoint, "shadow")
	case "order":
		return endpoint != EndpointV1ModelsID && endpoint != EndpointSearch
	}
	return true
}

// seedOutcomes creates, at 0, every request outcome, shadow result and generic fallback series the
// serve, shadow and probe paths can reach, and serving the request-determined fallback reasons
// (RequestFallbackReasons) and the key-state ones (keyStateFallbackReasons), so a new pod's first event is an increase from 0 that
// rate() over its lifetime counts, rather than the creation of a series at 1 that it does not. The
// label values are the closed sets above crossed with the endpoints each path serves; the series are
// the ones those paths create on their own, never more.
func (m *Metrics) seedOutcomes() {
	for _, e := range ServedEndpoints {
		for _, o := range RequestOutcomes {
			if outcomeReachable(e, "serve", o) {
				m.Requests.WithLabelValues(e, "serve", o)
			}
		}
		// An error that is no fallback is counted with reason `error` (serveFallback).
		m.Fallbacks.WithLabelValues(e, "serve", "error")
		for _, r := range computeFallbackReasons {
			m.Fallbacks.WithLabelValues(e, "serve", r)
		}
	}
	for e, reasons := range RequestFallbackReasons() {
		for _, r := range reasons {
			m.Fallbacks.WithLabelValues(e, "serve", r)
		}
	}
	for e, reasons := range keyStateFallbackReasons {
		for _, r := range reasons {
			m.Fallbacks.WithLabelValues(e, "serve", r)
		}
	}
	for e, reasons := range viewerStateFallbackReasons {
		for _, r := range reasons {
			m.Fallbacks.WithLabelValues(e, "serve", r)
		}
	}
	for e, reasons := range flagStateFallbackReasons {
		for _, r := range reasons {
			m.Fallbacks.WithLabelValues(e, "serve", r)
		}
	}
	for _, e := range ShadowEndpoints {
		for _, o := range RequestOutcomes {
			if outcomeReachable(e, "shadow", o) {
				m.Requests.WithLabelValues(e, "shadow", o)
			}
		}
		for _, r := range ShadowResultValues {
			if shadowResultReachable(e, r) {
				m.ShadowResults.WithLabelValues(e, r)
			}
		}
		for _, r := range computeFallbackReasons {
			m.Fallbacks.WithLabelValues(e, "shadow", r)
		}
	}
	for _, e := range ProbeEndpoints {
		for _, r := range computeFallbackReasons {
			m.Fallbacks.WithLabelValues(e, "probe", r)
		}
	}
	for _, r := range AssociatedShadowReasons {
		m.Fallbacks.WithLabelValues(EndpointAssociated, "shadow", r)
	}
}

// AssociatedShadowReasons are the model-associated shadow's hand-backs seeded at 0, so a pod's first
// one is an increase from 0 that rate() counts: the three it hands back in production.
var AssociatedShadowReasons = []string{"verified-bot", "model-assoc-articles", "model-assoc-wildcards"}

// ServedEndpoints are the endpoints with a public route (each takes its serve slot from the one
// shared pool): the three tRPC feed procedures, the two REST model routes, the REST images route, site
// search, homeBlock.getHomeBlock, model.getResourceSelect, placement.getRemixGalleryCardSummaries,
// commentv3.getSection, placement.getRemixGalleryVisibility, user.getCreator, model.getActiveSales,
// storyline.getForPosts, placement.getStickerPlacementsAndCounts, tag.getVotableTags,
// user.getEngagedModelsByIds, modelVersion.donationGoal, placement.getSpace, user.checkNotifications,
// image.getGenerationData, model.getAssociatedResourcesCardData, system.getLiveNow and
// system.getSiteStatus, bug.getLatest, chat.getUnreadCount, announcement.getDismissedAnnouncements,
// cosmetic.getSticker, placement.getFreeStanding, user.getSearchHydration, entityCollaborator.get,
// auction.getAll, announcement.getFollowedAnnouncements and image.getContestCollectionDetails. Not every
// one is in Endpoints: home-block through image.getGenerationData (fifteen), the six page-chrome routes
// and the last six have no shadow, so no shadow series;
// model.getAssociatedResourcesCardData has both.
var ServedEndpoints = []string{EndpointAsPosts, EndpointModelGetAll, EndpointInfinite, EndpointV1Models, EndpointV1ModelsID, EndpointV1ModelVersions, EndpointV1Images, EndpointSearch, EndpointHomeBlock, EndpointResourceSelect, EndpointRemixCards, EndpointCommentSection, EndpointRemixVisibility, EndpointUserCreator, EndpointActiveSales, EndpointStorylinePosts, EndpointStickerPlacements, EndpointVotableTags, EndpointEngagedModels, EndpointDonationGoal, EndpointPlacementSpace, EndpointCheckNotifications, EndpointGenerationData, EndpointAssociated, EndpointLiveNow, EndpointSiteStatus, EndpointBugLatest, EndpointStickerCosmetics, EndpointChatUnreadCount, EndpointDismissedAnnouncements, EndpointFreeStanding, EndpointSearchHydration, EndpointEntityCollaborators, EndpointAuctions, EndpointFollowedAnnouncements, EndpointContestDetails}

// SSROnlyEndpoints are the endpoints answered only on the SSR serve endpoint (ssr_serve.go), with no
// public route: hiddenPreferences.getHidden (DESIGN.md §27). They take a serve slot from the shared pool
// like a public route, so they carry a feed_go_serve_in_flight series, and nothing else here seeds them.
var SSROnlyEndpoints = []string{EndpointHiddenPrefs}

// ErrorModes are the `mode` values of feed_go_errors_total: a compute error on the public route, in a
// shadow sample, in a Go-first probe or on the SSR serve endpoint (ModeSSR), and a fallback-proxy
// error.
var ErrorModes = []string{"serve", "shadow", "probe", "proxy", ModeSSR}

// EndpointUnknown is feed_go_errors_total's feed_endpoint for an error under no known endpoint (a
// proxied path no public route names).
const EndpointUnknown = "unknown"

// ObserveError counts err on feed_go_errors_total by its fallback.Class. A nil err is not counted, a
// mode outside ErrorModes is dropped and an endpoint outside Endpoints and ServedEndpoints is EndpointUnknown, so every
// label comes from a closed set.
func (m *Metrics) ObserveError(endpoint, mode string, err error) {
	if err == nil || !slices.Contains(ErrorModes, mode) {
		return
	}
	if !slices.Contains(Endpoints, endpoint) && !slices.Contains(ServedEndpoints, endpoint) {
		endpoint = EndpointUnknown
	}
	m.Errors.WithLabelValues(endpoint, mode, fallback.Class(err)).Inc()
}
