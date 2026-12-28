// Package config reads the service's environment. Variable names reuse the main app's where the value
// is the same thing (DATABASE_REPLICA_URL, REDIS_URL, AUTH_JWKS_URI, …) so a deployment can be fed
// from the same secret keys.
package config

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"golang.org/x/net/publicsuffix"
)

// Config is the parsed environment.
type Config struct {
	Addr         string // public listener (the tRPC path), e.g. :8080
	InternalAddr string // /metrics, /healthz, /internal/shadow — never exposed publicly

	// DatabaseURL is the replica the Node path reads for this procedure (its `datapacket` read target):
	// DATAPACKET_DATABASE_RO_URL, else DATABASE_REPLICA_URL.
	DatabaseURL string

	RedisURL         string            // cache cluster (REDIS_URL)
	RedisSysURL      string            // system redis (REDIS_SYS_URL): revocation registry, browsing addons
	RedisCluster     bool              // REDIS_URL is a cluster
	CacheKeyPrefix   string            // CACHE_KEY_NAMESPACE + ":" outside production
	ImageQueryCache  bool              // IMAGE_QUERY_CACHING
	AuthIssuer       string            // AUTH_JWT_ISSUER
	AuthJWKSURI      string            // AUTH_JWKS_URI
	AuthRequireIat0  bool              // AUTH_REQUIRE_IAT0
	AuthCookieMode   string            // AUTH_SESSION_COOKIE_MODE: host | shared (default)
	AuthLegacyRead   bool              // AUTH_LEGACY_READ (see LegacyRead): read the shared-slot cookie
	AuthSiteModes    map[string]string // AUTH_SESSION_COOKIE_MODE_BY_SITE: registrable domain -> host | shared
	SysReadTimeout   time.Duration
	FallbackURL      string // FEED_GO_FALLBACK_URL: the Node app, for everything not served here
	Hosts            browsing.HostColors
	HostPrimaries    map[string]string // each color's SERVER_DOMAIN_<COLOR> (unset colors absent)
	RegionRules      []browsing.RegionRule
	RegionBlockRules []browsing.RegionRule
	CreatorPromotion string          // FEED_GO_CREATOR_PROMOTIONS: the `creator-promotions` flag's audience (feed.ParsePromotionAudience)
	LazyPostImages   bool            // FEED_GO_LAZY_POST_IMAGES: mirrors `gallery-lazy-post-images`
	ImageIndexFeed   bool            // FEED_GO_IMAGE_INDEX_FEED: mirrors `image-index-feed`
	FeedServiceURL   string          // FEED_SERVICE_URL: the image feed service (same var as the Node app)
	DecorationEvents map[string]bool // FEED_GO_DECORATION_EVENTS: events whose hats every viewer sees (started, flag base on; DESIGN.md §8)
	ShadowWorkers    int             // FEED_GO_SHADOW_WORKERS: concurrent shadow comparisons
	// ServeParityRate is FEED_GO_SERVE_PARITY_SAMPLE_RATE (default 0 = off): the fraction of served
	// tRPC, public model-route and site-search answers replayed to the Node app and compared
	// (server.ServeParity, DESIGN.md §7.2). Outside
	// [0, 1] or junk reads as 0.
	ServeParityRate float64
	// ServeParityRates is FEED_GO_SERVE_PARITY_ENDPOINT_RATES (default empty): per-endpoint overrides of
	// ServeParityRate, `<feed_endpoint>=<rate>` pairs separated by commas (ParseParityRates). An endpoint
	// named here is replayed at its own rate (0 turns its replays off); every other one at
	// ServeParityRate. A malformed pair refuses startup; an endpoint label the sampler does not replay
	// is refused by the server's wiring (cmd/feed-go).
	ServeParityRates map[string]float64
	// EvalCapture is FEED_GO_EVAL_CAPTURE (default off): the eval capture taps (server.EvalCapture,
	// DESIGN.md §19.6) write sampled requests to the eval store. On, the store's three variables are
	// required (Load refuses to start without them): FEED_GO_EVAL_CLICKHOUSE_URL (an http(s) URL whose
	// path names the database), FEED_GO_EVAL_CLICKHOUSE_USER and FEED_GO_EVAL_CLICKHOUSE_PASSWORD, an
	// INSERT-only login. Read only with EvalCapture on.
	EvalCapture                                                   bool
	EvalClickHouseURL, EvalClickHouseUser, EvalClickHousePassword string
	// EvalCaptureServeRate is FEED_GO_EVAL_CAPTURE_SERVE_RATE (default 0 = off): the fraction of public
	// first-wave requests captured (tap T3). EvalCaptureShadowRate is FEED_GO_EVAL_CAPTURE_SHADOW_RATE
	// (default 0 = unknown): the Node shadow sampler's rate, a shadow capture's weight while the samples
	// do not carry their own. Both [0, 1]; junk reads as 0.
	EvalCaptureServeRate, EvalCaptureShadowRate float64
	// Eval is eval mode (FEED_GO_EVAL_MODE, FEED_GO_EVAL_NOW; LoadEval, DESIGN.md §19.7). Off by default.
	Eval Eval
	// EvalForcedOff is the environment names of the switches eval mode turned off because each needs the
	// primary database or the key-miss fill, which eval mode never opens or wires (Load; evalforce.go).
	// Empty outside eval mode. run() adds V1Models' (ForceEvalOffV1Models) when it logs them.
	EvalForcedOff []string
	// PrioritizedVersionCache is FEED_GO_PRIORITIZED_VERSION_CACHE (default off, as in production):
	// mirrors `use-model-version-cache-for-images`. On, image.getInfinite's prioritizedUserIds requests
	// on the Postgres path fall back (the cache-ordered branch is not ported).
	PrioritizedVersionCache bool
	// The flags model.getAll reads (DESIGN.md §15.3), each defaulting to its production value. Only
	// that state is ported: any of them off makes every model.getAll sample the flag-off-state fallback.
	BaseModelFeedMetrics bool // FEED_GO_BASE_MODEL_FEED_METRICS: mirrors `base-model-feed-metrics`
	ModelImagesSlim      bool // FEED_GO_MODEL_IMAGES_SLIM: mirrors the getAllModelImagesSlim feature
	CoverageNext         bool // FEED_GO_GENERATION_COVERAGE_NEXT: mirrors `generation-coverage-next`
	LoadingOpenToAll     bool // FEED_GO_GENERATION_LOADING_OPEN_TO_ALL: mirrors `generation-loading-open-to-all`
	// ImageLocation is NEXT_PUBLIC_IMAGE_LOCATION (same var as the Node app): the edge URL prefix the
	// REST images endpoint publishes. Unset = that endpoint falls back.
	ImageLocation string
	// Pprof is FEED_GO_PPROF (default off): serve net/http/pprof under /debug/pprof/ on the internal
	// listener only (never the public one).
	Pprof bool
	// HeapDump is FEED_GO_HEAP_DUMP (default off): take one heap profile when the live heap crosses
	// HeapDumpThresholdMiB, at most once an hour, served on the internal listener at
	// /debug/heapdump/latest and logged (internal/heapdump). Off, nothing is started or mounted.
	HeapDump bool
	// HeapDumpThresholdMiB is FEED_GO_HEAP_DUMP_THRESHOLD_MIB (default 250): the live heap, MiB, above
	// which HeapDump takes its profile. With HeapDump on, a set value that is not an integer in
	// [1, 1048576] refuses to start.
	HeapDumpThresholdMiB int
	// ServeModelGetAll is FEED_GO_SERVE_MODEL_GETALL (default off): compute `model.getAll` on the public
	// route (`/api/trpc/model.getAll`). Off, every request there is the `model-getall-off` fallback,
	// proxied to the Node app unchanged.
	ServeModelGetAll bool
	// ServeHomeBlock is FEED_GO_SERVE_HOME_BLOCK (default off): compute `homeBlock.getHomeBlock` on the
	// public route (`/api/trpc/homeBlock.getHomeBlock`; DESIGN.md §21). Off, every request there is the
	// `home-block-off` fallback, proxied to the Node app unchanged.
	ServeHomeBlock bool
	// HomeBlockServeUserCollections is FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS (default off; inert
	// without FEED_GO_SERVE_HOME_BLOCK): a user's own Collection block whose collection every viewer may
	// read is answered from the shared entry (DESIGN.md §21.5). Off, it is the
	// `home-block-collection-audience` hand-back, as before.
	HomeBlockServeUserCollections bool
	// HomeBlockServeCosmeticShop is FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP (default off; inert without
	// FEED_GO_SERVE_HOME_BLOCK): a CosmeticShop block is answered from its section's shared entry
	// unless the entry holds a section that rotates per request (DESIGN.md §21.6). Off, it is the
	// `home-block-cosmetic-shop` hand-back, as before.
	HomeBlockServeCosmeticShop bool
	// RemixGalleryServeCards is FEED_GO_REMIX_GALLERY_SERVE_CARDS (default off): compute
	// `placement.getRemixGalleryCardSummaries` on the public route (DESIGN.md §22). Off, every request
	// there is the `remix-gallery-cards-off` fallback, proxied to the Node app unchanged.
	RemixGalleryServeCards bool
	// RemixGalleryServeVisibility is FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY (default off): compute
	// `placement.getRemixGalleryVisibility` on the public route (DESIGN.md §25). Off, every request there
	// is the `remix-gallery-visibility-off` fallback, proxied to the Node app unchanged; on, the primary
	// pool (DATABASE_URL) is opened for the reads Node sends to the primary.
	RemixGalleryServeVisibility bool
	// V1ModelVersionsServeRegionEtag is FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG (default off): the
	// public `GET /api/v1/model-versions/{id}` route answers a restricted region, an `etag` query and
	// every conditional request as the Node handler does instead of handing them back (DESIGN.md
	// §37.2). On, the primary pool (DATABASE_URL) is opened for the `etag` query's replication-status
	// read (MixedAuthEndpoint's checkNotUpToDate reads the primary). Needs FEED_GO_SERVE_V1_MODEL_VERSIONS
	// (run() refuses it without).
	V1ModelVersionsServeRegionEtag bool
	// RemixGalleryVisibilityReadTier is FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER (default off): read the
	// space owner's cap tier under TierMetadataKey, as Node's getCapTierViaKysely does, instead of handing
	// back an answer the tier would change (`remix-visibility-tier`; DESIGN.md §25).
	RemixGalleryVisibilityReadTier bool
	// RemixGalleryVisibilityServeOwner is FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER (default off): answer
	// the host's owner on the visibility (their listable pending count, the ceiling their gallery accepts;
	// DESIGN.md §25). Off, the owner is the `remix-visibility-owner` fallback.
	RemixGalleryVisibilityServeOwner bool
	// RemixCardsServePrefsMiss is FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS (default off): on the
	// card summaries, a signed-in viewer whose hidden or blocked users the hidden-preferences hash does not
	// hold is answered as Node's getCached answers them, through the hidden-preferences fill and its
	// write-back (internal/hiddenprefs UserIDs; DESIGN.md §22, §27.5), instead of the
	// `remix-gallery-hidden-prefs-miss` hand-back. On without HiddenPrefsFieldMissWriteBack, Load fails: the
	// fill never runs alone (without the write-back nothing refills the hash).
	RemixCardsServePrefsMiss bool
	// RemixVisibilityServePrefsMiss is FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS (default
	// off): RemixCardsServePrefsMiss for the visibility's blocked-by list (DESIGN.md §25), instead of
	// the `remix-visibility-prefs-miss` hand-back. On without HiddenPrefsFieldMissWriteBack, Load fails.
	RemixVisibilityServePrefsMiss bool
	// RemixGalleryHostsWriteBack is FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK (default off): write a
	// looked-up hosts-cache miss back as Node's fetch writes it (DESIGN.md §22.5). Off, a miss is
	// answered from the replica and nothing is written.
	RemixGalleryHostsWriteBack bool
	// ResourceSelectServe is FEED_GO_RESOURCE_SELECT_SERVE (default off): compute
	// `model.getResourceSelect` on the public route (DESIGN.md §23). Off, every request there is the
	// `resource-select-off` fallback, proxied to the Node app unchanged.
	ResourceSelectServe bool
	// ResourceSelectServeOfficialPin is FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN (default off): with
	// ResourceSelectServe on, also serve the default browse's pinned first page, its official models
	// read from Node's 60 s record cache (resourceselect.KeyOfficialPin; a miss is handed back). Off,
	// that page is the `resource-select-official-pin` fallback.
	ResourceSelectServeOfficialPin bool
	// ServeCommentSection is FEED_GO_SERVE_COMMENT_SECTION (default off): compute `commentv3.getSection`
	// on the public route (DESIGN.md §24). Off, every request there is the `comment-section-off`
	// fallback, proxied to the Node app unchanged.
	ServeCommentSection bool
	// CommentSectionServeOwnerView is FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW (default off): with
	// ServeCommentSection on, also answer a viewer's own image or model section (DESIGN.md §24.2). Off,
	// it is the `comment-owner-view` fallback.
	CommentSectionServeOwnerView bool
	// CommentSectionServePost is FEED_GO_COMMENT_SECTION_SERVE_POST (default off): with ServeCommentSection
	// on, also answer a post's section (DESIGN.md §24.3). Off, it is the `comment-entity-other` fallback.
	CommentSectionServePost bool
	// CommentSectionServeArticle is FEED_GO_COMMENT_SECTION_SERVE_ARTICLE (default off): with
	// ServeCommentSection on, also answer an article's section (DESIGN.md §24.3). Off, it is the
	// `comment-entity-other` fallback.
	CommentSectionServeArticle bool
	// ServeUserCreator is FEED_GO_SERVE_USER_CREATOR (default off): compute `user.getCreator` on the
	// public route (DESIGN.md §26). Off, every request there is the `user-creator-off` fallback, proxied
	// to the Node app unchanged.
	ServeUserCreator bool
	// ServeActiveSales is FEED_GO_SERVE_ACTIVE_SALES (default off): compute `model.getActiveSales` on the
	// public route (DESIGN.md §28). Off, every request there is the `active-sales-off` fallback, proxied
	// to the Node app unchanged.
	ServeActiveSales bool
	// ServeStorylinePosts is FEED_GO_SERVE_STORYLINE_POSTS (default off): compute `storyline.getForPosts`
	// on the public route (DESIGN.md §29). Off, every request there is the `storyline-posts-off`
	// fallback, proxied to the Node app unchanged.
	ServeStorylinePosts bool
	// ServeStickerPlacements is FEED_GO_SERVE_STICKER_PLACEMENTS (default off): compute
	// `placement.getStickerPlacementsAndCounts` on the public route (DESIGN.md §30). Off, every request
	// there is the `sticker-placements-off` fallback, proxied to the Node app unchanged.
	ServeStickerPlacements bool
	// ServeVotableTags is FEED_GO_SERVE_VOTABLE_TAGS (default off): compute `tag.getVotableTags` on the
	// public route (DESIGN.md §31). Off, every request there is the `votable-tags-off` fallback, proxied
	// to the Node app unchanged.
	ServeVotableTags bool
	// ServeEngagedModels is FEED_GO_SERVE_ENGAGED_MODELS (default off): compute
	// `user.getEngagedModelsByIds` on the public route (DESIGN.md §33). Off, every request there is the
	// `engaged-models-off` fallback, proxied to the Node app unchanged.
	ServeEngagedModels bool
	// ServeDonationGoal is FEED_GO_SERVE_DONATION_GOAL (default off): compute `modelVersion.donationGoal` on
	// the public route (DESIGN.md §34). Off, every request there is the `donation-goal-off` fallback,
	// proxied to the Node app unchanged.
	ServeDonationGoal bool
	// ServeGenerationData is FEED_GO_SERVE_GENERATION_DATA (default off): compute
	// `image.getGenerationData` on the public route (DESIGN.md §36). Off, every request there is the
	// `generation-data-off` fallback, proxied to the Node app unchanged.
	ServeGenerationData bool
	// GenerationDataServeSSR is FEED_GO_GENERATION_DATA_SERVE_SSR (default off): answer the image page's
	// in-process `image.getGenerationData` prefetch on the internal SSR serve endpoint (DESIGN.md §36.6),
	// apart from the public route's ServeGenerationData. Off, every request there is the
	// `generation-data-ssr-off` hand-back and the page runs Node's resolver.
	GenerationDataServeSSR bool
	// ServeAssociated is FEED_GO_SERVE_ASSOCIATED (default off): compute
	// `model.getAssociatedResourcesCardData` on the public route (DESIGN.md §17). Off, every request
	// there is the `model-associated-off` fallback, proxied to the Node app unchanged; the shadow runs
	// either way.
	ServeAssociated bool
	// ServeAssociatedSignedIn is FEED_GO_SERVE_ASSOCIATED_SIGNED_IN (default off): with ServeAssociated,
	// compute requests with a session too (DESIGN.md §17.5). Off, those are the
	// `model-associated-signed-in` hand-back.
	ServeAssociatedSignedIn bool
	// GenerationDataResourcesLookup is FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP (default off): with
	// ServeGenerationData, look an image-resources miss up on the replica as imageResourcesCache's
	// lookupFn does (hydrate.ImageResourceLookup: only while image-resource-use-write reads off, for a
	// miss Node would write back and an image with no lag flag; nothing written back). It reads that
	// flag from FLIPT_URL; without one every miss stays handed back. Off, every miss is the
	// `generation-data-resources-miss` hand-back, as before.
	GenerationDataResourcesLookup bool
	// GenerationDataComfy is FEED_GO_GENERATION_DATA_COMFY (default off): with ServeGenerationData,
	// answer an image whose meta carries ComfyUI meta (`comfy`) as imageMetaOutput reads it
	// (generationdata.Deps.Comfy). Off, it is the `generation-data-comfy` hand-back, as before.
	GenerationDataComfy bool
	// GenerationDataOnSite is FEED_GO_GENERATION_DATA_ON_SITE (default off): with ServeGenerationData,
	// answer an on-site generation (generationdata.Deps.OnSite) with `onSite: true` and displayKeys left
	// out, which the web client then computes in the browser; every check after the on-site one still
	// hands back where it applies. Off, it is the `generation-data-on-site` hand-back, as before, and
	// feed_go_generation_data_on_site_total{switch="off"} counts what each would have come to on.
	GenerationDataOnSite bool
	// GenerationDataServeMediaCapped is FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED (default off): with
	// ServeGenerationData, answer an image rated outside the domain cap as viewerCanSeeImageMedia and
	// withoutMediaReferences decide it (generationdata.Deps.MediaCapped): a session or a full-scope personal
	// key managing the post's collection keeps the media (one replica read), everyone else gets the meta
	// without its media references. Off, it is the `generation-data-media-capped` hand-back, as before.
	GenerationDataServeMediaCapped bool
	// GenerationDataServeAPIKey is FEED_GO_GENERATION_DATA_SERVE_API_KEY (default off; acts only with
	// ServeGenerationData and FEED_GO_BEARER_AUTH): image.getGenerationData decides an API key as
	// createContext and enforceTokenScope decide it (server.Server.GenerationDataServeAPIKey): a
	// full-scope personal key as the session it reads as, any other key holding MediaRead as its user
	// without the owner's or moderator's view, a key without it the app's 403. Off, every API key is
	// handed back (`generation-data-api-key`, `bearer-scoped-key`), as before.
	GenerationDataServeAPIKey bool
	// GenerationDataServeOAuthKey is FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY (default off; acts only with
	// FEED_GO_GENERATION_DATA_SERVE_API_KEY and FEED_GO_BEARER_KEY_MISS_FILL): on image.getGenerationData,
	// a key the app never caches (an OAuth client's token, an `Access` token) read from its primary row
	// and decided as enforceTokenScope decides it; an admitted OAuth client's token is answered only with
	// the audit pool FEED_GO_INFINITE_OAUTH_AUDIT_WRITE opens (its scope-usage row written after the
	// answer), else handed back `generation-data-oauth-audit`. Off, the `bearer-key-uncacheable` fallback.
	GenerationDataServeOAuthKey bool
	// ServePlacementSpace is FEED_GO_SERVE_PLACEMENT_SPACE (default off): compute `placement.getSpace` on
	// the public route (DESIGN.md §32). Off, every request there is the `placement-space-off` fallback,
	// proxied to the Node app unchanged.
	ServePlacementSpace bool
	// ServeCheckNotifications is FEED_GO_SERVE_CHECK_NOTIFICATIONS (default off): compute
	// `user.checkNotifications` on the public route (DESIGN.md §35). Off, every request there is the
	// `check-notifications-off` fallback, proxied to the Node app unchanged.
	ServeCheckNotifications bool
	// ServeLiveNow is FEED_GO_SERVE_LIVE_NOW (default off): compute `system.getLiveNow` on the public
	// route (DESIGN.md §39). Off, every request there is the `live-now-off` fallback, proxied to the Node
	// app unchanged.
	ServeLiveNow bool
	// ServeSiteStatus is FEED_GO_SERVE_SITE_STATUS (default off): compute `system.getSiteStatus` on the
	// public route (DESIGN.md §39). Off, every request there is the `site-status-off` fallback.
	ServeSiteStatus bool
	// ServeBugLatest is FEED_GO_SERVE_BUG_LATEST (default off): compute `bug.getLatest` on the public route
	// (DESIGN.md §39). Off, every request there is the `bug-latest-off` fallback.
	ServeBugLatest bool
	// ServeChatUnreadCount is FEED_GO_SERVE_CHAT_UNREAD_COUNT (default off): compute `chat.getUnreadCount`
	// on the public route (DESIGN.md §41). Off, every request there is the `chat-unread-count-off`
	// fallback.
	ServeChatUnreadCount bool
	// ServeDismissedAnnouncements is FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS (default off): compute
	// `announcement.getDismissedAnnouncements` on the public route (DESIGN.md §41). Off, every request
	// there is the `dismissed-announcements-off` fallback.
	ServeDismissedAnnouncements bool
	// ServeStickerCosmetics is FEED_GO_SERVE_STICKER_COSMETICS (default off): compute
	// `cosmetic.getSticker` on the public route (DESIGN.md §40). Off, every request there is the
	// `sticker-cosmetics-off` fallback.
	ServeStickerCosmetics bool
	// ServeFreeStanding is FEED_GO_SERVE_FREE_STANDING (default off): compute `placement.getFreeStanding`
	// on the public route (DESIGN.md §42). Off, every request there is the `free-standing-off` fallback.
	ServeFreeStanding bool
	// ServeSearchHydration is FEED_GO_SERVE_SEARCH_HYDRATION (default off): compute
	// `user.getSearchHydration` on the public route (DESIGN.md §42). Off, every request there is the
	// `search-hydration-off` fallback.
	ServeSearchHydration bool
	// ServeEntityCollaborators is FEED_GO_SERVE_ENTITY_COLLABORATORS (default off): compute
	// `entityCollaborator.get` on the public route (DESIGN.md §43). Off, every request there is the
	// `entity-collaborators-off` fallback.
	ServeEntityCollaborators bool
	// ServeAuctions is FEED_GO_SERVE_AUCTIONS (default off): compute `auction.getAll` on the public route
	// (DESIGN.md §43). Off, every request there is the `auctions-off` fallback.
	ServeAuctions bool
	// ServeFollowedAnnouncements is FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS (default off): compute
	// `announcement.getFollowedAnnouncements` on the public route (DESIGN.md §44). Off, every request
	// there is the `followed-announcements-off` fallback.
	ServeFollowedAnnouncements bool
	// ServeContestDetails is FEED_GO_SERVE_CONTEST_DETAILS (default off): compute
	// `image.getContestCollectionDetails` on the public route (DESIGN.md §44). Off, every request there is
	// the `contest-details-off` fallback.
	ServeContestDetails bool
	// NotificationsEndpoint and NotificationsToken are NOTIFICATIONS_ENDPOINT and NOTIFICATIONS_TOKEN
	// (the same vars as the Node app): the notification service user.checkNotifications reads its
	// unread counts from, and its shared producer token. Only the count is ever called with them
	// (checknotifications.CountClient). Either unset, that route is unconfigured. Never logged.
	NotificationsEndpoint string
	NotificationsToken    string
	// UserCreatorServeSSR is FEED_GO_USER_CREATOR_SERVE_SSR (default off): answer a page's in-process
	// `user.getCreator` prefetch on the internal SSR serve endpoint (DESIGN.md §26.5). Off, every
	// request there is the `user-creator-ssr-off` hand-back and the page runs Node's resolver.
	UserCreatorServeSSR bool
	// UserCreatorServeCacheMiss is FEED_GO_USER_CREATOR_SERVE_CACHE_MISS (default off): a missing
	// creator-card entry is read from the replica with Node's two statements and answered instead of the
	// user-creator-cache-miss hand-back, and written back into the entry as Node's fill writes it
	// (msgpack SET, EX 60) through a lease, so a card read before a bust is never written after it
	// (internal/usercreator/writeback.go). One switch for both on purpose: a fill that wrote nothing back
	// would read the database on every request for that creator, where Node's fill reads it once a TTL.
	// The write-back is never wired in eval mode or with a frozen clock (the fill still runs).
	UserCreatorServeCacheMiss bool
	// UserCreatorServeUsername is FEED_GO_USER_CREATOR_SERVE_USERNAME (default off): a username lookup
	// is read from the replica with Node's statements (uncached, as Node reads it) and answered instead
	// of the user-creator-username hand-back. It writes nothing.
	UserCreatorServeUsername bool
	// HiddenPrefsServeSSR is FEED_GO_HIDDEN_PREFS_SERVE_SSR (default off): answer a page's in-process
	// `hiddenPreferences.getHidden` prefetch on the internal SSR serve endpoint (DESIGN.md §27). Off,
	// every request there is the `hidden-prefs-ssr-off` hand-back and the page runs Node's resolver.
	HiddenPrefsServeSSR bool
	// HiddenPrefsServeFieldMiss is FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS (default off): with
	// HiddenPrefsServeSSR, a field the viewer's hidden-preferences hash does not hold is read from its
	// createUserCache callback's query (the replica; the primary for the two block lists, so a block-list
	// miss still hands back when the primary pool is not opened) instead of the hidden-prefs-field-miss
	// hand-back (DESIGN.md §27.5). Written back only with HiddenPrefsFieldMissWriteBack; enable the two
	// together (without the write-back nothing refills the hash, so a viewer's every request fills again).
	HiddenPrefsServeFieldMiss bool
	// HiddenPrefsFieldMissWriteBack is FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK (default off): with
	// HiddenPrefsServeFieldMiss, write each filled field back into the viewer's hash as Node's fill does
	// (msgpack HSET, EXPIRE NX), through a per-field lease so a value read before a write path's delete
	// is never written after it (internal/hiddenprefs/writeback.go). Its own switch: a write to the shared
	// cache is read by every Node reader for hours, so it can be rolled back without stopping the fill.
	// On without HiddenPrefsServeFieldMiss, Load fails. Never wired in eval mode or with a frozen clock.
	HiddenPrefsFieldMissWriteBack bool
	// GetAllServeInputIDs / GetAllServeInputFollowed are FEED_GO_GETALL_SERVE_INPUT_IDS and
	// FEED_GO_GETALL_SERVE_INPUT_FOLLOWED (each default off): compute a model.getAll request with
	// `ids` / `followed` (DESIGN.md §15.2.4). Off, it is the `input-ids` / `input-followed` fallback, as
	// before; they change nothing while ServeModelGetAll is off, except in the shadow.
	GetAllServeInputIDs      bool
	GetAllServeInputFollowed bool
	// GetAllServeHidePaid is FEED_GO_GETALL_SERVE_HIDE_PAID (default off): compute a model.getAll
	// request with Hide Paid on, with the port of the free-version rule (DESIGN.md §15.2.7). Off, it
	// is the `input-hidePaid` fallback.
	GetAllServeHidePaid bool
	// GetAllServeInputNewCreators is FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS (default off): compute a
	// model.getAll request with `newCreators` (DESIGN.md §15.2.8). Off, it is the `input-newCreators`
	// fallback.
	GetAllServeInputNewCreators bool
	// GetAllServeInputPublishedRange is FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE (default off):
	// compute a model.getAll request with `publishedFrom` / `publishedTo` (DESIGN.md §15.2.9). Off,
	// they are the `input-publishedFrom` / `input-publishedTo` fallbacks.
	GetAllServeInputPublishedRange bool
	// GetAllServeUserCosmeticsMiss is FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS (default off): on, a
	// model.getAll page computes its owners' user-cosmetics misses (the image pages' lookup) instead
	// of falling back (`user-cosmetics-miss`); written back only as FEED_GO_CACHE_WRITEBACK lists
	// `user-cosmetics`. It needs the miss computation (FEED_GO_COMPUTE_MISSES, default on).
	GetAllServeUserCosmeticsMiss bool
	// GetAllServeMembershipMiss is FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS (default off): on, a
	// model.getAll page computes its owners' creator-membership misses (getValidCreatorMembershipMap's
	// origin, on the replica) instead of falling back (`membership-miss`); written back only as
	// FEED_GO_CACHE_WRITEBACK lists `creator-memberships`. It needs the miss computation
	// (FEED_GO_COMPUTE_MISSES, default on).
	GetAllServeMembershipMiss bool
	// GetAllServePersonalLeadCursor is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR (default off): compute
	// a later page (a cursor) of the Hot feed of a viewer the `personal-hot-lead` flag is on for, with
	// the viewer's cached lead excluded as Node's later page excludes it (DESIGN.md §15.2.3). Off, it is
	// the `model-getall-personal-hot-lead` fallback, as before; page 1 is
	// GetAllServePersonalLeadPage1's.
	GetAllServePersonalLeadCursor bool
	// GetAllServePersonalLeadPage1 is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 (default off): compute
	// page 1 of the Hot feed of a viewer the `personal-hot-lead` flag is on for, leading with the
	// viewer's lead as Node's getPersonalLeadModelIds does (the cached entry, else computed under Node's
	// 150 ms budget and cached for the later pages; DESIGN.md §15.2.3). Off, page 1 is the
	// `model-getall-personal-hot-lead` fallback, as before.
	GetAllServePersonalLeadPage1 bool
	// GetAllServeInputQuery is FEED_GO_GETALL_SERVE_INPUT_QUERY (default off): compute a model.getAll
	// request with a text `query` (getModelsRaw's search, over the search index GET /api/v1/models reads:
	// SEARCH_HOST). Off, or with no search host, it is the `input-query` fallback.
	GetAllServeInputQuery bool
	// GetAllServeInputHidden is FEED_GO_GETALL_SERVE_INPUT_HIDDEN (default off): compute a model.getAll
	// request with `hidden` (the viewer's Hide engagements). Off, it is the `input-hidden` fallback.
	GetAllServeInputHidden bool
	// GetAllServeInputSupportsGeneration is FEED_GO_GETALL_SERVE_INPUT_SUPPORTS_GENERATION (default
	// off): compute a model.getAll request with `supportsGeneration` (the GenerationCoverage EXISTS).
	// Off, a truthy one is the `input-supportsGeneration` fallback.
	GetAllServeInputSupportsGeneration bool
	// GetAllServeInputIsFeatured is FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED (default off): compute a
	// model.getAll request with `isFeatured` (the featured list's cached entry, read-only). Off,
	// `isFeatured: true` is the `input-isFeatured` fallback.
	GetAllServeInputIsFeatured bool
	// GetAllServeInputAvailability is FEED_GO_GETALL_SERVE_INPUT_AVAILABILITY (default off): compute a
	// model.getAll request with `availability`. Off, a value is the `input-availability` fallback.
	GetAllServeInputAvailability bool
	// GetAllServeInputPage is FEED_GO_GETALL_SERVE_INPUT_PAGE (default off): answer a model.getAll
	// request naming `page` with the app's ZodError 400 where that is the schema's only issue. Off, it
	// is the `input-page` fallback.
	GetAllServeInputPage bool
	// GetAllServeInputUnknownKey is FEED_GO_GETALL_SERVE_INPUT_UNKNOWN_KEY (default off): read a
	// model.getAll input carrying a key outside the schema as zod does, without it. Off, it is the
	// `input-unknown-key` fallback.
	GetAllServeInputUnknownKey bool
	// GetAllServeInputPending is FEED_GO_GETALL_SERVE_INPUT_PENDING (default off): compute a
	// model.getAll request with `pending` (the unrated level clause, and the uncached pending image
	// read from the replica). Off, `pending: true` is the `input-pending` fallback.
	GetAllServeInputPending bool
	// GetAllServePersonalLeadCandidatesMiss is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS (default
	// off): page 1's personal Hot lead reads the candidate list as getPersonalLeadCandidates does — a stale
	// entry served, a missing or unreadable one no lead (nothing written) — instead of the
	// model-getall-personal-hot-lead-candidates hand-back.
	GetAllServePersonalLeadCandidatesMiss bool
	// GetAllServePersonalLeadHiddenMiss is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS (default off):
	// page 1's lead reads only the four hidden-preferences fields it uses, a missing one from its source
	// query (the replica; the primary for the block lists), instead of the
	// model-getall-personal-hot-lead-hidden hand-back. Nothing is written back.
	GetAllServePersonalLeadHiddenMiss bool
	// GetAllServePersonalLeadFailed is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED (default off): a flagged
	// viewer's lead read that fails is no lead (page 1) / no exclusion (later pages), and a page 1 lead
	// compute that fails (a database error, a follow list whose replica fill failed) is no lead with nothing
	// written, as getPersonalLeadModelIds answers them, instead of the hand-back.
	GetAllServePersonalLeadFailed bool
	// GetAllServeInputPoiMinorOnly is FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY (default off): compute a
	// model.getAll request with `poiOnly` or `minorOnly` (a moderator's POI / minor filter; nothing for
	// anyone else). Off, a truthy one is the `input-poiOnly` / `input-minorOnly` fallback.
	GetAllServeInputPoiMinorOnly bool
	// GetAllServePrice is FEED_GO_GETALL_SERVE_PRICE (default off): compute a model.getAll request with
	// `priceMin` / `priceMax` (the price range). Off, a bound getModelsRaw filters on is the
	// `input-priceMin` / `input-priceMax` fallback.
	GetAllServePrice bool
	// GetAllServeInputDownloadable is FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE (default off): compute a
	// model.getAll request with `downloadable` (the Download Available filter). Off, a truthy one is
	// the `input-downloadable` fallback.
	GetAllServeInputDownloadable bool
	// GetAllServeInputCreatorQuery is FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY (default off; acts only with
	// FEED_GO_GETALL_SERVE_INPUT_QUERY, which reads `query` at all): a text `query` beside a creator name
	// and no `ids` is matched against the model name in SQL, as getModelsRaw's nameQuery is
	// (modelfeed.Ports.CreatorQuery). Off, the `input-query` fallback (detail `creator`).
	GetAllServeInputCreatorQuery bool
	// GetAllServeInputCollectionQuery is FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY (default off; acts only
	// with FEED_GO_GETALL_SERVE_INPUT_QUERY): a text `query` beside a `collectionId` (no creator) and no
	// `ids` is matched against the model name in SQL, as getModelsRaw's nameQuery is
	// (modelfeed.Ports.CollectionQuery). Off, the `input-query` fallback (detail `collection`).
	GetAllServeInputCollectionQuery bool
	// GetAllServeUsernameMiss is FEED_GO_GETALL_SERVE_USERNAME_MISS (default off; needs the primary
	// database open, ValidateGetAllUsernameMiss): on model.getAll, a creator name (`username || user`)
	// the replica has no user for is read on the primary, as getModelsRaw reads its dbWrite fallback; a
	// user there is the creator filter, none is the app's 404 `User not found` (modelfeed.Deps.Primary,
	// server.Server.GetAllServeUsernameMiss). Off, the `model-username-miss` fallback.
	GetAllServeUsernameMiss bool
	// GetAllAnswerUnknownKey is FEED_GO_GETALL_ANSWER_UNKNOWN_KEY (default off; needs FEED_GO_BEARER_AUTH,
	// ValidateGetAllUnknownKey, and acts only with FEED_GO_BEARER_KEY_MISS_FILL): on model.getAll, an API
	// key the primary has no ApiKey row for is read as no session, as createContext reads it
	// (server.Server.GetAllAnswerUnknownKey): the signed-out answer, and on a foreign Origin the app's
	// origin refusal. Off, the `bearer-key-unknown` fallback.
	GetAllAnswerUnknownKey bool
	// GetAllServePendingHeld is FEED_GO_GETALL_SERVE_PENDING_HELD (default off): a model.getAll
	// `pending` request reads its showcase images with the review-hold rule getImagesForModelVersion
	// applies (civitai#11443): a signed-in viewer on a session or a full-scope key sees their own
	// images under an owner-hidden hold, and a moderator's read keeps every hold but csam (and their
	// own). Off, the read keeps the hold for everyone and has no moderator hold clause.
	GetAllServePendingHeld bool
	// GetAllHandBackPendingHeld is FEED_GO_GETALL_HANDBACK_PENDING_HELD (default off): with
	// FEED_GO_GETALL_SERVE_PENDING_HELD off, hand back (`model-getall-pending-held`) a `pending` request
	// whose image read that rule changes (a moderator, or a signed-in viewer on a session or a
	// full-scope key, at a selectable level) instead of computing it without the rule. Inert with
	// FEED_GO_GETALL_SERVE_PENDING_HELD on, which computes it.
	GetAllHandBackPendingHeld bool
	// GetAllServeLevelAbsent is FEED_GO_GETALL_SERVE_LEVEL_ABSENT (default off): compute a signed-in
	// model.getAll request with no `browsingLevel` at the viewer's saved level (getRequestBrowsingLevel),
	// as resolveRequestBrowsingLevels fills it. Off, it is the `model-level-absent` fallback.
	GetAllServeLevelAbsent bool
	// GetAllNullParity is FEED_GO_GETALL_NULL_PARITY (default off): read a model.getAll input's JSON
	// nulls as the app's schema does (a refused one is the app's ZodError 400 where it is the only
	// issue, else the hand-back; `limit: null` is limit 0). Off, a null reads as an absent key.
	GetAllNullParity bool
	// GetAllServeSortRecentlyAdded is FEED_GO_GETALL_SERVE_SORT_RECENTLY_ADDED (default off): compute a
	// model.getAll request sorted Recently Added beside a collection (the CollectionItem join). Off, it
	// is the `model-sort-recently-added` fallback, as it stays without a collection (Node's 400).
	GetAllServeSortRecentlyAdded bool
	// GetAllServeGallerySettingsMiss is FEED_GO_GETALL_SERVE_GALLERY_SETTINGS_MISS (default off): on a
	// model.getAll page, answer a model gallery-settings key absent from the cache from the model's row
	// (feed.HoldComputingGallery over hydrate.Sources.GalleryHolds), as Node's rebuild decides the hold,
	// instead of the `gallery-settings-miss` fallback. Needs FEED_GO_COMPUTE_MISSES (otherwise the miss
	// falls back).
	GetAllServeGallerySettingsMiss bool
	// TierMetadataKey is TIER_METADATA_KEY, the Node app's own variable read as its
	// `z.string().default('tier')` reads it: unset is `tier`, and any value set, the empty string
	// included, is the key as given (set empty, Node reads `productMeta[""]`, so every tier is free).
	// The product metadata key a membership's tier is read from.
	TierMetadataKey string
	// ServeInfinite is FEED_GO_SERVE_INFINITE (default off): compute `image.getInfinite` on the public
	// route (`/api/trpc/image.getInfinite`). Off, every request there is the `infinite-off` fallback,
	// proxied to the Node app unchanged.
	ServeInfinite bool
	// HandBackOff is FEED_GO_HANDBACK_OFF (default empty): a comma-separated list of public route
	// endpoint labels (as-posts, model-getall, infinite, v1-images, v1-models, v1-models-id, site-search)
	// that no longer hand back to the Node app: a request not answered there is this service's 503
	// (server.HandBackOff, DESIGN.md §20). Set only once that route's Node implementation is deleted.
	// An unknown label fails startup (main).
	HandBackOff map[string]bool
	// InfiniteServeInputPublishedOnly is FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY (default off):
	// compute an `image.getInfinite` request with `publishedOnly` (feed.InfinitePorts). Off, such a
	// request is the `input-publishedOnly` fallback, as before the port.
	InfiniteServeInputPublishedOnly bool
	// InfiniteServeInputPostIDs is FEED_GO_INFINITE_SERVE_INPUT_POST_IDS (default off): compute an
	// `image.getInfinite` request with `postIds` (feed.InfinitePorts). Off, such a request is the
	// `input-postIds` fallback, as before the port.
	InfiniteServeInputPostIDs bool
	// InfiniteServeInputNotPublished is FEED_GO_INFINITE_SERVE_INPUT_NOT_PUBLISHED (default off): compute an
	// `image.getInfinite` request with a truthy `notPublished` (the unpublished view; the feed mapper's `visibility=unpublished`) (feed.InfinitePorts.NotPublished). Off, such a request is the
	// `input-notPublished` fallback, as before the port.
	InfiniteServeInputNotPublished bool
	// InfiniteServeInputScheduled is FEED_GO_INFINITE_SERVE_INPUT_SCHEDULED (default off): compute an
	// `image.getInfinite` request with a truthy `scheduled` (the viewer's own scheduled posts; the feed mapper's `visibility=scheduled`) (feed.InfinitePorts.Scheduled). Off, such a request is the
	// `input-scheduled` fallback, as before the port.
	InfiniteServeInputScheduled bool
	// InfiniteServeInputJumpTo is FEED_GO_INFINITE_SERVE_INPUT_JUMP_TO (default off): compute an
	// `image.getInfinite` request with `jumpTo` (a creator's chronological feed started at a month) (feed.InfinitePorts.JumpTo). Off, such a request is the
	// `input-jumpTo` fallback, as before the port.
	InfiniteServeInputJumpTo bool
	// InfiniteServeInputIncludeBaseModel is FEED_GO_INFINITE_SERVE_INPUT_INCLUDE_BASE_MODEL (default off): compute an
	// `image.getInfinite` request with `includeBaseModel` (each image's resources from imageResourcesCache) (feed.InfinitePorts.IncludeBaseModel). Off, such a request is the
	// `input-includeBaseModel` fallback, as before the port.
	InfiniteServeInputIncludeBaseModel bool
	// InfiniteServeInputHidden is FEED_GO_INFINITE_SERVE_INPUT_HIDDEN (default off): compute an
	// `image.getInfinite` request with `hidden` (the signed-in viewer's Hide engagements, on Postgres) (feed.InfinitePorts.Hidden). Off, such a request is the
	// `input-hidden` fallback, as before the port.
	InfiniteServeInputHidden bool
	// InfiniteServeInputImageID is FEED_GO_INFINITE_SERVE_INPUT_IMAGE_ID (default off): compute an
	// `image.getInfinite` request with `imageId` (one image by id, on Postgres) (feed.InfinitePorts.ImageID). Off, such a request is the
	// `input-imageId` fallback, as before the port.
	InfiniteServeInputImageID bool
	// InfiniteServeInputUnknownKey is FEED_GO_INFINITE_SERVE_INPUT_UNKNOWN_KEY (default off): compute an
	// `image.getInfinite` request with one of the keys outside getInfiniteImagesSchema production sends
	// (deleted, id, imageIds, includeMeta, nsfw), read as absent as zod strips it (any other unknown key still falls back) (feed.InfinitePorts.UnknownKey). Off, such a request is the
	// `input-unknown-key` fallback, as before the port.
	InfiniteServeInputUnknownKey bool
	// InfiniteServeInputNextCursor is FEED_GO_INFINITE_SERVE_INPUT_NEXT_CURSOR (default off): compute an
	// `image.getInfinite` request carrying `nextCursor` (outside getInfiniteImagesSchema), read as absent
	// as zod strips it, whatever its value (feed.InfinitePorts.NextCursor). Off, such a request is the
	// `input-unknown-key` fallback, as before the port.
	InfiniteServeInputNextCursor bool
	// InfiniteServeInputWithTags is FEED_GO_INFINITE_SERVE_INPUT_WITH_TAGS (default off): compute an
	// `image.getInfinite` request with `withTags` (true: 'tags' added to `include`, the schema's
	// transform; a non-boolean the schema's 400, handed back as `input-invalid`)
	// (feed.InfinitePorts.WithTags). Off, a truthy one is the `input-withTags` fallback, as before the port.
	InfiniteServeInputWithTags bool
	// InfiniteServeInputClientKeys is FEED_GO_INFINITE_SERVE_INPUT_CLIENT_KEYS (default off): compute an
	// `image.getInfinite` request carrying `accept_types` or `deletedUser` (outside
	// getInfiniteImagesSchema, sent by a client outside this repo), each read as absent as zod strips it,
	// whatever its value (feed.InfinitePorts.ClientKeys). Off, such a request is the
	// `input-unknown-key` fallback, as before the port.
	InfiniteServeInputClientKeys bool
	// InfiniteServeOwnMediaTab is FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB (default off): compute the
	// session viewer's own media tab in Newest or Oldest order (isOwnMediaTabRead) on the Postgres path,
	// with their held, acceptableMinor, unrated and still-scanning images, sortAt order and row cursor
	// (feed.InfinitePorts.OwnMediaTab). Off, such a request is the `infinite-own-media-tab` fallback, as
	// before the port.
	InfiniteServeOwnMediaTab bool
	// InfiniteNullParity is FEED_GO_INFINITE_NULL_PARITY (default off): read an `image.getInfinite`
	// input's JSON nulls as getInfiniteImagesSchema does (feed.InfiniteNullRefused): a null the
	// schema refuses is the app's 400 BAD_REQUEST, answered here with this service's message once the
	// viewer resolves, or the `input-invalid` hand-back (a batch included); a level null only where
	// nothing is capped (server.Server.InfiniteNullParity). Off, a null reads as an absent key and the
	// request is computed, as before.
	InfiniteNullParity bool
	// InfiniteServeSortRandom is FEED_GO_INFINITE_SERVE_SORT_RANDOM (default off): compute an
	// image.getInfinite request for a collection's `sort: 'Random'` (feed.InfinitePorts.SortRandom). Off,
	// it is the `input-sort` fallback, as before the port. It changes nothing while ServeInfinite is
	// off, except what the shadow computes.
	InfiniteServeSortRandom bool
	// InfiniteServeGallerySettingsMiss is FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS (default off):
	// on `image.getInfinite`, answer a model gallery-settings key absent from the cache from the model's
	// row (its hold only, never written back), as the Node rebuild decides it, instead of the
	// `gallery-settings-miss` fallback. Needs FEED_GO_COMPUTE_MISSES (otherwise the miss falls back).
	InfiniteServeGallerySettingsMiss bool
	// V1ImagesServeGallerySettingsMiss is FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS (default off):
	// on `GET /api/v1/images`, answer a model gallery-settings key absent from the cache as Node's
	// rebuild decides its hold (feed.HoldComputingGallery over hydrate.Sources.GalleryHolds: from the
	// model's row, and with `gallery-settings` in FEED_GO_CACHE_WRITEBACK the whole entry, written
	// back as Node writes it) instead of the `gallery-settings-miss` fallback. Needs
	// FEED_GO_COMPUTE_MISSES (otherwise the miss falls back), and gallery-settings in
	// FEED_GO_CACHE_WRITEBACK (Load fails without it: Node's fallback fills the key, so serving without
	// writing it would leave it cold for every other reader).
	V1ImagesServeGallerySettingsMiss bool
	// InfiniteServeInputHubID is FEED_GO_INFINITE_SERVE_INPUT_HUB_ID (default off): compute an
	// `image.getInfinite` request with `hubId` (a user-composed hub, and its `hubExcludedSources`;
	// feed.InfinitePorts.HubID), reading the `user-hubs` flag per viewer from FLIPT_URL. Off, such a
	// request is the `input-hubId` (or `input-hubExcludedSources`) fallback, as before the port.
	InfiniteServeInputHubID bool
	// InfiniteServeJudgeScore is FEED_GO_INFINITE_SERVE_JUDGE_SCORE (default off): on an
	// `image.getInfinite` collection page, answer an item whose note holds a judge's score with it
	// (`judgeScore`; feed.InfinitePorts.JudgeScore). Off, such a page is the `collection-judge-score`
	// fallback, as before the port.
	InfiniteServeJudgeScore bool
	// InfiniteServeHatTurfIgnored is FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED (default off): compute an
	// `image.getInfinite` request carrying a Hat Turf sort or Show filter where the app ignores them
	// without a read (no session user, or a scoped feed; feed.InfinitePorts.HatTurfIgnored). Off, such a
	// request is the `infinite-hat-turf` fallback, as before the port; on, a signed-in viewer's main
	// feed still is.
	InfiniteServeHatTurfIgnored bool
	// InfiniteServeHatTurf is FEED_GO_INFINITE_SERVE_HAT_TURF (default off): with
	// FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED on, also compute a signed-in viewer's main feed carrying a
	// Hat Turf sort or Show filter while no turf event can be running (feed.InfinitePorts.HatTurf), as
	// the feed without them, as the app answers it then. While one can, and off, it is the
	// `infinite-hat-turf` fallback. Alone (HAT_TURF_IGNORED off) it changes nothing.
	InfiniteServeHatTurf bool
	// InfiniteServeShowcaseMiss is FEED_GO_INFINITE_SERVE_SHOWCASE_MISS (default off): on an
	// `image.getInfinite` carousel (prioritizedUserIds with a modelVersionId), a version-showcase miss
	// that is a bust's debounce marker or a lag-flagged version is decided as Node's lookup decides it
	// (the flagged version on the primary; feed.InfinitePorts.ShowcaseMiss) instead of the
	// `prioritized-showcase-miss` fallback. Nothing is written. Needs FEED_GO_COMPUTE_MISSES (otherwise
	// the miss falls back); a flagged version also needs the primary, which is opened only for a
	// written-back cache that reads it (without it the flagged miss still falls back).
	InfiniteServeShowcaseMiss bool
	// V1ImagesServeImageID is FEED_GO_V1_IMAGES_SERVE_IMAGE_ID (default off): compute a `GET
	// /api/v1/images` request with `imageId` on the legacy Postgres path (feed.V1Ports.ImageID). Off,
	// such a request is the `v1-image-id` fallback, as before the port.
	V1ImagesServeImageID bool
	// V1ImagesServeModelOnly is FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY (default off): compute a `GET
	// /api/v1/images` request with a `modelId` and no `modelVersionId` on the legacy Postgres path
	// (feed.V1Ports.ModelOnly). Off, such a request is the `v1-model-only` fallback, as before the port.
	// The page is read per version of the model (feed.ImagesQuery.PerVersionTopN), the same rows as
	// Node's join without reading the model's whole gallery first (DESIGN.md §13.2.1, Cost).
	V1ImagesServeModelOnly bool
	// V1ImagesServeTags is FEED_GO_V1_IMAGES_SERVE_TAGS (default off): compute a `GET /api/v1/images`
	// request with `tags` (feed.V1Ports.Tags), the blocked browsing tags stripped as Node strips them.
	// Off, such a request is the `v1-tags` fallback, as before the port.
	V1ImagesServeTags bool
	// V1ImagesServeBaseModels is FEED_GO_V1_IMAGES_SERVE_BASE_MODELS (default off): compute a `GET
	// /api/v1/images` request with `baseModels` (feed.V1Ports.BaseModels). Off, such a request is the
	// `v1-base-models` fallback, as before the port.
	V1ImagesServeBaseModels bool
	// V1ImagesServeWithTags is FEED_GO_V1_IMAGES_SERVE_WITH_TAGS (default off): compute a `GET
	// /api/v1/images` request with `withTags=true` (feed.V1Ports.WithTags: each image's tags as `{ id,
	// name }`, from the image-tags cache). Off, such a request is the `v1-with-tags` fallback, as before
	// the port.
	V1ImagesServeWithTags bool
	// V1ImagesServeRepeatedFilters is FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS (default off): compute a
	// `GET /api/v1/images` request repeating `tags`, `ids` or `baseModels` (`?tags=1&tags=2`), which the
	// schema reads as the array req.query holds: each element one part, no comma split, a baseModels
	// element not trimmed (feed.V1Ports.RepeatedFilters; each filter still behind its own switch). Off,
	// such a request is the `v1-input-duplicate` fallback, as before.
	V1ImagesServeRepeatedFilters bool
	// V1ImagesServeUnmappedSorts is FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS (default off): read the
	// ImageSort values the feed does not serve (`Random`, `Recently Added`), which the schema accepts,
	// and hand them to the feed mapper, which refuses them (its 400 under
	// FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED) as the app's does; on the legacy path they fall back
	// (`v1-sort-legacy`). Off, such a request is the `v1-sort` fallback, as before.
	V1ImagesServeUnmappedSorts bool
	// V1ImagesServeHotAsReactions is FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS (default off): read a
	// `GET /api/v1/images` `sort=Hot` as Most Reactions and answer it while the Node app's
	// `imageHotSort` flag is off for the caller (read per viewer from FLIPT_URL), as the app's handler
	// searches it then (withHotSortGate). The flag on is the `v1-sort` fallback (the Hot order is not
	// ported); unread, or no FLIPT_URL, `v1-sort-hot-flag`. The legacy path (`ids`, `imageId`, a model
	// without a version) reads no flag: Node reads Hot as Most Reactions there whatever it says. Off,
	// every `sort=Hot` is `v1-sort`, as before.
	V1ImagesServeHotAsReactions bool
	// V1ImagesAnswerRepeatedKey, V1ImagesAnswerInputBool, V1ImagesAnswerSort and
	// V1ImagesAnswerBaseModels are FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY, _ANSWER_INPUT_BOOL,
	// _ANSWER_SORT and _ANSWER_BASE_MODELS (each default off): the route's 400 (`{ error: ZodError }`)
	// to a query its schema rejects, for one kind of issue each: a repeated key the schema reads as a
	// scalar (`v1-input-duplicate`), a booleanString or `nsfw` it rejects (`v1-input-bool`), a sort
	// outside ImageSort (`v1-sort`), a baseModels part that is no base model name (`v1-base-models`).
	// A query with issues of several kinds is answered only with each kind's switch on; off, each is
	// its fallback, as before (feed.V1Ports).
	V1ImagesAnswerRepeatedKey bool
	V1ImagesAnswerInputBool   bool
	V1ImagesAnswerSort        bool
	V1ImagesAnswerBaseModels  bool
	// V1ImagesAnswerInputNumber, _InputUsername, _InputPeriod, _InputType, _InputIDs, _Tags and
	// _DateCursor are FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER, _ANSWER_INPUT_USERNAME,
	// _ANSWER_INPUT_PERIOD, _ANSWER_INPUT_TYPE, _ANSWER_INPUT_IDS, _ANSWER_TAGS and
	// _ANSWER_DATE_CURSOR (each default off): the route's 400 for one more kind of query each, instead
	// of its fallback (`v1-input-number`, `v1-input-username`, `v1-input-period`, `v1-input-type`,
	// `v1-input-ids`, `v1-tags`, `v1-cursor`): a number key Number() reads as NaN or a plain integer
	// outside its range, a username outside its pattern, a period or type outside its enum, `ids` parts
	// that are NaN or below 1 (or too many of them), `tags` parts that are NaN, and a feed cursor in
	// keysetCursorSchema's Date spelling (feed.V1Ports). _ANSWER_TAGS needs FEED_GO_V1_IMAGES_SERVE_TAGS
	// and _ANSWER_DATE_CURSOR needs FEED_GO_V1_IMAGES_ANSWER_CURSOR (ValidateV1ImagesInput).
	V1ImagesAnswerInputNumber   bool
	V1ImagesAnswerInputUsername bool
	V1ImagesAnswerInputPeriod   bool
	V1ImagesAnswerInputType     bool
	V1ImagesAnswerInputIDs      bool
	V1ImagesAnswerTags          bool
	V1ImagesAnswerDateCursor    bool
	// V1ImagesAnswerInputFraction and V1ImagesAnswerInputSpelling are
	// FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION and _ANSWER_INPUT_SPELLING (each default off): they widen
	// _ANSWER_INPUT_NUMBER and _ANSWER_INPUT_IDS (each for its own keys, only while on) to a value
	// spelled as a decimal fraction (`1.5`) and to `Infinity`, an exponent or a 0x / 0o / 0b literal,
	// answering the issue the schema reports for the number Number() reads (feed.V1Ports). Each needs
	// one of the two (ValidateV1ImagesInput).
	V1ImagesAnswerInputFraction bool
	V1ImagesAnswerInputSpelling bool
	// V1ImagesAnswerInputRouting is FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING (default off): a query that
	// earns the schema's 400 is answered even when it also takes a routing check this service hands
	// back (a `userId` or `imageId` reading as 0, NaN included; a `modelId` without a version; a true
	// `withTags`), as the app's handler writes the 400 before it routes. Alone it answers nothing: the
	// issues are still each answered only with their own switch (feed.V1Ports.AnswerInputRouting).
	V1ImagesAnswerInputRouting bool
	// V1ImagesServeOtherMethods is FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS (default off; needs
	// FEED_GO_V1_IMAGES_SERVE_METHODS): a bodyless PUT, PATCH or DELETE on `/api/v1/images` is computed as
	// a GET, as PublicEndpoint (no method gate) runs the handler for it, instead of `method`; a request
	// with a body is handed back `method-body`, any other method `method-other`.
	V1ImagesServeOtherMethods bool
	// V1ImagesServeCrawlers is FEED_GO_V1_IMAGES_SERVE_CRAWLERS (default off): the public
	// `/api/v1/images` route decides the verified-crawler header as the app's API request policy does
	// (resolveVerifiedBotHeader, as FEED_GO_SERVE_CRAWLERS on the tRPC routes) and computes the answer
	// (a verified crawler's carries PublicEndpoint's private Cache-Control) instead of handing every
	// crawler user agent back (`crawler-user-agent`); a request only the app reads exactly is
	// `crawler-unreadable`.
	V1ImagesServeCrawlers bool
	// AnswerRegionBlocked is FEED_GO_ANSWER_REGION_BLOCKED (default off): answer a public request from a
	// region on REGION_BLOCK_CONFIG with the app's own 451 here (server.Server.AnswerRegionBlocked).
	// Off, it is the `region-blocked` fallback, proxied to the Node app, which answers the 451.
	AnswerRegionBlocked bool
	// InfiniteAnswerFeedUnavailable is FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE (default off): on the
	// public image.getInfinite route, answer a failed feed-service call with the app's own 503 here
	// (server.Server.AnswerInfiniteFeedUnavailable), for the requests the app answers it to whatever
	// feed-service-degrade says (feed.UnavailableError), after one retry of the call here
	// (feed.WithFeedRetry). Off, it is the `feed-unavailable` /
	// `feed-status` fallback, proxied to the Node app, which calls the feed again. It changes nothing
	// while ServeInfinite is off.
	InfiniteAnswerFeedUnavailable bool
	// InfiniteAnswerFeedUnavailableNoTime is FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME (default
	// off): with InfiniteAnswerFeedUnavailable on, a failed feed call the whole-call retry has no time
	// for gets a short second call with the time left (server.Server.AnswerInfiniteFeedUnavailableNoTime,
	// feed.WithShortRetry), and is handed back as before if that fails too. Off, or with
	// InfiniteAnswerFeedUnavailable off, it is handed back at once, as before.
	InfiniteAnswerFeedUnavailableNoTime bool
	// NodeTimeoutParity is FEED_GO_NODE_TIMEOUT_PARITY (default off): the public image.getInfinite and
	// model.getAll routes time out as the app's procedures do (server.Server.NodeTimeoutParity): their
	// computation runs under server.NodeParityBudget instead of RequestBudget, and on image.getInfinite
	// with InfiniteAnswerFeedUnavailable on, a failed feed call is answered with the app's 503 after
	// the one call the app makes, never retried here (InfiniteAnswerFeedUnavailableNoTime then changes
	// nothing). Off, both routes run under RequestBudget, as before.
	NodeTimeoutParity bool
	// NodeParityLongInFlight is FEED_GO_NODE_PARITY_LONG_IN_FLIGHT (default 4): under NodeTimeoutParity,
	// how many of those computations a pod runs past RequestBudget at once; one that reaches it with
	// none free ends as the `deadline` fallback, as without the switch (server.Server.ParityLongInFlight).
	NodeParityLongInFlight int
	// V1NodeTimeoutParity is FEED_GO_V1_NODE_TIMEOUT_PARITY (default off): the public
	// `GET /api/v1/models` list and `GET /api/v1/images` routes time out as the app's handlers do
	// (server.Server.V1NodeTimeoutParity): their computation runs under server.NodeParityBudget instead
	// of RequestBudget, bounded per pod by NodeParityLongInFlight past RequestBudget. Its own switch:
	// NodeTimeoutParity does not turn it on, nor it that. Off, both routes run under RequestBudget, as
	// before.
	V1NodeTimeoutParity bool
	// ServeCrawlers is FEED_GO_SERVE_CRAWLERS (default off): the tRPC feed routes
	// (image.getInfinite, image.getImagesAsPostsInfinite, model.getAll) decide the verified-crawler
	// header as the app's API request policy does and compute a verified crawler's answer
	// (server.Server.ServeCrawlers) instead of handing every crawler user agent to the app
	// (`crawler-user-agent`); a crawler request only the app reads exactly is `crawler-unreadable`.
	// Off, as before.
	ServeCrawlers bool
	// InfiniteServeCollectionContributor is FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR (default
	// off): on `image.getInfinite`, answer a collection page whose read is granted only by the viewer's
	// contributor row holding VIEW, with the page the owner's branch computes for that viewer (Node's
	// page depends only on `read`; feed.InfinitePorts.CollectionContributor). Off, it is the
	// `collection-contributor` fallback, as before.
	InfiniteServeCollectionContributor bool
	// InfiniteAnswerFeedRefused is FEED_GO_INFINITE_ANSWER_FEED_REFUSED (default off): image.getInfinite's
	// BAD_REQUEST to a feed query the mapper rejects (a sort the feed lacks, a page past the deep offset,
	// an unparsed cursor), answerWithoutFeed's own message (server.Server.InfiniteAnswerFeedRefused). Off,
	// the `feed-<reason>` fallback.
	InfiniteAnswerFeedRefused bool
	// InfiniteServeUsernameMiss is FEED_GO_INFINITE_SERVE_USERNAME_MISS (default off): a `username` the
	// replica misses is read on the primary (findUserIdByUsername); none there is the feed path's 404
	// (feed.InfiniteDeps.Primary, server.Server.InfiniteServeUsernameMiss). Off, or without the primary open, the `username-miss` fallback.
	InfiniteServeUsernameMiss bool
	// InfiniteAnswerInputSort is FEED_GO_INFINITE_ANSWER_INPUT_SORT (default off): a `sort` outside
	// ImageSort gets the input schema's 400 BAD_REQUEST, this service's message, once the viewer resolves
	// (server.Server.InfiniteAnswerInputSort). Off, the `input-sort` fallback.
	InfiniteAnswerInputSort bool
	// InfiniteServeCredential is FEED_GO_INFINITE_SERVE_CREDENTIAL (default off): on image.getInfinite,
	// an API key that is not a full-scope personal key is decided as createContext and enforceTokenScope
	// decide it (server.Server.InfiniteServeCredential) instead of the `bearer-scoped-key` hand-back: a
	// key holding MediaRead is answered as its user with neither the owner's nor the moderator's view,
	// a key without it gets the app's 403 FORBIDDEN. Inert without FEED_GO_BEARER_AUTH (no key is read).
	InfiniteServeCredential bool
	// InfiniteServeCredentialPaths is FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS (default off): the same
	// decision on image.getInfinite's paths that read the key outside it (server.Server.InfiniteServeCredentialPaths):
	// a key from an Origin the app admits only for a key standing for a session, and the no-input and
	// sort answers. Inert without FEED_GO_INFINITE_SERVE_CREDENTIAL. Off, the refused-Origin path's
	// `bearer-scoped-key` hand-back carries the safe detail `origin`.
	InfiniteServeCredentialPaths bool
	// InfiniteAnswerUnknownKey is FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY (default off; acts only with
	// FEED_GO_BEARER_AUTH and FEED_GO_BEARER_KEY_MISS_FILL): on image.getInfinite, an API key the primary
	// has no ApiKey row for is read as no session, as createContext reads it
	// (server.Server.InfiniteAnswerUnknownKey): the signed-out answer, and on a foreign Origin the app's
	// origin refusal. Off, the `bearer-key-unknown` fallback.
	InfiniteAnswerUnknownKey bool
	// InfiniteServeOAuthKey is FEED_GO_INFINITE_SERVE_OAUTH_KEY (default off; acts only with
	// FEED_GO_INFINITE_SERVE_CREDENTIAL and FEED_GO_BEARER_KEY_MISS_FILL): on image.getInfinite, a key
	// the app never caches (an OAuth client's key, an `Access` token) read from its primary row and
	// decided as enforceTokenScope decides it (server.Server.InfiniteServeOAuthKey). Off, the
	// `bearer-key-uncacheable` fallback.
	InfiniteServeOAuthKey bool
	// InfiniteOAuthAuditWrite is FEED_GO_INFINITE_OAUTH_AUDIT_WRITE (default off; needs
	// FEED_GO_BEARER_LAST_USED_WRITE, whose write database it inserts into through a pool of its own, and acts only with
	// FEED_GO_INFINITE_SERVE_OAUTH_KEY): on image.getInfinite, an OAuth client's key enforceTokenScope
	// admits is answered here and its external-OAuth scope-usage audit row inserted, as the app inserts
	// it (server.Server.OAuthAudit), instead of the `infinite-oauth-audit` fallback.
	InfiniteOAuthAuditWrite bool
	// GetAllServeCredential is FEED_GO_GETALL_SERVE_CREDENTIAL (default off): on model.getAll, an API
	// key that is not a full-scope personal key is decided as createContext and enforceTokenScope decide
	// it (server.Server.GetAllServeCredential) instead of the `bearer-scoped-key` hand-back, on every path
	// that reads the key (the compute, the refused-Origin path, the no-input, `page` and null answers):
	// a key holding ModelsRead is answered as its user without the owner's or the moderator's view, a
	// key without it gets the app's 403 FORBIDDEN. Inert without FEED_GO_BEARER_AUTH (no key is read).
	GetAllServeCredential bool
	// InfiniteServeIncludeMetaSelect is FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT (default off): an
	// image.getInfinite `include` holding 'metaSelect' is answered with each image's imageMetaCache
	// value as its `meta` (feed.InfinitePorts.MetaSelect). Off, it is the `input-include` fallback.
	InfiniteServeIncludeMetaSelect bool
	// V1ImagesIgnoreUnknownKeys is FEED_GO_V1_IMAGES_IGNORE_UNKNOWN_KEYS (default off): on `GET
	// /api/v1/images`, a query key outside imagesEndpointSchema is ignored, as zod strips it, and kept
	// in `nextPage` (req.query), v1-models' policy (feed.V1Ports.UnknownKeys). Off, it is the
	// `input-unknown-key` fallback, as before.
	V1ImagesIgnoreUnknownKeys bool
	// The fixed answers (server.Server's fields of the same names; DESIGN.md §6.3), each default off:
	// a request the Node app answers with a response the request alone decides is written here instead
	// of handed back. Off, it is the same fallback as before.
	//
	// V1ModelsAnswerMethod is FEED_GO_V1_MODELS_ANSWER_METHOD: `/api/v1/models`' CORS preflight 200
	// (OPTIONS) and 405 (any other method but GET).
	V1ModelsAnswerMethod bool
	// V1ModelsIDServeMethods is FEED_GO_V1_MODELS_ID_SERVE_METHODS: on `/api/v1/models/{id}`, HEAD and
	// an empty POST computed as a GET, and OPTIONS without an Origin or Authorization answered with the
	// CORS preflight's 200.
	V1ModelsIDServeMethods bool
	// V1ModelsIDServeBearerSpace is FEED_GO_V1_MODELS_ID_SERVE_BEARER_SPACE (default off): an `[id]`
	// bearer with a space or tab inside it looked up as any bearer, as withBlockScope's lookup does,
	// instead of handed back (`bearer-malformed`). Read with FEED_GO_V1_BEARER_AUTH only.
	V1ModelsIDServeBearerSpace bool
	// V1ModelsIDServeBearerLatin1 is FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1 (default off): an `[id]`
	// bearer holding a byte above 0x7f read as withBlockScope reads it (latin-1, JS-trimmed) and looked
	// up as any bearer, instead of handed back (`bearer-malformed`). Read with FEED_GO_V1_BEARER_AUTH only.
	V1ModelsIDServeBearerLatin1 bool
	// V1ModelsIDServeOAuthKey is FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY (default off; acts only with
	// FEED_GO_BEARER_KEY_MISS_FILL): an `[id]` key the app never caches (an OAuth client's key, an
	// `Access` token) read from its primary row and decided as withBlockScope decides it, instead of
	// handed back (`bearer-key-uncacheable`). Read with FEED_GO_V1_BEARER_AUTH only.
	V1ModelsIDServeOAuthKey bool
	// V1ImagesServeMethods is FEED_GO_V1_IMAGES_SERVE_METHODS: the same on `/api/v1/images`, every
	// OPTIONS included.
	V1ImagesServeMethods bool
	// V1ModelsAnswerAuthOnly is FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY: `/api/v1/models`' 401 to a
	// signed-out `favorites` / `hidden`.
	V1ModelsAnswerAuthOnly bool
	// V1ModelsAnswerPageLimit is FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT: `/api/v1/models`' paging 429.
	V1ModelsAnswerPageLimit bool
	// V1ImagesAnswerPageLimit is FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT: `/api/v1/images`' paging 429.
	V1ImagesAnswerPageLimit bool
	// V1ImagesAnswerFeedRefused is FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED: `/api/v1/images`' 400 to a
	// query the feed mapper refuses.
	V1ImagesAnswerFeedRefused bool
	// V1ImagesServeMetaViewer is FEED_GO_V1_IMAGES_SERVE_META_VIEWER (default off): a signed-in or keyed
	// `/api/v1/images?withMeta=true` is decided on generationDataRequiresLogin as Node evaluates it for
	// that user (read per viewer from FLIPT_URL): off, served uncounted; on, counted on the user's
	// `images-meta` window. Off, such a request is handed back (`generation-data-viewer`) unless the
	// anonymous evaluation is off.
	V1ImagesServeMetaViewer bool
	// V1ImagesAnswerMetaRateLimited is FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED (default off): a
	// `withMeta=true` request past its `images-meta` window gets Node's 429 (sendRestRateLimited) here,
	// counted on Node's window as Node counts it, instead of the `v1-images-meta-rate-limited` hand-back.
	V1ImagesAnswerMetaRateLimited bool
	// V1ImagesAnswerCursor is FEED_GO_V1_IMAGES_ANSWER_CURSOR: `/api/v1/images`' 400 to a cursor that
	// is neither the feed's own nor an offset in range (`v1-cursor`).
	V1ImagesAnswerCursor bool
	// V1ImagesServeUsernameMiss is FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS (default off): a `/api/v1/images`
	// `username` the replica misses is read on the primary, as findUserIdByUsername and
	// getAllImagesUncaptured read dbWrite next: a user there is the creator scope; none is the feed
	// path's empty page and the legacy path's 404 `User not found` (feed.V1Deps.Primary,
	// server.Server.V1ImagesServeUsernameMiss). Off, the `v1-username-miss` fallback. Needs the primary
	// open (ValidateV1ImagesUsernameMiss).
	V1ImagesServeUsernameMiss bool
	// V1ImagesServeFeedHydrateEmpty is FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY (default off): a feed
	// page whose ids the replica hydrates none of is the app's answer to it (the empty page with the
	// feed's cursor, answerWithoutFeed('rest')) instead of the feed-hydrate-empty fallback.
	V1ImagesServeFeedHydrateEmpty bool
	// InfiniteServeFeedHydrateEmpty is FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY (default off): the same
	// on image.getInfinite (answerWithoutFeed('website'): `{ items: [], nextCursor, source: 'feed' }`).
	InfiniteServeFeedHydrateEmpty bool
	// TRPCAnswerOrigin is FEED_GO_TRPC_ANSWER_ORIGIN: the public tRPC routes' 401 to a request with no
	// credential from an origin the allow-list does not hold. Only in front of a production build.
	TRPCAnswerOrigin bool
	// TRPCAnswerMalformed is FEED_GO_TRPC_ANSWER_MALFORMED (default off): the public tRPC routes answer a
	// request the app certainly refuses (a malformed input envelope, an absent input, a model.getAll
	// input its schema refuses, a credentialed caller from an origin the app does not accept) with the
	// app's status and tRPC code and this service's own message, instead of handing it back. A
	// malformed envelope is answered 400, as the app answers it (DESIGN.md §6.3.1). Like
	// FEED_GO_TRPC_ANSWER_ORIGIN, only in front of a production build of the app (its origin 401s; any
	// other build accepts every origin).
	TRPCAnswerMalformed bool
	// TRPCHandBackNestedUndefined is FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED (default off): every tRPC
	// route hands back an input whose nested superjson `undefined` annotation (`tags.1`, `a.b`) lies
	// over a value that is not null (the app reads undefined there), as the `input-envelope` fallback
	// (branch `annotation`). Off, a nested annotation is not applied: the value is read as it is.
	TRPCHandBackNestedUndefined bool
	// InfiniteServeInputEnvelope is FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE (default off): the public
	// image.getInfinite route's 400 (the app's ZodError) to an unbatched GET with no `input` and no
	// credential. Off, it is the `input-envelope` fallback, as before.
	InfiniteServeInputEnvelope bool
	// InfiniteServeBatch is FEED_GO_INFINITE_SERVE_BATCH (default off): the public image.getInfinite
	// route computes a tRPC batch of one call (`?batch=1`, its `input` holding only `"0"`; not streamed)
	// as that call and, served, writes the app's batch answer (a one-element array, never edge-cached);
	// anything else about it is handed back as it came. Off, every batch is the `input-envelope`
	// fallback, as before.
	InfiniteServeBatch bool
	// ServeTRPCBatch is FEED_GO_SERVE_TRPC_BATCH (default off): a tRPC batch of the procedures served by
	// their own routes (`/api/trpc/<p1>,<p2>?batch=1`, or `?batch=1` on one of those routes) is served
	// when every call in it is, as the app writes a batch, and otherwise handed back whole
	// (server.Server.ServeTRPCBatch). Off, the multi-procedure route hands every batch back
	// (`trpc-batch-off`) and each route keeps its `input-envelope` hand-back of a batch, as before.
	ServeTRPCBatch bool
	// WriteDevalue is TRPC_WRITE_DEVALUE, the main app's own switch, read as the app reads it (exactly
	// "true" is on; default off): write a public tRPC answer as devalue where the app would
	// (server.Server.WriteDevalue). Off, every answer is superjson.
	WriteDevalue bool

	// BearerAuth is FEED_GO_BEARER_AUTH (default off): resolve API keys (an `Authorization` header) as
	// the app does, from its principal cache (DESIGN.md §4.2). Off, every API credential is the
	// `bearer-token` fallback.
	BearerAuth bool
	// APIKeySecret is NEXTAUTH_SECRET (same var as the Node app): the salt of the API-key hash. Read
	// only with BearerAuth; unset, every key falls back (`bearer-unconfigured`).
	APIKeySecret string
	// OrchestratorServiceToken is ORCHESTRATOR_SERVICE_TOKEN (same var as the Node app), which the app
	// answers as an unknown key without a lookup. Read only with BearerAuth.
	OrchestratorServiceToken string
	// BearerKeyMissFill is FEED_GO_BEARER_KEY_MISS_FILL (default off): answer a principal-cache miss as
	// getSessionFromBearerToken does (auth.APIKeys.Primary): the ApiKey row read from the primary
	// (DATABASE_URL, the pool the primary-reading write-back caches open), cached with the app's TTL,
	// encoding and SET NX, then decided as a hit. Off, every miss falls back (`bearer-key-cache-miss`).
	// Needs FEED_GO_BEARER_AUTH and the primary open (ValidateBearerKeyMissFill), or Load fails. Never
	// wired in eval mode or with a frozen clock.
	BearerKeyMissFill bool
	// BearerKeyMissFillConcurrency is FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY: how many of those fills
	// one process runs at once (auth.APIKeys.MaxFills; 0, unset or negative = auth.DefaultMaxKeyFills,
	// 2). A miss past it is not read and falls back (`bearer-key-cache-miss`).
	BearerKeyMissFillConcurrency int
	// BearerKeyHashRequired is FEED_GO_BEARER_KEY_HASH_REQUIRED (default off): hand back an API-key
	// principal-cache entry that names no key (auth.APIKeys.RequireKeyHash, `bearer-key-hash-missing`)
	// instead of using it. Off, such an entry is used and counted (feed_go_bearer_key_hash_total
	// missing_accepted). An entry naming another key is handed back either way.
	BearerKeyHashRequired bool

	// SessionHubFetch is FEED_GO_SESSION_HUB_FETCH (default off): on a session-cache miss for a session
	// cookie, fetch the session user from the auth hub as the Node app does (auth.Resolver.HubFetch)
	// instead of falling back (`session-cache-miss`).
	SessionHubFetch bool
	// AuthHubInternalURL is AUTH_HUB_INTERNAL_URL (same var as the Node app): where that fetch goes when
	// set; unset, it goes to the token's issuer (AUTH_JWT_ISSUER).
	AuthHubInternalURL string
	// APIKeySessionHubFetch is FEED_GO_APIKEY_SESSION_HUB_FETCH (default off): on a session-cache miss
	// (or a cleared entry) for an API key's user, read the user from the auth hub by user id as the Node
	// app does (getSessionUserById; auth.Resolver.HubByID) instead of falling back (`session-cache-miss`).
	// The fetch goes to AUTH_HUB_INTERNAL_URL, else AUTH_JWT_ISSUER, with AuthInternalToken. Never wired
	// in eval mode, or without the secret or a hub base (the miss then falls back as with it off).
	APIKeySessionHubFetch bool
	// AuthInternalToken is AUTH_INTERNAL_TOKEN (same var as the Node app, which presents it on the same
	// call), read only with APIKeySessionHubFetch. Never logged: only whether it is set.
	AuthInternalToken string
	// ParityReplaySecret is the key of the signed key replays' proof (FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS,
	// server.ServeParity.KeyReplaySecret): FEED_GO_PARITY_REPLAY_SECRET, a secret only this service and the
	// Node app hold, else AUTH_INTERNAL_TOKEN (the service credential both already hold). Read whatever
	// other switches say (unlike AuthInternalToken), so turning off FEED_GO_APIKEY_SESSION_HUB_FETCH does not
	// unset it. ParityReplaySecretSource names which one it came from ("" for neither). Never logged.
	ParityReplaySecret       string
	ParityReplaySecretSource string
	// BearerLastUsedWrite is FEED_GO_BEARER_LAST_USED_WRITE (default off): make the hourly API-key
	// `lastUsedAt` write the app makes (auth.APIKeys.LastUsed: its Redis claim, then the row update, fire
	// and forget) and answer, instead of falling back (`bearer-last-used`). Needs FEED_GO_BEARER_AUTH
	// and APIKeyWriteDatabaseURL, or Load fails. Never wired in eval mode.
	BearerLastUsedWrite bool
	// RecordAPIKeyClientSignal is FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL (default off): record the app's
	// API-key client signals (src/server/auth/api-key-client-signals.ts) for the public requests whose
	// personal API key this service reads, on the cache cluster with the app's keys
	// (auth.Resolver.ClientSignals; DESIGN.md §4.2.1). Each signal also needs the app's own threshold
	// variable, read only with the switch on. Needs FEED_GO_BEARER_AUTH, or Load fails. Never wired in
	// eval mode or with a frozen clock.
	RecordAPIKeyClientSignal bool
	// APIKeyClientAccountsThreshold is API_KEY_CLIENT_ACCOUNTS_THRESHOLD and
	// APIKeyRejectedClientThreshold API_KEY_REJECTED_CLIENT_THRESHOLD (the app's variables, read as its
	// server schema reads them: blank is unset, 0 here; otherwise an integer of at least 2, or Load
	// fails), read only with RecordAPIKeyClientSignal.
	APIKeyClientAccountsThreshold int
	APIKeyRejectedClientThreshold int
	// APIKeyClientAccountsWindow is API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS (the app's variable): the
	// multi-account signal's window, read as the app's server schema reads it (unset or empty: 0, the
	// one-hour window; otherwise a whole number of minutes from 60 to 3600, or Load fails), read only
	// with RecordAPIKeyClientSignal.
	APIKeyClientAccountsWindow time.Duration
	// APIKeyAuthIPThreshold, APIKeyAuthNetThreshold, APIKeyAuthWindow and APIKeyAuthCooldown are the
	// failed-API-key-authentication throttle's limits (auth.KeyThrottle), the app's variables
	// API_KEY_AUTH_FAILURE_IP_THRESHOLD (30), _NET_THRESHOLD (100), _WINDOW_SECONDS (600) and
	// _COOLDOWN_SECONDS (1800), read as its server schema reads them (unset or empty: the default;
	// otherwise an integer of at least 1, or Load fails). The throttle itself is the app's Flipt flag
	// api-key-auth-throttle, read only with FLIPT_URL and FEED_GO_BEARER_AUTH; never in eval mode.
	APIKeyAuthIPThreshold, APIKeyAuthNetThreshold int
	APIKeyAuthWindow, APIKeyAuthCooldown          time.Duration
	// TRPCCallerLimit is FEED_GO_TRPC_CALLER_LIMIT (DESIGN.md §4.2.4): off (the default, unset or empty)
	// counts nothing; log counts the public tRPC calls this service answers against the app's signed-in
	// caller rate limit, on the same cache-cluster counters, and never refuses one, whatever the app's flag
	// says; flag follows the app's trpc-caller-rate-limit flag (needs FLIPT_URL), refusing a call over a
	// limit when it enforces. Any other value fails Load. Never in eval mode.
	TRPCCallerLimit string
	// TRPCCallerLimitEnforceDeadline is the app's TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS (500 ms; unset or
	// empty is the default, otherwise an integer from 1 to 1000, or Load fails): how long an enforcing
	// count may hold a call before it is admitted uncounted.
	TRPCCallerLimitEnforceDeadline time.Duration
	// APIKeyWriteDatabaseURL is FEED_GO_API_KEY_WRITE_DATABASE_URL, read only with BearerLastUsedWrite:
	// the primary, through a login allowed exactly that write (UPDATE of "ApiKey"."lastUsedAt", and
	// SELECT of "id" for its WHERE). Its own variable: the primary login DATABASE_URL names is read-only.
	APIKeyWriteDatabaseURL string

	// RevocationMarkerCache is SESSION_REVOCATION_CACHE (default on; off|0|false turns it off, as
	// isEnvSwitchOn): a failed revocation read still denies a revocation this process has already read.
	RevocationMarkerCache bool

	// System redis through its Sentinels (internal/sysredis). Same names and precedence as the
	// Node app: a non-empty REDIS_SYS_SENTINELS selects Sentinel mode, else REDIS_SYS_URL is used.
	RedisSysSentinels        string // REDIS_SYS_SENTINELS: comma-separated host[:port]
	RedisSysSentinelName     string // REDIS_SYS_SENTINEL_NAME: master group, required with SENTINELS
	RedisSysSentinelPassword string // REDIS_SYS_SENTINEL_PASSWORD: only if Sentinel auth is on

	// DBMaxConns is FEED_GO_DB_MAX_CONNS: the replica pool's connection ceiling (0 = dbpool default).
	// A pool_max_conns in the database URL wins (internal/dbpool).
	DBMaxConns int

	// ModerationAccountID is CIVITAI_MODERATION_USER_ID: the shared moderation account, refused as a
	// session (0 when unset or not a positive integer; the reserved username is refused regardless).
	ModerationAccountID int
	// RequestBudget is FEED_GO_REQUEST_BUDGET_MS: the deadline of one computation, served
	// or shadow. Past it the request falls back (reason `deadline`); a partial answer is never sent.
	RequestBudget time.Duration
	// ShutdownDelay is FEED_GO_SHUTDOWN_DELAY_MS (default 10 s; 0 = none, negative or junk = default):
	// how long, after SIGTERM, /readyz answers 503 while every listener keeps serving, before the
	// listeners close and drain. The 503 removes the pod from rotation early only when the readiness
	// probe reads /readyz with period × failure threshold inside this delay; otherwise the delay alone
	// keeps the pod answering. The pod's termination grace must exceed any pre-stop hook + this + 15 s
	// (DESIGN.md §6.1 Shutdown).
	ShutdownDelay time.Duration
	// MaxInFlight is FEED_GO_MAX_IN_FLIGHT: the public requests one pod computes at once. Past it a
	// request is not computed but proxied to the Node app (fallback reason `bulkhead`). 0 = not set
	// explicitly (unset, zero, negative or junk): the cap is then the replica pool's connection ceiling
	// (server.ResolveMaxInFlight). There is no unlimited setting.
	MaxInFlight int
	// CompletionConcurrency is FEED_GO_COMPLETION_CONCURRENCY: the lazy-post-images completion
	// fetches one request runs at once. The default is sized for shadow load; serving may want more.
	CompletionConcurrency int
	// GalleryServeInputScheduled is FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED (default off): compute an
	// `image.getImagesAsPostsInfinite` request with `scheduled` (feed.GalleryPorts). Off, such a
	// request is the `input-scheduled` fallback, as before the port.
	GalleryServeInputScheduled bool
	// GalleryServeInputPostID is FEED_GO_GALLERY_SERVE_INPUT_POST_ID (default off): compute an
	// `image.getImagesAsPostsInfinite` request with `postId` (feed.GalleryPorts). Off, such a request is
	// the `input-postId` fallback, as before the port.
	GalleryServeInputPostID bool
	// GalleryServeStrippedKeys is FEED_GO_GALLERY_SERVE_STRIPPED_KEYS (default off): read the keys zod
	// strips from the gallery's input (feed.GalleryPorts.StrippedKeys) as absent. Off, each is the
	// `input-unknown-key` fallback, as before the port.
	GalleryServeStrippedKeys bool
	// GalleryServeInputHidden is FEED_GO_GALLERY_SERVE_INPUT_HIDDEN (default off): compute an
	// `image.getImagesAsPostsInfinite` request with `hidden: true` (feed.GalleryPorts), the model owner's
	// view of the images it hides. Off, such a request is the `input-hidden` fallback, as before the port.
	GalleryServeInputHidden bool
	// GalleryServeInputUser is FEED_GO_GALLERY_SERVE_INPUT_USER (default off): compute an
	// `image.getImagesAsPostsInfinite` request with `userId` or `username`, the creator scope
	// (feed.GalleryPorts.Creator). Off, either is its `input-<key>` fallback, as before the port.
	GalleryServeInputUser bool
	// GalleryServeGallerySettingsMiss is FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS (default off): an
	// `image.getImagesAsPostsInfinite` model gallery whose gallery-settings key is absent is rebuilt as
	// Node rebuilds it (feed.GalleryPorts.SettingsMiss; needs FEED_GO_COMPUTE_MISSES, and `gallery-settings`
	// in FEED_GO_CACHE_WRITEBACK, without which the miss still falls back). Off, it is the
	// `gallery-settings-miss` fallback, as before the port.
	GalleryServeGallerySettingsMiss bool
	// GalleryServeFilterKeys is FEED_GO_GALLERY_SERVE_FILTER_KEYS (default off): compute an
	// `image.getImagesAsPostsInfinite` request carrying the gallery filter store's `followed`,
	// `notPublished`, `pending`, `poiOnly`, `minorOnly`, `baseModels` or `newCreators` (feed.GalleryPorts.FilterKeys). Off, each is
	// its `input-<key>` fallback, as before the port.
	GalleryServeFilterKeys bool
	// GalleryAnswerUnmappedSorts is FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS (default off): an
	// `image.getImagesAsPostsInfinite` request sorted Random or Recently Added is answered with the app's
	// 400 (`Sort "<sort>" is not supported`, or on a version's first page with pinned or sponsored posts
	// `<sort> sort requires a collectionId`) on the feed path (feed.GalleryPorts.UnmappedSorts).
	// Off, it is the `input-sort` fallback, as before the port.
	GalleryAnswerUnmappedSorts bool
	// JWKSRefresh is FEED_GO_JWKS_REFRESH_MS: how often the signing keys are
	// refetched, so a key the auth hub removed stops verifying without a restart.
	JWKSRefresh time.Duration
	// JWKSMaxStaleness is FEED_GO_JWKS_MAX_STALENESS_MS (default 3 × JWKSRefresh): how long the last
	// good key set is kept while refreshes fail; past it sessions verify as signed out.
	JWKSMaxStaleness time.Duration

	// ComputeMisses is FEED_GO_COMPUTE_MISSES (default on): answer the misses of the per-entity caches
	// Node fills on read (user cosmetics, image frames, event decorations) with the Node
	// lookup's own query instead of falling back. Off restores the fallbacks.
	ComputeMisses bool
	// ComputeImageResourcesMiss is FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS (default OFF): compute the
	// public images endpoint's image-resources misses from the replica (hydrate.MissImageResources,
	// still only with ComputeMisses and while image-resource-use-write is known off). Its own switch,
	// so that one computation can be killed without FEED_GO_COMPUTE_MISSES=false (every endpoint's)
	// or a Flipt flip; off, those misses fall back (`image-resources-miss`) and the flag is not read.
	ComputeImageResourcesMiss bool
	// CacheWriteBack is FEED_GO_CACHE_WRITEBACK (default none): the caches whose computed misses are
	// written back to the cache cluster exactly as the Node lookup writes them, as a comma-separated
	// list of hydrate.WriteCaches names (hydrate.ParseWriteBack; an unknown name, the old true/false
	// included, fails Load). A cache not listed is never written by this service.
	CacheWriteBack hydrate.WriteSet
	// CacheWriteLogPerMinute is FEED_GO_CACHE_WRITE_LOG_PER_MIN (default 0 = off): `cache write` log
	// lines per (cache, result) per minute (hydrate.WriteLog).
	CacheWriteLogPerMinute int
	// FrameCacheNegative is FEED_GO_FRAME_CACHE_NEGATIVE: the `frame-cache-negative` flag's value
	// (default off, as Node reads an unknown flag): whether the frame cache's notFound markers are live.
	FrameCacheNegative bool
	// PrimaryDatabaseURL is DATABASE_URL, the primary (Node's dbWrite), read only when CacheWriteBack
	// holds a cache whose lookup reads it (hydrate.PrimaryCaches: the frame, event-decoration,
	// version-images and model-data lookups then read it as Node's do; DESIGN.md §3.1), or when
	// RemixGalleryServeVisibility or ServePlacementSpace is on (the target, space and subscription reads
	// Node sends there), or V1ModelVersionsServeRegionEtag (the `etag` query's replication status).
	PrimaryDatabaseURL string
	// PrimaryMaxConns is FEED_GO_PRIMARY_MAX_CONNS: the primary pool's connection ceiling, per pod.
	// Unset, zero, negative or junk is DefaultPrimaryMaxConns. A pool_max_conns in DATABASE_URL wins
	// (internal/dbpool).
	PrimaryMaxConns int

	// The ClickHouse reader the image metric-hash misses are computed with (DESIGN.md §3.1), from this
	// service's OWN variables only: FEED_GO_CLICKHOUSE_HOST (the HTTP(S) endpoint),
	// FEED_GO_CLICKHOUSE_USERNAME, FEED_GO_CLICKHOUSE_PASSWORD, for a dedicated SELECT-only login. Read
	// only with ComputeMisses, and only when the host and the username are both set (Node's
	// shouldConnect, over these names); otherwise those misses fall back (`metrics-miss`). The app's
	// CLICKHOUSE_HOST / CLICKHOUSE_USERNAME / CLICKHOUSE_PASSWORD are deliberately never read: the
	// shared app config carries them (the app's read-write login) into this service's environment, and
	// they must not switch the reader on.
	ClickHouseURL, ClickHouseUsername, ClickHousePassword string
	// ClickHouseTimeout is FEED_GO_CLICKHOUSE_TIMEOUT_MS (default 2000): the bound of one page's
	// metrics lookup, at most half of RequestBudget. Past it the page falls back. The lookup also holds
	// it under Node's own budget (hydrate's metricsTimeoutMax), whatever this says.
	ClickHouseTimeout time.Duration
	// MetricsLockWait is FEED_GO_METRICS_LOCK_WAIT_MS (default 500): how long the metrics lookup waits
	// on a populate lock another process holds before the page falls back (`metrics-miss-failed`). It
	// bounds only that wait, not this service's own ClickHouse read (ClickHouseTimeout). Unset, zero,
	// negative or not an integer is the default, as for every FEED_GO_*_MS variable.
	MetricsLockWait time.Duration
	// AsPostsMetricsFullWait is FEED_GO_AS_POSTS_METRICS_FULL_WAIT (default off): on the public
	// image.getImagesAsPostsInfinite route, a metrics lookup whose wait on another process's populate
	// lock ran out (MetricsLockWait) keeps re-reading to Node's own budget (3 s from the lookup's
	// start) and answers as Node does then: the counts of each image whose hash landed, statsUnknown
	// for the rest (server.Server.AsPostsMetricsFullWait). Off, it is the `metrics-miss-failed`
	// fallback, as before. Needs the miss computation and its ClickHouse reader.
	AsPostsMetricsFullWait bool
	// AsPostsFeedHydrateRetry is FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY (default off): read an empty
	// gallery feed hydrate once more after a pause (server.Server.AsPostsHydrateEmptyRetry). Off, it is
	// the `feed-hydrate-empty` fallback, as before.
	AsPostsFeedHydrateRetry bool
	// MetricsFullWaitMax is FEED_GO_METRICS_FULL_WAIT_MAX (default hydrate.DefaultMetricsFullWaitMax, 4;
	// unset, zero, negative or junk is the default): the full waits one process holds at once, each
	// holding its request's bulkhead slot for up to 3 s. A wait past it falls back
	// (`metrics-full-wait-busy`). Read only with AsPostsMetricsFullWait.
	MetricsFullWaitMax int
	// ClickHouseMaxInFlight is FEED_GO_CLICKHOUSE_MAX_IN_FLIGHT (default 4): the ClickHouse reads one
	// pod sends at once; a read past it falls back at once (`metrics-miss-failed`).
	ClickHouseMaxInFlight int

	// The dedicated ClickHouse for entity metrics, which the image metric-hash populate reads instead
	// of the reader above only while the `image-metrics-dedicated-clickhouse` Flipt flag is on
	// (hydrate.MissCompute.MetricsClickHouse). The same variables as the Node app's (#9780), so one
	// secret feeds both runtimes: CLICKHOUSE_METRICS_HOST (the full URL, protocol and port included),
	// CLICKHOUSE_METRICS_USERNAME, CLICKHOUSE_METRICS_PASSWORD. Read only with ComputeMisses, and only
	// when the host and the username are both set; the password is this server's alone (unset is
	// empty, never another login's). Unset: no second reader, and every populate reads the reader above.
	MetricsClickHouseURL, MetricsClickHouseUsername, MetricsClickHousePassword string
	// MetricsClickHouseRequestTimeout is CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS (default 10000): the
	// bound of one request to the dedicated server, so a hung one releases its read slot and the
	// populate locks within seconds (a write-back populate is otherwise bounded only by its own minute).
	MetricsClickHouseRequestTimeout time.Duration

	// The Flipt server, under the Node app's names (packages/civitai-flipt/src/env.ts): FLIPT_URL,
	// FLIPT_FETCHER_SECRET, FLIPT_ENVIRONMENT (default civitai-app). Always read. The
	// `image-metrics-dedicated-clickhouse` flag is read from it only when the dedicated reader is
	// configured (with FLIPT_URL unset it reads off); the per-viewer `personal-hot-lead` flag on
	// model.getAll whenever it is set (with FLIPT_URL unset every page that flag could lead falls back).
	FliptURL, FliptClientToken, FliptEnvironment string
	// FliptDeploymentID is FLIPT_DEPLOYMENT_ID: the `deploymentId` targeting property the Node app's
	// buildFliptContext adds when it is set ("" = none).
	FliptDeploymentID string

	// AllowedOriginHosts is the app's allowedOriginHosts (src/server/utils/origin-helpers.ts): every
	// SERVER_DOMAIN_* host and alias, each TRPC_ORIGINS entry's host, and NEXTAUTH_URL's host.
	AllowedOriginHosts map[string]bool
	// PreviewOriginSuffixes is FEED_GO_PREVIEW_ORIGIN_SUFFIXES (ParsePreviewOriginSuffixes): host
	// suffixes, each starting with a dot, whose proper subdomains the origin allow-list also holds
	// (OriginHostAllowed). It exists for PR preview deployments that forward their tRPC calls to a
	// shared feed-go: each preview's per-PR host is its own NEXTAUTH_URL, so the preview's app accepts
	// it, but it is in no exact-host list here. Set it only on the deployment that serves those
	// forwards. Empty (the default) = the exact hosts alone.
	PreviewOriginSuffixes []string

	// Tracing is the OpenTelemetry tracing environment (tracing.FromEnv: FEED_GO_OTEL_ENABLED,
	// OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_SERVICE_NAME, OTEL_TRACES_SAMPLE_RATIO). Off by default.
	Tracing tracing.Config
	// FallbackLogPerMinute is FEED_GO_FALLBACK_LOG_PER_MIN (default 0 = off): fallback log lines per
	// (mode, endpoint, reason) per minute (server.EventLog; DESIGN.md §10.3).
	FallbackLogPerMinute int
	// ErrorLogPerMinute is FEED_GO_ERROR_LOG_PER_MIN (default 60): compute-error and proxy-error log
	// lines per (mode, endpoint) per minute.
	ErrorLogPerMinute int
}

// DefaultShutdownDelay is ShutdownDelay when FEED_GO_SHUTDOWN_DELAY_MS is unset.
const DefaultShutdownDelay = 10 * time.Second

// Load reads the environment.
func Load() (*Config, error) {
	c := &Config{
		Addr:             env("FEED_GO_ADDR", ":8080"),
		InternalAddr:     env("FEED_GO_INTERNAL_ADDR", ":9090"),
		DatabaseURL:      firstNonEmpty(os.Getenv("DATAPACKET_DATABASE_RO_URL"), os.Getenv("DATABASE_REPLICA_URL"), os.Getenv("DATABASE_URL")),
		RedisURL:         os.Getenv("REDIS_URL"),
		RedisSysURL:      os.Getenv("REDIS_SYS_URL"),
		RedisCluster:     boolEnv("REDIS_CLUSTER", true),
		ImageQueryCache:  boolEnv("IMAGE_QUERY_CACHING", false),
		AuthIssuer:       os.Getenv("AUTH_JWT_ISSUER"),
		AuthJWKSURI:      os.Getenv("AUTH_JWKS_URI"),
		AuthRequireIat0:  boolEnv("AUTH_REQUIRE_IAT0", false),
		AuthCookieMode:   env("AUTH_SESSION_COOKIE_MODE", "shared"),
		AuthLegacyRead:   LegacyRead(os.Getenv("AUTH_LEGACY_READ")),
		AuthSiteModes:    SiteModes(os.Getenv("AUTH_SESSION_COOKIE_MODE_BY_SITE")),
		FallbackURL:      os.Getenv("FEED_GO_FALLBACK_URL"),
		CreatorPromotion: os.Getenv("FEED_GO_CREATOR_PROMOTIONS"),
		LazyPostImages:   boolEnv("FEED_GO_LAZY_POST_IMAGES", true),
		ImageIndexFeed:   boolEnv("FEED_GO_IMAGE_INDEX_FEED", true),
		FeedServiceURL:   os.Getenv("FEED_SERVICE_URL"),
		DecorationEvents: setEnv("FEED_GO_DECORATION_EVENTS"),
		ShadowWorkers:    intEnv("FEED_GO_SHADOW_WORKERS", 8),

		ServeParityRate: rateEnv("FEED_GO_SERVE_PARITY_SAMPLE_RATE"),

		EvalCapture:           boolEnv("FEED_GO_EVAL_CAPTURE", false),
		EvalCaptureServeRate:  rateEnv("FEED_GO_EVAL_CAPTURE_SERVE_RATE"),
		EvalCaptureShadowRate: rateEnv("FEED_GO_EVAL_CAPTURE_SHADOW_RATE"),

		PrioritizedVersionCache: boolEnv("FEED_GO_PRIORITIZED_VERSION_CACHE", false),

		BaseModelFeedMetrics:             boolEnv("FEED_GO_BASE_MODEL_FEED_METRICS", true),
		ModelImagesSlim:                  boolEnv("FEED_GO_MODEL_IMAGES_SLIM", true),
		CoverageNext:                     boolEnv("FEED_GO_GENERATION_COVERAGE_NEXT", true),
		LoadingOpenToAll:                 boolEnv("FEED_GO_GENERATION_LOADING_OPEN_TO_ALL", true),
		Pprof:                            boolEnv("FEED_GO_PPROF", false),
		HeapDump:                         boolEnv("FEED_GO_HEAP_DUMP", false),
		ServeModelGetAll:                 boolEnv("FEED_GO_SERVE_MODEL_GETALL", false),
		ServeHomeBlock:                   boolEnv("FEED_GO_SERVE_HOME_BLOCK", false),
		HomeBlockServeUserCollections:    boolEnv("FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS", false),
		HomeBlockServeCosmeticShop:       boolEnv("FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP", false),
		RemixGalleryServeCards:           boolEnv("FEED_GO_REMIX_GALLERY_SERVE_CARDS", false),
		RemixGalleryServeVisibility:      boolEnv("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY", false),
		V1ModelVersionsServeRegionEtag:   boolEnv("FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG", false),
		RemixGalleryVisibilityReadTier:   boolEnv("FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER", false),
		RemixGalleryVisibilityServeOwner: boolEnv("FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER", false),
		RemixCardsServePrefsMiss:         boolEnv("FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS", false),
		RemixVisibilityServePrefsMiss:    boolEnv("FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS", false),
		RemixGalleryHostsWriteBack:       boolEnv("FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK", false),
		ResourceSelectServe:              boolEnv("FEED_GO_RESOURCE_SELECT_SERVE", false),
		ResourceSelectServeOfficialPin:   boolEnv("FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN", false),
		ServeCommentSection:              boolEnv("FEED_GO_SERVE_COMMENT_SECTION", false),
		CommentSectionServeOwnerView:     boolEnv("FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW", false),
		CommentSectionServePost:          boolEnv("FEED_GO_COMMENT_SECTION_SERVE_POST", false),
		CommentSectionServeArticle:       boolEnv("FEED_GO_COMMENT_SECTION_SERVE_ARTICLE", false),
		ServeUserCreator:                 boolEnv("FEED_GO_SERVE_USER_CREATOR", false),
		ServeActiveSales:                 boolEnv("FEED_GO_SERVE_ACTIVE_SALES", false),
		ServeStorylinePosts:              boolEnv("FEED_GO_SERVE_STORYLINE_POSTS", false),
		ServeStickerPlacements:           boolEnv("FEED_GO_SERVE_STICKER_PLACEMENTS", false),
		ServeVotableTags:                 boolEnv("FEED_GO_SERVE_VOTABLE_TAGS", false),
		ServeEngagedModels:               boolEnv("FEED_GO_SERVE_ENGAGED_MODELS", false),
		ServeDonationGoal:                boolEnv("FEED_GO_SERVE_DONATION_GOAL", false),
		ServeGenerationData:              boolEnv("FEED_GO_SERVE_GENERATION_DATA", false),
		GenerationDataServeSSR:           boolEnv("FEED_GO_GENERATION_DATA_SERVE_SSR", false),
		ServeAssociated:                  boolEnv("FEED_GO_SERVE_ASSOCIATED", false),
		ServeAssociatedSignedIn:          boolEnv("FEED_GO_SERVE_ASSOCIATED_SIGNED_IN", false),
		GenerationDataResourcesLookup:    boolEnv("FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP", false),
		GenerationDataComfy:              boolEnv("FEED_GO_GENERATION_DATA_COMFY", false),
		GenerationDataOnSite:             boolEnv("FEED_GO_GENERATION_DATA_ON_SITE", false),
		GenerationDataServeMediaCapped:   boolEnv("FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED", false),
		GenerationDataServeAPIKey:        boolEnv("FEED_GO_GENERATION_DATA_SERVE_API_KEY", false),
		GenerationDataServeOAuthKey:      boolEnv("FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY", false),
		ServePlacementSpace:              boolEnv("FEED_GO_SERVE_PLACEMENT_SPACE", false),
		ServeCheckNotifications:          boolEnv("FEED_GO_SERVE_CHECK_NOTIFICATIONS", false),
		ServeLiveNow:                     boolEnv("FEED_GO_SERVE_LIVE_NOW", false),
		ServeSiteStatus:                  boolEnv("FEED_GO_SERVE_SITE_STATUS", false),
		ServeBugLatest:                   boolEnv("FEED_GO_SERVE_BUG_LATEST", false),
		ServeChatUnreadCount:             boolEnv("FEED_GO_SERVE_CHAT_UNREAD_COUNT", false),
		ServeDismissedAnnouncements:      boolEnv("FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS", false),
		ServeStickerCosmetics:            boolEnv("FEED_GO_SERVE_STICKER_COSMETICS", false),
		ServeFreeStanding:                boolEnv("FEED_GO_SERVE_FREE_STANDING", false),
		ServeSearchHydration:             boolEnv("FEED_GO_SERVE_SEARCH_HYDRATION", false),
		ServeEntityCollaborators:         boolEnv("FEED_GO_SERVE_ENTITY_COLLABORATORS", false),
		ServeAuctions:                    boolEnv("FEED_GO_SERVE_AUCTIONS", false),
		ServeFollowedAnnouncements:       boolEnv("FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS", false),
		ServeContestDetails:              boolEnv("FEED_GO_SERVE_CONTEST_DETAILS", false),
		NotificationsEndpoint:            os.Getenv("NOTIFICATIONS_ENDPOINT"),
		NotificationsToken:               os.Getenv("NOTIFICATIONS_TOKEN"),
		UserCreatorServeSSR:              boolEnv("FEED_GO_USER_CREATOR_SERVE_SSR", false),
		UserCreatorServeCacheMiss:        boolEnv("FEED_GO_USER_CREATOR_SERVE_CACHE_MISS", false),
		UserCreatorServeUsername:         boolEnv("FEED_GO_USER_CREATOR_SERVE_USERNAME", false),
		HiddenPrefsServeSSR:              boolEnv("FEED_GO_HIDDEN_PREFS_SERVE_SSR", false),
		HiddenPrefsServeFieldMiss:        boolEnv("FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS", false),
		HiddenPrefsFieldMissWriteBack:    boolEnv("FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK", false),
		ServeInfinite:                    boolEnv("FEED_GO_SERVE_INFINITE", false),
		HandBackOff:                      setEnv("FEED_GO_HANDBACK_OFF"),
		InfiniteServeSortRandom:          boolEnv("FEED_GO_INFINITE_SERVE_SORT_RANDOM", false),
		InfiniteServeGallerySettingsMiss: boolEnv("FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS", false),
		V1ImagesServeGallerySettingsMiss: boolEnv("FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS", false),

		InfiniteServeInputPostIDs:          boolEnv("FEED_GO_INFINITE_SERVE_INPUT_POST_IDS", false),
		InfiniteServeInputHubID:            boolEnv("FEED_GO_INFINITE_SERVE_INPUT_HUB_ID", false),
		InfiniteServeInputNotPublished:     boolEnv("FEED_GO_INFINITE_SERVE_INPUT_NOT_PUBLISHED", false),
		InfiniteServeInputScheduled:        boolEnv("FEED_GO_INFINITE_SERVE_INPUT_SCHEDULED", false),
		InfiniteServeInputJumpTo:           boolEnv("FEED_GO_INFINITE_SERVE_INPUT_JUMP_TO", false),
		InfiniteServeInputIncludeBaseModel: boolEnv("FEED_GO_INFINITE_SERVE_INPUT_INCLUDE_BASE_MODEL", false),
		InfiniteServeInputHidden:           boolEnv("FEED_GO_INFINITE_SERVE_INPUT_HIDDEN", false),
		InfiniteServeInputImageID:          boolEnv("FEED_GO_INFINITE_SERVE_INPUT_IMAGE_ID", false),
		InfiniteServeInputUnknownKey:       boolEnv("FEED_GO_INFINITE_SERVE_INPUT_UNKNOWN_KEY", false),
		InfiniteServeInputNextCursor:       boolEnv("FEED_GO_INFINITE_SERVE_INPUT_NEXT_CURSOR", false),
		InfiniteServeInputWithTags:         boolEnv("FEED_GO_INFINITE_SERVE_INPUT_WITH_TAGS", false),
		InfiniteServeInputClientKeys:       boolEnv("FEED_GO_INFINITE_SERVE_INPUT_CLIENT_KEYS", false),
		InfiniteServeOwnMediaTab:           boolEnv("FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB", false),
		InfiniteNullParity:                 boolEnv("FEED_GO_INFINITE_NULL_PARITY", false),

		InfiniteServeJudgeScore:     boolEnv("FEED_GO_INFINITE_SERVE_JUDGE_SCORE", false),
		InfiniteServeHatTurfIgnored: boolEnv("FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED", false),
		InfiniteServeHatTurf:        boolEnv("FEED_GO_INFINITE_SERVE_HAT_TURF", false),
		InfiniteServeShowcaseMiss:   boolEnv("FEED_GO_INFINITE_SERVE_SHOWCASE_MISS", false),

		V1ImagesServeImageID:    boolEnv("FEED_GO_V1_IMAGES_SERVE_IMAGE_ID", false),
		V1ImagesServeModelOnly:  boolEnv("FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY", false),
		V1ImagesServeTags:       boolEnv("FEED_GO_V1_IMAGES_SERVE_TAGS", false),
		V1ImagesServeBaseModels: boolEnv("FEED_GO_V1_IMAGES_SERVE_BASE_MODELS", false),
		V1ImagesServeWithTags:   boolEnv("FEED_GO_V1_IMAGES_SERVE_WITH_TAGS", false),

		V1ImagesServeRepeatedFilters: boolEnv("FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS", false),
		V1ImagesServeUnmappedSorts:   boolEnv("FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS", false),
		V1ImagesServeHotAsReactions:  boolEnv("FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS", false),
		V1ImagesAnswerRepeatedKey:    boolEnv("FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY", false),
		V1ImagesAnswerInputBool:      boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_BOOL", false),
		V1ImagesAnswerSort:           boolEnv("FEED_GO_V1_IMAGES_ANSWER_SORT", false),
		V1ImagesAnswerBaseModels:     boolEnv("FEED_GO_V1_IMAGES_ANSWER_BASE_MODELS", false),
		V1ImagesAnswerInputNumber:    boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER", false),
		V1ImagesAnswerInputUsername:  boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_USERNAME", false),
		V1ImagesAnswerInputPeriod:    boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_PERIOD", false),
		V1ImagesAnswerInputType:      boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_TYPE", false),
		V1ImagesAnswerInputIDs:       boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS", false),
		V1ImagesAnswerTags:           boolEnv("FEED_GO_V1_IMAGES_ANSWER_TAGS", false),
		V1ImagesAnswerDateCursor:     boolEnv("FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR", false),
		V1ImagesAnswerInputFraction:  boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION", false),
		V1ImagesAnswerInputSpelling:  boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_SPELLING", false),
		V1ImagesAnswerInputRouting:   boolEnv("FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING", false),
		V1ImagesServeOtherMethods:    boolEnv("FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS", false),
		V1ImagesServeCrawlers:        boolEnv("FEED_GO_V1_IMAGES_SERVE_CRAWLERS", false),

		InfiniteAnswerFeedUnavailable:       boolEnv("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE", false),
		InfiniteAnswerFeedUnavailableNoTime: boolEnv("FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME", false),
		NodeTimeoutParity:                   boolEnv("FEED_GO_NODE_TIMEOUT_PARITY", false),
		NodeParityLongInFlight:              positiveIntEnv("FEED_GO_NODE_PARITY_LONG_IN_FLIGHT", 4),
		V1NodeTimeoutParity:                 boolEnv("FEED_GO_V1_NODE_TIMEOUT_PARITY", false),
		ServeCrawlers:                       boolEnv("FEED_GO_SERVE_CRAWLERS", false),
		InfiniteServeCollectionContributor:  boolEnv("FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR", false),
		InfiniteAnswerFeedRefused:           boolEnv("FEED_GO_INFINITE_ANSWER_FEED_REFUSED", false),
		InfiniteServeUsernameMiss:           boolEnv("FEED_GO_INFINITE_SERVE_USERNAME_MISS", false),
		InfiniteAnswerInputSort:             boolEnv("FEED_GO_INFINITE_ANSWER_INPUT_SORT", false),
		InfiniteServeCredential:             boolEnv("FEED_GO_INFINITE_SERVE_CREDENTIAL", false),
		InfiniteServeCredentialPaths:        boolEnv("FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS", false),
		InfiniteAnswerUnknownKey:            boolEnv("FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY", false),
		InfiniteServeOAuthKey:               boolEnv("FEED_GO_INFINITE_SERVE_OAUTH_KEY", false),
		InfiniteOAuthAuditWrite:             boolEnv("FEED_GO_INFINITE_OAUTH_AUDIT_WRITE", false),
		GetAllServeCredential:               boolEnv("FEED_GO_GETALL_SERVE_CREDENTIAL", false),
		InfiniteServeIncludeMetaSelect:      boolEnv("FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT", false),
		V1ImagesIgnoreUnknownKeys:           boolEnv("FEED_GO_V1_IMAGES_IGNORE_UNKNOWN_KEYS", false),

		AnswerRegionBlocked: boolEnv("FEED_GO_ANSWER_REGION_BLOCKED", false),

		V1ModelsAnswerMethod:          boolEnv("FEED_GO_V1_MODELS_ANSWER_METHOD", false),
		V1ModelsIDServeMethods:        boolEnv("FEED_GO_V1_MODELS_ID_SERVE_METHODS", false),
		V1ModelsIDServeBearerSpace:    boolEnv("FEED_GO_V1_MODELS_ID_SERVE_BEARER_SPACE", false),
		V1ModelsIDServeBearerLatin1:   boolEnv("FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1", false),
		V1ModelsIDServeOAuthKey:       boolEnv("FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY", false),
		V1ImagesServeMethods:          boolEnv("FEED_GO_V1_IMAGES_SERVE_METHODS", false),
		V1ModelsAnswerAuthOnly:        boolEnv("FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY", false),
		V1ModelsAnswerPageLimit:       boolEnv("FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT", false),
		V1ImagesAnswerPageLimit:       boolEnv("FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT", false),
		V1ImagesAnswerFeedRefused:     boolEnv("FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED", false),
		V1ImagesAnswerCursor:          boolEnv("FEED_GO_V1_IMAGES_ANSWER_CURSOR", false),
		V1ImagesServeMetaViewer:       boolEnv("FEED_GO_V1_IMAGES_SERVE_META_VIEWER", false),
		V1ImagesAnswerMetaRateLimited: boolEnv("FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED", false),
		V1ImagesServeUsernameMiss:     boolEnv("FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS", false),
		V1ImagesServeFeedHydrateEmpty: boolEnv("FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY", false),
		InfiniteServeFeedHydrateEmpty: boolEnv("FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY", false),
		TRPCAnswerOrigin:              boolEnv("FEED_GO_TRPC_ANSWER_ORIGIN", false),
		TRPCAnswerMalformed:           boolEnv("FEED_GO_TRPC_ANSWER_MALFORMED", false),
		TRPCHandBackNestedUndefined:   boolEnv("FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED", false),
		InfiniteServeInputEnvelope:    boolEnv("FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE", false),
		InfiniteServeBatch:            boolEnv("FEED_GO_INFINITE_SERVE_BATCH", false),
		ServeTRPCBatch:                boolEnv("FEED_GO_SERVE_TRPC_BATCH", false),
		WriteDevalue:                  trpc.WriteDevalueOn(os.Getenv(trpc.WriteDevalueEnv)),
		ImageLocation:                 os.Getenv("NEXT_PUBLIC_IMAGE_LOCATION"),

		GetAllServeInputIDs:                   boolEnv("FEED_GO_GETALL_SERVE_INPUT_IDS", false),
		GetAllServeInputFollowed:              boolEnv("FEED_GO_GETALL_SERVE_INPUT_FOLLOWED", false),
		GetAllServeHidePaid:                   boolEnv("FEED_GO_GETALL_SERVE_HIDE_PAID", false),
		GetAllServeInputNewCreators:           boolEnv("FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS", false),
		GetAllServeInputPublishedRange:        boolEnv("FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE", false),
		GetAllServeUserCosmeticsMiss:          boolEnv("FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS", false),
		GetAllServeMembershipMiss:             boolEnv("FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS", false),
		GetAllServePersonalLeadCursor:         boolEnv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR", false),
		GetAllServePersonalLeadPage1:          boolEnv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1", false),
		GetAllServeInputQuery:                 boolEnv("FEED_GO_GETALL_SERVE_INPUT_QUERY", false),
		GetAllServeInputHidden:                boolEnv("FEED_GO_GETALL_SERVE_INPUT_HIDDEN", false),
		GetAllServeInputSupportsGeneration:    boolEnv("FEED_GO_GETALL_SERVE_INPUT_SUPPORTS_GENERATION", false),
		GetAllServeInputIsFeatured:            boolEnv("FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED", false),
		GetAllServeInputAvailability:          boolEnv("FEED_GO_GETALL_SERVE_INPUT_AVAILABILITY", false),
		GetAllServeInputPage:                  boolEnv("FEED_GO_GETALL_SERVE_INPUT_PAGE", false),
		GetAllServeInputUnknownKey:            boolEnv("FEED_GO_GETALL_SERVE_INPUT_UNKNOWN_KEY", false),
		GetAllServeInputPending:               boolEnv("FEED_GO_GETALL_SERVE_INPUT_PENDING", false),
		GetAllServePersonalLeadCandidatesMiss: boolEnv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS", false),
		GetAllServePersonalLeadHiddenMiss:     boolEnv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS", false),
		GetAllServePersonalLeadFailed:         boolEnv("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED", false),
		GetAllServeInputPoiMinorOnly:          boolEnv("FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY", false),
		GetAllServePrice:                      boolEnv("FEED_GO_GETALL_SERVE_PRICE", false),
		GetAllServeInputDownloadable:          boolEnv("FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE", false),
		GetAllServeInputCreatorQuery:          boolEnv("FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY", false),
		GetAllServeInputCollectionQuery:       boolEnv("FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY", false),
		GetAllServeUsernameMiss:               boolEnv("FEED_GO_GETALL_SERVE_USERNAME_MISS", false),
		GetAllAnswerUnknownKey:                boolEnv("FEED_GO_GETALL_ANSWER_UNKNOWN_KEY", false),
		GetAllServePendingHeld:                boolEnv("FEED_GO_GETALL_SERVE_PENDING_HELD", false),
		GetAllHandBackPendingHeld:             boolEnv("FEED_GO_GETALL_HANDBACK_PENDING_HELD", false),
		GetAllServeLevelAbsent:                boolEnv("FEED_GO_GETALL_SERVE_LEVEL_ABSENT", false),
		GetAllNullParity:                      boolEnv("FEED_GO_GETALL_NULL_PARITY", false),
		GetAllServeSortRecentlyAdded:          boolEnv("FEED_GO_GETALL_SERVE_SORT_RECENTLY_ADDED", false),
		GetAllServeGallerySettingsMiss:        boolEnv("FEED_GO_GETALL_SERVE_GALLERY_SETTINGS_MISS", false),
		TierMetadataKey:                       tierMetadataKey(),
		InfiniteServeInputPublishedOnly:       boolEnv("FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY", false),
		GalleryServeInputScheduled:            boolEnv("FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED", false),
		GalleryServeInputPostID:               boolEnv("FEED_GO_GALLERY_SERVE_INPUT_POST_ID", false),
		GalleryServeStrippedKeys:              boolEnv("FEED_GO_GALLERY_SERVE_STRIPPED_KEYS", false),
		GalleryServeInputHidden:               boolEnv("FEED_GO_GALLERY_SERVE_INPUT_HIDDEN", false),
		GalleryServeInputUser:                 boolEnv("FEED_GO_GALLERY_SERVE_INPUT_USER", false),
		GalleryServeGallerySettingsMiss:       boolEnv("FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS", false),
		GalleryServeFilterKeys:                boolEnv("FEED_GO_GALLERY_SERVE_FILTER_KEYS", false),
		GalleryAnswerUnmappedSorts:            boolEnv("FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS", false),

		RedisSysSentinels:        os.Getenv("REDIS_SYS_SENTINELS"),
		RedisSysSentinelName:     os.Getenv("REDIS_SYS_SENTINEL_NAME"),
		RedisSysSentinelPassword: os.Getenv("REDIS_SYS_SENTINEL_PASSWORD"),
	}
	if ns := os.Getenv("CACHE_KEY_NAMESPACE"); ns != "" {
		c.CacheKeyPrefix = ns + ":"
	}
	ms := intEnv("REDIS_SYS_READ_TIMEOUT_MS", 1000)
	c.SysReadTimeout = time.Duration(ms) * time.Millisecond
	c.RevocationMarkerCache = envSwitchOn(os.Getenv("SESSION_REVOCATION_CACHE"))
	c.SessionHubFetch = boolEnv("FEED_GO_SESSION_HUB_FETCH", false)
	c.AuthHubInternalURL = os.Getenv("AUTH_HUB_INTERNAL_URL")
	c.ParityReplaySecret, c.ParityReplaySecretSource = ParityReplaySecret(os.Getenv)
	if c.APIKeySessionHubFetch = boolEnv("FEED_GO_APIKEY_SESSION_HUB_FETCH", false); c.APIKeySessionHubFetch {
		c.AuthInternalToken = os.Getenv("AUTH_INTERNAL_TOKEN")
	}
	if c.BearerLastUsedWrite = boolEnv("FEED_GO_BEARER_LAST_USED_WRITE", false); c.BearerLastUsedWrite {
		c.APIKeyWriteDatabaseURL = os.Getenv("FEED_GO_API_KEY_WRITE_DATABASE_URL")
	}
	if c.RecordAPIKeyClientSignal = boolEnv("FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL", false); c.RecordAPIKeyClientSignal {
		var err error
		if c.APIKeyClientAccountsThreshold, err = signalThreshold("API_KEY_CLIENT_ACCOUNTS_THRESHOLD"); err != nil {
			return nil, err
		}
		if c.APIKeyRejectedClientThreshold, err = signalThreshold("API_KEY_REJECTED_CLIENT_THRESHOLD"); err != nil {
			return nil, err
		}
		if c.APIKeyClientAccountsWindow, err = signalWindow("API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS"); err != nil {
			return nil, err
		}
	}
	clMode, err := callerLimitMode()
	if err != nil {
		return nil, err
	}
	c.TRPCCallerLimit = clMode
	deadline, err := callerLimitDeadline()
	if err != nil {
		return nil, err
	}
	c.TRPCCallerLimitEnforceDeadline = deadline
	for _, l := range []struct {
		key string
		def int
		n   *int
	}{
		{"API_KEY_AUTH_FAILURE_IP_THRESHOLD", 30, &c.APIKeyAuthIPThreshold},
		{"API_KEY_AUTH_FAILURE_NET_THRESHOLD", 100, &c.APIKeyAuthNetThreshold},
	} {
		n, err := appIntString(l.key, l.def)
		if err != nil {
			return nil, err
		}
		*l.n = n
	}
	for _, l := range []struct {
		key string
		def int
		d   *time.Duration
	}{
		{"API_KEY_AUTH_FAILURE_WINDOW_SECONDS", 600, &c.APIKeyAuthWindow},
		{"API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS", 1800, &c.APIKeyAuthCooldown},
	} {
		n, err := appIntString(l.key, l.def)
		if err != nil {
			return nil, err
		}
		*l.d = time.Duration(n) * time.Second
	}
	if c.BearerAuth = boolEnv("FEED_GO_BEARER_AUTH", false); c.BearerAuth {
		c.APIKeySecret = os.Getenv("NEXTAUTH_SECRET")
		c.OrchestratorServiceToken = os.Getenv("ORCHESTRATOR_SERVICE_TOKEN")
	}
	c.BearerKeyMissFill = boolEnv("FEED_GO_BEARER_KEY_MISS_FILL", false)
	c.BearerKeyMissFillConcurrency = max(intEnv("FEED_GO_BEARER_KEY_MISS_FILL_CONCURRENCY", 0), 0)
	c.BearerKeyHashRequired = boolEnv("FEED_GO_BEARER_KEY_HASH_REQUIRED", false)
	c.Hosts = browsing.HostColors{}
	c.HostPrimaries = map[string]string{}
	for _, color := range []string{"green", "blue", "red"} {
		up := strings.ToUpper(color)
		var hosts []string
		if h := os.Getenv("SERVER_DOMAIN_" + up); h != "" {
			hosts = append(hosts, h)
			c.HostPrimaries[color] = strings.ToLower(h)
		}
		hosts = append(hosts, list(os.Getenv("SERVER_DOMAIN_"+up+"_ALIASES"))...)
		c.Hosts[color] = hosts
	}
	c.DBMaxConns = intEnv("FEED_GO_DB_MAX_CONNS", 0)
	c.RequestBudget = time.Duration(positiveIntEnv("FEED_GO_REQUEST_BUDGET_MS", 6000)) * time.Millisecond
	c.ShutdownDelay = DefaultShutdownDelay
	if n := intEnv("FEED_GO_SHUTDOWN_DELAY_MS", -1); n >= 0 {
		c.ShutdownDelay = time.Duration(n) * time.Millisecond
	}
	c.MaxInFlight = positiveIntEnv("FEED_GO_MAX_IN_FLIGHT", 0)
	c.CompletionConcurrency = positiveIntEnv("FEED_GO_COMPLETION_CONCURRENCY", 4)
	c.JWKSRefresh = time.Duration(positiveIntEnv("FEED_GO_JWKS_REFRESH_MS", 600_000)) * time.Millisecond
	c.JWKSMaxStaleness = time.Duration(positiveIntEnv("FEED_GO_JWKS_MAX_STALENESS_MS", 3*int(c.JWKSRefresh/time.Millisecond))) * time.Millisecond
	if n := intEnv("CIVITAI_MODERATION_USER_ID", 0); n > 0 {
		c.ModerationAccountID = n
	}
	c.ComputeMisses = boolEnv("FEED_GO_COMPUTE_MISSES", true)
	c.ComputeImageResourcesMiss = boolEnv("FEED_GO_COMPUTE_IMAGE_RESOURCES_MISS", false)
	writeBack, err := hydrate.ParseWriteBack(os.Getenv("FEED_GO_CACHE_WRITEBACK"))
	if err != nil {
		return nil, err
	}
	c.CacheWriteBack = writeBack
	parityRates, err := ParseParityRates(os.Getenv("FEED_GO_SERVE_PARITY_ENDPOINT_RATES"))
	if err != nil {
		return nil, err
	}
	c.ServeParityRates = parityRates
	c.CacheWriteLogPerMinute = max(intEnv("FEED_GO_CACHE_WRITE_LOG_PER_MIN", 0), 0)
	c.FrameCacheNegative = boolEnv("FEED_GO_FRAME_CACHE_NEGATIVE", false)
	if c.CacheWriteBack.NeedsPrimary() || c.RemixGalleryServeVisibility || c.ServePlacementSpace || c.V1ModelVersionsServeRegionEtag {
		c.PrimaryDatabaseURL = os.Getenv("DATABASE_URL")
	}
	c.PrimaryMaxConns = DefaultPrimaryMaxConns
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("FEED_GO_PRIMARY_MAX_CONNS"))); err == nil && n > 0 {
		c.PrimaryMaxConns = n
	}
	if c.ComputeMisses && os.Getenv("FEED_GO_CLICKHOUSE_HOST") != "" && os.Getenv("FEED_GO_CLICKHOUSE_USERNAME") != "" {
		c.ClickHouseURL = os.Getenv("FEED_GO_CLICKHOUSE_HOST")
		c.ClickHouseUsername = os.Getenv("FEED_GO_CLICKHOUSE_USERNAME")
		c.ClickHousePassword = os.Getenv("FEED_GO_CLICKHOUSE_PASSWORD")
	}
	c.ClickHouseTimeout = min(time.Duration(positiveIntEnv("FEED_GO_CLICKHOUSE_TIMEOUT_MS", 2000))*time.Millisecond, c.RequestBudget/2)
	c.MetricsLockWait = time.Duration(positiveIntEnv("FEED_GO_METRICS_LOCK_WAIT_MS", 500)) * time.Millisecond
	c.AsPostsFeedHydrateRetry = boolEnv("FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY", false)
	if c.AsPostsMetricsFullWait = boolEnv("FEED_GO_AS_POSTS_METRICS_FULL_WAIT", false); c.AsPostsMetricsFullWait {
		c.MetricsFullWaitMax = positiveIntEnv("FEED_GO_METRICS_FULL_WAIT_MAX", hydrate.DefaultMetricsFullWaitMax)
	}
	c.ClickHouseMaxInFlight = positiveIntEnv("FEED_GO_CLICKHOUSE_MAX_IN_FLIGHT", 4)
	if c.ComputeMisses && os.Getenv("CLICKHOUSE_METRICS_HOST") != "" && os.Getenv("CLICKHOUSE_METRICS_USERNAME") != "" {
		c.MetricsClickHouseURL = os.Getenv("CLICKHOUSE_METRICS_HOST")
		c.MetricsClickHouseUsername = os.Getenv("CLICKHOUSE_METRICS_USERNAME")
		c.MetricsClickHousePassword = os.Getenv("CLICKHOUSE_METRICS_PASSWORD")
	}
	c.FliptURL = os.Getenv("FLIPT_URL")
	c.FliptClientToken = os.Getenv("FLIPT_FETCHER_SECRET")
	c.FliptEnvironment = env("FLIPT_ENVIRONMENT", "civitai-app")
	c.FliptDeploymentID = os.Getenv("FLIPT_DEPLOYMENT_ID")
	c.MetricsClickHouseRequestTimeout = time.Duration(positiveIntEnv("CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS", 10_000)) * time.Millisecond
	c.AllowedOriginHosts = AllowedOriginHosts(c.Hosts, list(os.Getenv("TRPC_ORIGINS")), os.Getenv("NEXTAUTH_URL"))
	if c.PreviewOriginSuffixes, err = ParsePreviewOriginSuffixes(os.Getenv("FEED_GO_PREVIEW_ORIGIN_SUFFIXES")); err != nil {
		return nil, err
	}
	c.Tracing = tracing.FromEnv(os.Getenv)
	c.FallbackLogPerMinute = max(intEnv("FEED_GO_FALLBACK_LOG_PER_MIN", 0), 0)
	c.ErrorLogPerMinute = positiveIntEnv("FEED_GO_ERROR_LOG_PER_MIN", 60)
	eval, err := LoadEval(os.Getenv)
	if err != nil {
		return nil, err
	}
	c.Eval = eval
	// Eval mode opens no primary and wires no key-miss fill: a switch that needs either is forced off
	// here, before the validators below would refuse it (evalforce.go).
	if c.EvalForcedOff, err = c.forceEvalOff(nil); err != nil {
		return nil, err
	}
	rules, err := ParseRegionRules(os.Getenv("REGION_RESTRICTION_CONFIG"))
	if err != nil {
		return nil, err
	}
	c.RegionRules = rules
	if c.RegionBlockRules, err = RegionBlockRules(os.Getenv("REGION_BLOCK_CONFIG")); err != nil {
		return nil, err
	}
	if c.DatabaseURL == "" {
		return nil, errors.New("DATAPACKET_DATABASE_RO_URL, DATABASE_REPLICA_URL or DATABASE_URL is required")
	}
	if c.HeapDumpThresholdMiB, err = heapDumpThresholdMiB(c.HeapDump); err != nil {
		return nil, err
	}
	if c.EvalCapture {
		c.EvalClickHouseURL = os.Getenv("FEED_GO_EVAL_CLICKHOUSE_URL")
		c.EvalClickHouseUser = os.Getenv("FEED_GO_EVAL_CLICKHOUSE_USER")
		c.EvalClickHousePassword = os.Getenv("FEED_GO_EVAL_CLICKHOUSE_PASSWORD")
		if c.EvalClickHouseURL == "" || c.EvalClickHouseUser == "" || c.EvalClickHousePassword == "" {
			return nil, errors.New("FEED_GO_EVAL_CAPTURE needs FEED_GO_EVAL_CLICKHOUSE_URL, FEED_GO_EVAL_CLICKHOUSE_USER and FEED_GO_EVAL_CLICKHOUSE_PASSWORD")
		}
	}
	if c.CacheWriteBack.NeedsPrimary() && c.PrimaryDatabaseURL == "" {
		return nil, errors.New("FEED_GO_CACHE_WRITEBACK needs DATABASE_URL for " + strings.Join(primaryWrites(c.CacheWriteBack), ",") +
			" (the primary those lookups read)")
	}
	if c.RemixGalleryServeVisibility && c.PrimaryDatabaseURL == "" {
		return nil, errors.New("FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY needs DATABASE_URL (the primary its target, space and subscription reads use)")
	}
	if c.V1ModelVersionsServeRegionEtag && c.PrimaryDatabaseURL == "" {
		return nil, errors.New("FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG needs DATABASE_URL (the primary the `etag` query's replication-status read uses)")
	}
	if c.ServePlacementSpace && c.PrimaryDatabaseURL == "" {
		return nil, errors.New("FEED_GO_SERVE_PLACEMENT_SPACE needs DATABASE_URL (the primary its target, space and subscription reads use)")
	}
	if err := c.ValidateGetAllPersonalLeadHiddenMiss(); err != nil {
		return nil, err
	}
	if err := c.ValidateV1ImagesGallerySettingsMiss(); err != nil {
		return nil, err
	}
	if err := c.ValidateBearerKeyMissFill(); err != nil {
		return nil, err
	}
	if c.RedisURL == "" || c.RedisSysURL == "" {
		return nil, errors.New("REDIS_URL and REDIS_SYS_URL are both required")
	}
	if c.AuthJWKSURI == "" || c.AuthIssuer == "" {
		return nil, errors.New("AUTH_JWKS_URI and AUTH_JWT_ISSUER are required")
	}
	if c.RecordAPIKeyClientSignal && !c.BearerAuth {
		return nil, errors.New("FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL is on without FEED_GO_BEARER_AUTH")
	}
	if c.HiddenPrefsFieldMissWriteBack && !c.HiddenPrefsServeFieldMiss {
		return nil, errors.New("FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK is on without FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS")
	}
	if c.RemixCardsServePrefsMiss && !c.HiddenPrefsFieldMissWriteBack {
		return nil, errors.New("FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS is on without FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK")
	}
	if c.RemixVisibilityServePrefsMiss && !c.HiddenPrefsFieldMissWriteBack {
		return nil, errors.New("FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS is on without FEED_GO_HIDDEN_PREFS_FIELD_MISS_WRITEBACK")
	}
	if c.BearerLastUsedWrite && !c.BearerAuth {
		return nil, errors.New("FEED_GO_BEARER_LAST_USED_WRITE is on without FEED_GO_BEARER_AUTH")
	}
	if c.BearerLastUsedWrite && c.APIKeyWriteDatabaseURL == "" {
		return nil, errors.New("FEED_GO_BEARER_LAST_USED_WRITE is on without FEED_GO_API_KEY_WRITE_DATABASE_URL")
	}
	if c.InfiniteOAuthAuditWrite && !c.BearerLastUsedWrite {
		return nil, errors.New("FEED_GO_INFINITE_OAUTH_AUDIT_WRITE is on without FEED_GO_BEARER_LAST_USED_WRITE (the write database it inserts into)")
	}
	return c, nil
}

// ValidateGetAllPersonalLeadHiddenMiss refuses FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS without
// the primary pool open (OpensPrimary).
func (c *Config) ValidateGetAllPersonalLeadHiddenMiss() error {
	if c.GetAllServePersonalLeadHiddenMiss && !c.OpensPrimary() {
		// The block lists' fill reads the primary (Node's dbWrite) through the pool feed-go opens only
		// for the primary-reading write-back lookups: DATABASE_URL, feed-go's own read-only primary
		// login (never the API-key write login, FEED_GO_API_KEY_WRITE_DATABASE_URL, which reads only
		// "ApiKey"). Without that pool every block-list miss would hand back, so refuse instead.
		return errors.New("FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS needs the primary pool: FEED_GO_COMPUTE_MISSES on" +
			" and FEED_GO_CACHE_WRITEBACK naming a primary-reading cache (" + strings.Join(hydrate.PrimaryCaches, ",") + "), with DATABASE_URL")
	}
	return nil
}

// ValidateV1ImagesGallerySettingsMiss refuses FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS without
// gallery-settings in FEED_GO_CACHE_WRITEBACK.
func (c *Config) ValidateV1ImagesGallerySettingsMiss() error {
	if c.V1ImagesServeGallerySettingsMiss && !c.CacheWriteBack[hydrate.MissGallerySettings] {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS needs gallery-settings in FEED_GO_CACHE_WRITEBACK" +
			" (Node's fallback writes the key; serving without writing would leave it cold for every reader)")
	}
	return nil
}

// ValidateBearerKeyMissFill refuses FEED_GO_BEARER_KEY_MISS_FILL without the key resolver
// (FEED_GO_BEARER_AUTH) or without the primary open: the process opens DATABASE_URL only with the miss
// computation (FEED_GO_COMPUTE_MISSES) and a FEED_GO_CACHE_WRITEBACK cache that reads the primary, and
// the replica will not do (a key created or revoked moments ago must read as the app reads it).
func (c *Config) ValidateBearerKeyMissFill() error {
	if !c.BearerKeyMissFill {
		return nil
	}
	if !c.BearerAuth {
		return errors.New("FEED_GO_BEARER_KEY_MISS_FILL is on without FEED_GO_BEARER_AUTH")
	}
	if !c.ComputeMisses || !c.CacheWriteBack.NeedsPrimary() {
		return errors.New("FEED_GO_BEARER_KEY_MISS_FILL is on without the primary database open: it needs FEED_GO_COMPUTE_MISSES" +
			" and a FEED_GO_CACHE_WRITEBACK cache that reads the primary (DATABASE_URL)")
	}
	return nil
}

// CookieNames returns the session cookie names to read on a request to reqHost, in the order the main app
// reads them.
func (c *Config) CookieNames(reqHost string) []string {
	secure := strings.HasPrefix(c.AuthIssuer, "https://")
	if !secure {
		return []string{"civ-token"}
	}
	mode, legacyRead := c.ModeFor(reqHost)
	shared, host := "__Secure-civ-token", "__Host-civ-token"
	var names []string
	if mode == "host" {
		names = append(names, host)
		if legacyRead {
			names = append(names, shared)
		}
		return names
	}
	if legacyRead {
		names = append(names, shared)
	}
	return append(names, host)
}

// LegacyRead parses AUTH_LEGACY_READ as legacyCookieReadEnabled (packages/civitai-auth) does: false only for
// `false`, `0`, `off` or `no` (any case, surrounding whitespace ignored); unset or any other value is true.
func LegacyRead(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "false", "0", "off", "no":
		return false
	}
	return true
}

// SiteModes parses AUTH_SESSION_COOKIE_MODE_BY_SITE as siteCookieMode (packages/civitai-auth) does: comma-separated
// `<registrable domain>:<host|shared>` entries; an entry with any other mode is ignored.
func SiteModes(v string) map[string]string {
	out := map[string]string{}
	if v == "" {
		return out
	}
	for _, entry := range strings.Split(v, ",") {
		parts := strings.Split(entry, ":")
		if len(parts) < 2 {
			continue
		}
		site, mode := strings.ToLower(strings.TrimSpace(parts[0])), strings.TrimSpace(parts[1])
		if site != "" && (mode == "host" || mode == "shared") {
			out[site] = mode
		}
	}
	return out
}

var ipv4 = regexp.MustCompile(`^\d+\.\d+\.\d+\.\d+$`)

// registrableDomain is registrableDomain (packages/civitai-auth) of a Host header: its last two labels, port
// ignored; "" for localhost and IPs.
func registrableDomain(host string) string {
	h := strings.ToLower(strings.Split(host, ":")[0])
	if h == "" || h == "localhost" || ipv4.MatchString(h) {
		return ""
	}
	parts := strings.Split(h, ".")
	if len(parts) < 2 {
		return ""
	}
	return strings.Join(parts[len(parts)-2:], ".")
}

// ModeFor is sessionCookieMode(host) and legacyCookieReadEnabled(host): a site listed in
// AUTH_SESSION_COOKIE_MODE_BY_SITE takes its own mode (a `host` site never reads the shared slot), any other
// AUTH_SESSION_COOKIE_MODE and AUTH_LEGACY_READ.
func (c *Config) ModeFor(host string) (mode string, legacyRead bool) {
	if site := registrableDomain(host); site != "" {
		if m, ok := c.AuthSiteModes[site]; ok {
			return m, m == "shared"
		}
	}
	return c.AuthCookieMode, c.AuthLegacyRead
}

// AllowedOriginHosts builds the origin allow-list the app's isAcceptableOrigin checks: the server
// hosts (as configured, lowercased), plus the host of each TRPC_ORIGINS URL and of NEXTAUTH_URL.
func AllowedOriginHosts(hosts browsing.HostColors, trpcOrigins []string, nextAuthURL string) map[string]bool {
	out := map[string]bool{}
	for _, hs := range hosts {
		for _, h := range hs {
			if h != "" {
				out[strings.ToLower(h)] = true
			}
		}
	}
	urls := append([]string{nextAuthURL}, trpcOrigins...)
	for _, u := range urls {
		if h := HostFromURL(u); h != "" {
			out[h] = true
		}
	}
	return out
}

// OriginHostAllowed is the one origin allow-list check every tRPC origin decision makes: host (a
// HostFromURL reading of an Origin or Referer, lowercased, with a non-default port kept) is one of
// hosts, or a proper subdomain of one of previewSuffixes (ParsePreviewOriginSuffixes). A suffix
// never matches its own apex (`civitaic.com` for `.civitaic.com`), a host that merely ends in the
// same letters (`evilcivitaic.com`), or a host carrying a port (a suffix holds no `:`, so such a host
// never ends in one; an exact host with a port must be listed with it, as before).
func OriginHostAllowed(host string, hosts map[string]bool, previewSuffixes []string) bool {
	if host == "" {
		return false
	}
	if hosts[host] {
		return true
	}
	for _, sfx := range previewSuffixes {
		if len(host) > len(sfx) && strings.HasSuffix(host, sfx) {
			return true
		}
	}
	return false
}

// previewOriginSuffix is one FEED_GO_PREVIEW_ORIGIN_SUFFIXES entry, lowercased: a dot, then two or
// more DNS labels (letters, digits, hyphens). It leaves out a scheme, a port, a path, a wildcard, an
// empty label and a trailing dot.
var previewOriginSuffix = regexp.MustCompile(`^\.[a-z0-9-]+(\.[a-z0-9-]+)+$`)

// ParsePreviewOriginSuffixes parses FEED_GO_PREVIEW_ORIGIN_SUFFIXES: comma-separated host suffixes,
// each starting with a dot (`.civitaic.com`), lowercased as the allow-list's hosts are. An entry
// that is not a dot and two or more labels, or that is itself a public suffix (`.co.uk`, or `.com`,
// which also has one label), fails startup: such a value would admit every site under it. Empty or
// unset = none.
func ParsePreviewOriginSuffixes(s string) ([]string, error) {
	var out []string
	for _, v := range list(s) {
		v = strings.ToLower(v)
		if !previewOriginSuffix.MatchString(v) {
			return nil, fmt.Errorf("FEED_GO_PREVIEW_ORIGIN_SUFFIXES: %q is not a host suffix of the form .example.com", v)
		}
		if ps, _ := publicsuffix.PublicSuffix(v[1:]); ps == v[1:] {
			return nil, fmt.Errorf("FEED_GO_PREVIEW_ORIGIN_SUFFIXES: %q is a public suffix", v)
		}
		out = append(out, v)
	}
	return out, nil
}

// HostFromURL is hostFromUrl (origin-helpers.ts): the lowercased host[:port] of an absolute URL, or ""
// when the value is empty or not an absolute URL.
func HostFromURL(v string) string {
	if v == "" {
		return ""
	}
	u, err := url.Parse(v)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	// WHATWG URL drops a scheme's default port from `host`.
	if p := u.Port(); (u.Scheme == "https" && p == "443") || (u.Scheme == "http" && p == "80") {
		return strings.ToLower(u.Hostname())
	}
	return strings.ToLower(u.Host)
}

// ParseRegionRules parses REGION_RESTRICTION_CONFIG: `REGION:YYYY-MM-DD,...` (the last colon splits,
// so `US:TX:2026-01-01` is region `US:TX`).
func ParseRegionRules(s string) ([]browsing.RegionRule, error) {
	var out []browsing.RegionRule
	for _, part := range list(s) {
		i := strings.LastIndex(part, ":")
		if i < 0 {
			return nil, fmt.Errorf("invalid region restriction config %q", part)
		}
		rule, err := regionRule(part[:i], part[i+1:])
		if err != nil {
			return nil, fmt.Errorf("invalid region restriction date %q: %w", part, err)
		}
		out = append(out, rule)
	}
	return out, nil
}

// regionRule is one `REGION` + `YYYY-MM-DD` entry. region-blocking.ts reads the date as its END of day,
// UTC (`${date}T23:59:59.999Z`): the rule applies once that instant is reached, not at the start of
// the day.
func regionRule(region, date string) (browsing.RegionRule, error) {
	t, err := time.Parse("2006-01-02", date)
	if err != nil {
		return browsing.RegionRule{}, err
	}
	return browsing.RegionRule{Region: strings.ToUpper(region), Effective: t.Add(24*time.Hour - time.Millisecond)}, nil
}

// RegionBlockRules is REGION_BLOCK_CONFIG (region-blocking.ts): the variable when set (the same format
// as REGION_RESTRICTION_CONFIG), else DEFAULT_REGION_BLOCK_CONFIG, which apipolicy.json carries from
// the Node module so the list is never copied by hand.
func RegionBlockRules(env string) ([]browsing.RegionRule, error) {
	if env != "" {
		return ParseRegionRules(env)
	}
	var out []browsing.RegionRule
	for _, b := range apipolicy.RegionBlockDefault() {
		rule, err := regionRule(b.Region, b.EffectiveDate)
		if err != nil {
			return nil, fmt.Errorf("apipolicy.json region block %q: %w", b.Region, err)
		}
		out = append(out, rule)
	}
	return out, nil
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// OpensPrimary reports whether feed-go opens its primary pool (DATABASE_URL): only for the
// written-back miss lookups that read the primary, which run only with the misses computed.
func (c *Config) OpensPrimary() bool {
	return c.ComputeMisses && c.CacheWriteBack.NeedsPrimary()
}

// primaryWrites are the caches of w whose lookups read the primary (hydrate.PrimaryCaches), for the
// missing-DATABASE_URL error.
func primaryWrites(w hydrate.WriteSet) []string {
	out := make([]string, 0, len(hydrate.PrimaryCaches))
	for _, c := range hydrate.PrimaryCaches {
		if w[c] {
			out = append(out, c)
		}
	}
	return out
}

// DefaultHeapDumpThresholdMiB is FEED_GO_HEAP_DUMP_THRESHOLD_MIB's default; maxHeapDumpThresholdMiB
// (1 TiB) bounds it so HeapDumpThresholdBytes cannot overflow.
const (
	DefaultHeapDumpThresholdMiB = 250
	maxHeapDumpThresholdMiB     = 1 << 20
)

// HeapDumpThresholdBytes is HeapDumpThresholdMiB in bytes. Out of range (a Config not built by
// Load) it is the largest uint64, a threshold no heap crosses: never 0, which would dump on any heap.
func (c *Config) HeapDumpThresholdBytes() uint64 {
	if c.HeapDumpThresholdMiB <= 0 || c.HeapDumpThresholdMiB > maxHeapDumpThresholdMiB {
		return math.MaxUint64
	}
	return uint64(c.HeapDumpThresholdMiB) << 20
}

// heapDumpThresholdMiB is FEED_GO_HEAP_DUMP_THRESHOLD_MIB: the default when unset; with the switch on,
// a set value must be a positive integer (a typo must not arm the dump at a threshold nobody chose).
// With the switch off the value is unused and never refuses a start.
func heapDumpThresholdMiB(on bool) (int, error) {
	v := strings.TrimSpace(os.Getenv("FEED_GO_HEAP_DUMP_THRESHOLD_MIB"))
	if v == "" {
		return DefaultHeapDumpThresholdMiB, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 || n > maxHeapDumpThresholdMiB {
		if on {
			return 0, fmt.Errorf("FEED_GO_HEAP_DUMP_THRESHOLD_MIB=%q: want a positive integer (MiB) up to %d", v, maxHeapDumpThresholdMiB)
		}
		return DefaultHeapDumpThresholdMiB, nil
	}
	return n, nil
}

func boolEnv(k string, def bool) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(k)))
	switch v {
	case "true", "1", "yes":
		return true
	case "false", "0", "no":
		return false
	}
	return def
}

// envSwitchOn is isEnvSwitchOn (packages/civitai-shared/src/env-switch.ts): a default-ON switch that only
// `off`, `0` or `false` (any case, surrounding whitespace ignored) turns off, so a typo never disables it.
func envSwitchOn(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "off", "0", "false":
		return false
	}
	return true
}

// DefaultPrimaryMaxConns is the primary pool's ceiling when FEED_GO_PRIMARY_MAX_CONNS is unset: the
// value it had as a constant, so leaving the variable unset changes nothing.
const DefaultPrimaryMaxConns = 4

// signalThreshold is the app's optionalSignalThreshold (src/env/server-schema.ts) for k: blank (after
// trimming) is unset, 0; otherwise an integer of at least 2, or an error naming k.
func signalThreshold(k string) (int, error) {
	v := strings.TrimSpace(os.Getenv(k))
	if v == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 2 {
		return 0, fmt.Errorf("%s must be an integer of at least 2, got %q", k, v)
	}
	return n, nil
}

// The FEED_GO_TRPC_CALLER_LIMIT values.
const (
	CallerLimitOff  = "off"
	CallerLimitLog  = "log"
	CallerLimitFlag = "flag"
)

// callerLimitMode is FEED_GO_TRPC_CALLER_LIMIT: unset or empty is CallerLimitOff; otherwise exactly one
// of CallerLimitOff, CallerLimitLog, CallerLimitFlag, or an error naming it.
func callerLimitMode() (string, error) {
	const k = "FEED_GO_TRPC_CALLER_LIMIT"
	switch v := os.Getenv(k); v {
	case "":
		return CallerLimitOff, nil
	case CallerLimitOff, CallerLimitLog, CallerLimitFlag:
		return v, nil
	default:
		return "", fmt.Errorf("%s must be off, log or flag, got %q", k, v)
	}
}

// callerLimitDeadline is TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS as the app's schema bounds it
// (`.int().positive().max(1000).default(500)`): unset or empty is 500 ms; otherwise an integer from 1 to
// 1000, or an error naming it.
func callerLimitDeadline() (time.Duration, error) {
	const k = "TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS"
	ms, err := appIntString(k, 500)
	if err != nil {
		return 0, err
	}
	if ms > 1000 {
		return 0, fmt.Errorf("%s must be at most 1000, got %d", k, ms)
	}
	return time.Duration(ms) * time.Millisecond, nil
}

// appIntString is the app's `intString(1).default(def)` schema (src/env/server-schema.ts) for k: unset
// or empty is def; otherwise ASCII digits only (`/^\d+$/`) for an integer of at least 1, or an error
// naming k.
func appIntString(k string, def int) (int, error) {
	raw := os.Getenv(k)
	if raw == "" {
		return def, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || strings.Trim(raw, "0123456789") != "" {
		return 0, fmt.Errorf("%s must be an integer of at least 1, got %q", k, raw)
	}
	return n, nil
}

// signalWindow is the app's API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS schema (src/env/server-schema.ts)
// for k: unset or empty is 0 (the one-hour window); otherwise a whole number of minutes from 60 to
// 3600 seconds (surrounding spaces allowed, as Number() reads them), or an error naming k.
func signalWindow(k string) (time.Duration, error) {
	raw := os.Getenv(k)
	if raw == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < 60 || n > 3600 || n%60 != 0 {
		return 0, fmt.Errorf("%s must be a whole number of minutes from 60 to 3600 seconds, got %q", k, raw)
	}
	return time.Duration(n) * time.Second, nil
}

func intEnv(k string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(k)); err == nil {
		return n
	}
	return def
}

// ParseParityRates reads FEED_GO_SERVE_PARITY_ENDPOINT_RATES: comma-separated `<endpoint>=<rate>` pairs,
// each rate a number in [0, 1], each endpoint at most once; blank entries are skipped. nil for an empty
// value. Anything else is an error (startup refuses it rather than replay at a rate nobody chose).
func ParseParityRates(v string) (map[string]float64, error) {
	var out map[string]float64
	for _, pair := range strings.Split(v, ",") {
		pair = strings.TrimSpace(pair)
		if pair == "" {
			continue
		}
		name, raw, ok := strings.Cut(pair, "=")
		name, raw = strings.TrimSpace(name), strings.TrimSpace(raw)
		rate, err := strconv.ParseFloat(raw, 64)
		if !ok || name == "" || err != nil || !(rate >= 0 && rate <= 1) {
			return nil, fmt.Errorf("FEED_GO_SERVE_PARITY_ENDPOINT_RATES: %q is not <endpoint>=<rate in [0, 1]>", pair)
		}
		if out == nil {
			out = map[string]float64{}
		}
		if _, dup := out[name]; dup {
			return nil, fmt.Errorf("FEED_GO_SERVE_PARITY_ENDPOINT_RATES: %q is named twice", name)
		}
		out[name] = rate
	}
	return out, nil
}

// rateEnv is a sample rate in [0, 1]; unset, junk, NaN or out of range reads as 0 (off).
func rateEnv(k string) float64 {
	v, err := strconv.ParseFloat(strings.TrimSpace(os.Getenv(k)), 64)
	if err != nil || !(v >= 0 && v <= 1) {
		return 0
	}
	return v
}

// positiveIntEnv is intEnv where zero or a negative value also means the default.
func positiveIntEnv(k string, def int) int {
	if n := intEnv(k, def); n > 0 {
		return n
	}
	return def
}

func list(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func setEnv(k string) map[string]bool {
	out := map[string]bool{}
	for _, v := range list(os.Getenv(k)) {
		out[v] = true
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// tierMetadataKey is TIER_METADATA_KEY as the Node app's schema reads it (`z.string().default('tier')`):
// `tier` only when unset; a set value, empty or not, as it is.
func tierMetadataKey() string {
	if v, ok := os.LookupEnv("TIER_METADATA_KEY"); ok {
		return v
	}
	return "tier"
}

// ValidateInfiniteUsernameMiss refuses FEED_GO_INFINITE_SERVE_USERNAME_MISS unless the primary is open
// (primaryOpen, as V1Models.ValidateUsernameMiss reads it): without it every username miss would still
// fall back, so the setting would claim what it cannot do.
func (c *Config) ValidateInfiniteUsernameMiss(primaryOpen bool) error {
	if c.InfiniteServeUsernameMiss && !primaryOpen {
		return errors.New("FEED_GO_INFINITE_SERVE_USERNAME_MISS is on without the primary database open: it needs FEED_GO_COMPUTE_MISSES and a FEED_GO_CACHE_WRITEBACK cache that reads the primary (DATABASE_URL)")
	}
	return nil
}

// ValidateGetAllUsernameMiss refuses FEED_GO_GETALL_SERVE_USERNAME_MISS unless the primary is open
// (primaryOpen, as ValidateInfiniteUsernameMiss reads it): without it every username miss would still
// fall back, so the setting would claim what it cannot do.
func (c *Config) ValidateGetAllUsernameMiss(primaryOpen bool) error {
	if c.GetAllServeUsernameMiss && !primaryOpen {
		return errors.New("FEED_GO_GETALL_SERVE_USERNAME_MISS is on without the primary database open: it needs FEED_GO_COMPUTE_MISSES and a FEED_GO_CACHE_WRITEBACK cache that reads the primary (DATABASE_URL)")
	}
	return nil
}

// ValidateGetAllUnknownKey refuses FEED_GO_GETALL_ANSWER_UNKNOWN_KEY without bearerAuth
// (FEED_GO_BEARER_AUTH: no API key is resolved, so none is ever found to have no row).
func (c *Config) ValidateGetAllUnknownKey(bearerAuth bool) error {
	if c.GetAllAnswerUnknownKey && !bearerAuth {
		return errors.New("FEED_GO_GETALL_ANSWER_UNKNOWN_KEY is on without FEED_GO_BEARER_AUTH: model.getAll reads API keys with the key resolver that switch turns on")
	}
	return nil
}

// ValidateV1ImagesInput refuses an images input switch whose answer needs another switch that is off:
// FEED_GO_V1_IMAGES_ANSWER_TAGS without FEED_GO_V1_IMAGES_SERVE_TAGS (`tags` is the v1-tags fallback
// before it is read), FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR without FEED_GO_V1_IMAGES_ANSWER_CURSOR (the
// cursor answer it widens), FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS without
// FEED_GO_V1_IMAGES_SERVE_METHODS (the method decision it widens), and
// FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION or _ANSWER_INPUT_SPELLING with neither
// FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER nor _ANSWER_INPUT_IDS (the answers they widen): each would claim
// what it cannot do.
func (c *Config) ValidateV1ImagesInput() error {
	switch {
	case c.V1ImagesAnswerTags && !c.V1ImagesServeTags:
		return errors.New("FEED_GO_V1_IMAGES_ANSWER_TAGS is on without FEED_GO_V1_IMAGES_SERVE_TAGS: a tags query is handed back before its parts are read, so it would answer none")
	case c.V1ImagesAnswerDateCursor && !c.V1ImagesAnswerCursor:
		return errors.New("FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR is on without FEED_GO_V1_IMAGES_ANSWER_CURSOR: the date cursor's 400 is written with the cursor answer that switch turns on")
	case c.V1ImagesServeOtherMethods && !c.V1ImagesServeMethods:
		return errors.New("FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS is on without FEED_GO_V1_IMAGES_SERVE_METHODS: the images route decides a method other than GET only with that switch")
	case c.V1ImagesAnswerInputFraction && !c.V1ImagesAnswerInputNumber && !c.V1ImagesAnswerInputIDs:
		return errors.New("FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION is on without FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER or FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS: it widens their answers, so alone it would answer none")
	case c.V1ImagesAnswerInputSpelling && !c.V1ImagesAnswerInputNumber && !c.V1ImagesAnswerInputIDs:
		return errors.New("FEED_GO_V1_IMAGES_ANSWER_INPUT_SPELLING is on without FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER or FEED_GO_V1_IMAGES_ANSWER_INPUT_IDS: it widens their answers, so alone it would answer none")
	}
	return nil
}

// ValidateV1ImagesUsernameMiss refuses FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS unless the primary is open
// (primaryOpen, as ValidateInfiniteUsernameMiss reads it): without it every username miss would still
// fall back, so the setting would claim what it cannot do.
func (c *Config) ValidateV1ImagesUsernameMiss(primaryOpen bool) error {
	if c.V1ImagesServeUsernameMiss && !primaryOpen {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS is on without the primary database open: it needs FEED_GO_COMPUTE_MISSES and a FEED_GO_CACHE_WRITEBACK cache that reads the primary (DATABASE_URL)")
	}
	return nil
}

// ParityReplaySecret is the signed key replays' key from getenv: FEED_GO_PARITY_REPLAY_SECRET when it is
// set (not blank), else AUTH_INTERNAL_TOKEN, else none; and the name it came from ("" for none).
func ParityReplaySecret(getenv func(string) string) (secret, source string) {
	for _, name := range []string{"FEED_GO_PARITY_REPLAY_SECRET", "AUTH_INTERNAL_TOKEN"} {
		if v := getenv(name); strings.TrimSpace(v) != "" {
			return v, name
		}
	}
	return "", ""
}
