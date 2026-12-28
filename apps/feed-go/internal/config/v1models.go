package config

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

// V1Models are the REST model shadows' own settings (DESIGN.md §16.3), and the public `/api/v1`
// routes' switches and upstream (the images route's too, DESIGN.md §13.8), read apart from Config so
// the endpoints' knobs live in one place. The flags they share with model.getAll
// (`generation-coverage-next`, `base-model-feed-metrics`) are read once, by Load: Config.CoverageNext
// and Config.BaseModelFeedMetrics.
type V1Models struct {
	// BaseURL is NEXTAUTH_URL, the Node app's getBaseUrl(): the `[id]` body's download URL prefix.
	BaseURL string
	// Serve is FEED_GO_SERVE_V1_MODELS (default off): compute `GET /api/v1/models` and
	// `/api/v1/models/{id}` on the public listener. Off, every request there is proxied to FallbackURL.
	Serve bool
	// ServeModelVersions is FEED_GO_SERVE_V1_MODEL_VERSIONS (default off): compute
	// `GET /api/v1/model-versions/{id}` on the public listener (mounted with FallbackURL, the Node app
	// that answers `/api/v1`; DESIGN.md §37). Off, every request there is proxied to FallbackURL as the
	// `v1-model-versions-off` fallback.
	ServeModelVersions bool
	// ModelVersionsServeCredential is FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL (default off): the public
	// model-versions route decides an API key, a `?token=` and a session cookie as MixedAuthEndpoint does
	// (the list's key reading and the session resolver), and a `poi` or Private version for that caller,
	// instead of handing them back (DESIGN.md §37.5). Needs FEED_GO_BEARER_AUTH (the key resolver) and
	// FEED_GO_SERVE_V1_MODEL_VERSIONS (Validate).
	ModelVersionsServeCredential bool
	// ModelVersionsAnswerMethod is FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD (default off): a public
	// model-versions request with a method other than GET is answered with MixedAuthEndpoint's
	// preflight 200 or 405 instead of the `method` hand-back. Needs FEED_GO_SERVE_V1_MODEL_VERSIONS.
	ModelVersionsAnswerMethod bool
	// ModelVersionsParityKeys is FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS (default off): the serve-side
	// parity sampler replays the route's answers to API-key requests with their credential, signed with
	// Config.ParityReplaySecret (FEED_GO_PARITY_REPLAY_SECRET, else AUTH_INTERNAL_TOKEN) so the Node app
	// skips the per-key bookkeeping (DESIGN.md §37.6). Needs that key (ValidateModelVersionsParityKeys).
	// Inert since the route left the replayed routes (its Node implementation is deleted, §20.8): the
	// switch is accepted and turns nothing on (withModelVersionsKeys, cmd/feed-go/parity.go).
	ModelVersionsParityKeys bool
	// ServeImages is FEED_GO_SERVE_V1_IMAGES (default off): compute `GET /api/v1/images` on the public
	// listener. Off, every request there is proxied to FallbackURL (the same upstream: the Node app
	// that answers `/api/v1`).
	ServeImages bool
	// FallbackURL is FEED_GO_V1_FALLBACK_URL: the Node app that answers `/api/v1` today, a different
	// upstream from FEED_GO_FALLBACK_URL (which answers the tRPC routes). Every fallback of the two
	// public model routes is proxied to it; unset, the routes are not mounted.
	FallbackURL string
	// ImagesFallbackURL is FEED_GO_V1_IMAGES_FALLBACK_URL: the Node app that answers
	// `/api/v1/images`, every fallback of that route's is proxied to it. REQUIRED for the route: unset,
	// the route is not mounted (FallbackURL is never used for it: the pool answering /api/v1 need not
	// be the one answering this, the heaviest REST route), and serving it fails startup.
	ImagesFallbackURL string
	// BearerAuth is FEED_GO_V1_BEARER_AUTH (default off): `GET /api/v1/models/{id}` decides an API
	// credential as the Node route does (DESIGN.md §16.10) instead of falling back on every one
	// (`bearer-token`); the list is unaffected. It reads keys with the tRPC routes' key resolver, so it
	// needs FEED_GO_BEARER_AUTH (Validate).
	BearerAuth bool
	// ServeCredential is FEED_GO_V1_MODELS_SERVE_CREDENTIAL (default off): the PUBLIC
	// `GET /api/v1/models` route decides an API credential (an Authorization header or a `?token=`) as
	// MixedAuthEndpoint does and answers the keys Node searches for signed out (DESIGN.md §16.12),
	// instead of handing every one back (`bearer-token`). Needs FEED_GO_BEARER_AUTH (the key resolver)
	// and FEED_GO_SERVE_V1_MODELS (the public route computes nothing without it) (Validate).
	ServeCredential bool
	// ServeSessionAnon is FEED_GO_V1_MODELS_SERVE_SESSION_ANON (default off): the PUBLIC
	// `GET /api/v1/models` route reads a session cookie (on a request carrying no API credential) as
	// MixedAuthEndpoint does and answers one that resolves to nobody with the signed-out body and the
	// credentialed headers (DESIGN.md §16.13), instead of handing every one back
	// (`v1-models-session-cookie`). A cookie that resolves to a user is still handed back. Needs
	// FEED_GO_SERVE_V1_MODELS (Validate).
	ServeSessionAnon bool
	// ServeSignedIn is FEED_GO_V1_MODELS_SERVE_SIGNED_IN (default off): the PUBLIC `GET /api/v1/models`
	// route answers a signed-in caller as the viewer Node searches as (DESIGN.md §16.14): a session
	// cookie FEED_GO_V1_MODELS_SERVE_SESSION_ANON resolves to a non-banned user, instead of handing it
	// back (`v1-models-session`), and a full-scope personal key FEED_GO_V1_MODELS_SERVE_CREDENTIAL reads,
	// instead of handing it back (`v1-models-key-full`). A moderator, an own list, file preferences not
	// read here and a `username` filter that may name the viewer are still handed back, each under its
	// own `v1-models-signed-in-*` reason. Needs FEED_GO_SERVE_V1_MODELS and at least one of
	// FEED_GO_V1_MODELS_SERVE_SESSION_ANON and FEED_GO_V1_MODELS_SERVE_CREDENTIAL, the two reads it
	// answers (Validate).
	ServeSignedIn bool
	// ServeOwnUsername is FEED_GO_V1_MODELS_SERVE_OWN_USERNAME (default off): on the PUBLIC
	// `GET /api/v1/models` route, a signed-in viewer (FEED_GO_V1_MODELS_SERVE_SIGNED_IN) whose `username`
	// filter names themselves is answered with the browsing-settings addons' excluded tags left out, as
	// Node's applyAddonExclusions leaves them out for its own scope (DESIGN.md §16.14), instead of
	// handed back (`v1-models-signed-in-own-username`). A non-ASCII viewer username is compared as JS
	// lowercases it, so nothing is handed back. Needs FEED_GO_V1_MODELS_SERVE_SIGNED_IN
	// (Validate): no other request has a viewer.
	ServeOwnUsername bool
	// ServeOAuthKey is FEED_GO_V1_MODELS_SERVE_OAUTH_KEY (default off): on the PUBLIC
	// `GET /api/v1/models` route, an API key whose ApiKey row exists but which the app never caches (an
	// OAuth client's key, an `Access` token) is read from the primary as the app reads it on every
	// request and answered with the signed-out body (DESIGN.md §16.12), instead of handed back
	// (`bearer-key-uncacheable`). Needs FEED_GO_V1_MODELS_SERVE_CREDENTIAL (Validate) and the
	// principal-cache miss fill, FEED_GO_BEARER_KEY_MISS_FILL (ValidateOAuthKey): the row is that read.
	ServeOAuthKey bool
	// ServeKeyProvider is FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER (default off): on the PUBLIC
	// `GET /api/v1/models` route, a bearer holding `:` (a per-provider download token) or the
	// orchestrator service token, which getSessionFromBearerToken answers with no session, is answered
	// with the signed-out body instead of handed back (`v1-models-key-provider`, `-key-service`). Needs
	// FEED_GO_V1_MODELS_SERVE_CREDENTIAL (Validate): the key is read only with that switch.
	ServeKeyProvider bool
	// ServeKeyNone is FEED_GO_V1_MODELS_SERVE_KEY_NONE (default off): on the PUBLIC `GET /api/v1/models`
	// route, an Authorization header with no token part is decided by the cookies as resolveSession
	// decides it, instead of handed back (`v1-models-key-none`). It reads nothing new.
	ServeKeyNone bool
	// ServeBearerWithCookie is FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE (default off): on the PUBLIC
	// `GET /api/v1/models` route, a request whose Authorization header carries a token
	// (auth.ListHeaderBearer) and also a session cookie is decided as the same request without the
	// cookie, instead of handed back (`v1-models-session-cookie`): resolveSession reads no cookie once
	// readRequestBearerToken gave a token. A `?token=` beside a session cookie is still handed back (it
	// may be the webhook token, which is no bearer). Needs FEED_GO_V1_MODELS_SERVE_CREDENTIAL (Validate):
	// the key is read only with that switch.
	ServeBearerWithCookie bool
	// ServeOwnList is FEED_GO_V1_MODELS_SERVE_OWN_LIST (default off): on the PUBLIC
	// `GET /api/v1/models` route, a query naming the caller's own `hidden`, `followed` or `favorites`
	// list is answered for that caller (DESIGN.md §16.16) instead of handed back
	// (`v1-models-signed-in-own-list`, `v1-models-key-own-list`): a session's and a full-scope key's
	// user (FEED_GO_V1_MODELS_SERVE_SIGNED_IN decides them), and a scoped key's user, whose 401 follows
	// RestScopeEnforce as the app's does. A favorites request whose bookmark collections the app would
	// create first is handed back (`v1-models-own-list-favorites-missing`). Needs
	// FEED_GO_V1_MODELS_SERVE_SIGNED_IN and REST_SCOPE_ENFORCE set (ValidateOwnList).
	ServeOwnList bool
	// ServeOwnListRecent is FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT (default off): with ServeOwnList, a
	// `favorites` list sorted `Recently Added` is answered with getModelsRaw's CollectionItem join,
	// ordered and paged by the item id (DESIGN.md §16.16), instead of handed back
	// (`v1-models-own-list-favorites-recently-added`). Needs FEED_GO_V1_MODELS_SERVE_OWN_LIST and
	// FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED, which reads that sort at all (ValidateOwnList).
	ServeOwnListRecent bool
	// AnswerKeyOwnListNoSession is FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION (default off): on the
	// PUBLIC `GET /api/v1/models` route, a query naming an own list from an API credential that stands for
	// no session (a key with no ApiKey row decided as signed out with FEED_GO_V1_ANSWER_UNKNOWN_KEY, a
	// banned user's full key, a token answered without a lookup) is decided as the handler decides it with
	// no user: `favorites` or `hidden` named is its 401, `followed` alone the signed-out search (read with
	// FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT); instead of handed back (`v1-models-key-own-list`).
	// The credential is read only with FEED_GO_V1_MODELS_SERVE_CREDENTIAL; without it this is inert.
	AnswerKeyOwnListNoSession bool
	// AnswerMalformedKey is FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY (default off): on the PUBLIC
	// `GET /api/v1/models` route, an Authorization bearer still holding a tab or a non-ASCII byte once JS-trimmed (the app hashes
	// `key.trim()`) is decided as
	// a key with no ApiKey row (auth.ListOptions.MalformedKey; answered as signed out with
	// FEED_GO_V1_ANSWER_UNKNOWN_KEY, an own list then as with no user under
	// FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION) instead of handed back (`bearer-malformed`).
	AnswerMalformedKey bool
	// AnswerSearchBusy is FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY (default off): a text query whose search
	// this service's guard refused is answered with the handler's transient-search 503
	// (v1models.Config.AnswerSearchBusy) instead of handed back (`v1-models-query`).
	AnswerSearchBusy bool
	// ServeFavoritesMissing is FEED_GO_V1_MODELS_SERVE_FAVORITES_MISSING (default off): a `favorites`
	// list whose bookmark collections the replica lacks is answered as the handler answered it after
	// getUserBookmarkCollections, without its write (v1models.Config.ServeFavoritesMissing), instead of
	// handed back (`v1-models-own-list-favorites-missing`). It reads the primary the miss computation
	// opens; without one such a request still falls back.
	ServeFavoritesMissing bool
	// RestScopeEnforce is the app's REST_SCOPE_ENFORCE as its env schema reads it (`off`, `report` or
	// `enforce`; unset, empty or any other value is `off`); RestScopeEnforceSet reports whether the
	// variable is set at all, which ServeOwnList requires.
	RestScopeEnforce    string
	RestScopeEnforceSet bool
	// ImagesBearerAuth is FEED_GO_V1_IMAGES_BEARER_AUTH (default off): a `GET /api/v1/images` SHADOW
	// sample carrying an API credential (the Node sampler's description of it, never the key:
	// FEED_GO_SHADOW_V1_IMAGES_CREDENTIALS there) is computed for the viewer the key stands for
	// (DESIGN.md §13.8.1) instead of falling back `bearer-token`. Needs FEED_GO_BEARER_AUTH (Validate).
	ImagesBearerAuth bool
	// ImagesServeBearer is FEED_GO_V1_IMAGES_SERVE_BEARER (default off): the PUBLIC `/api/v1/images`
	// route answers a request carrying an API credential the same way instead of handing it back
	// `bearer-token`. Needs FEED_GO_BEARER_AUTH and FEED_GO_SERVE_V1_IMAGES (Validate).
	ImagesServeBearer bool
	// ImagesServeSession is FEED_GO_V1_IMAGES_SERVE_SESSION (default off): the PUBLIC `/api/v1/images`
	// route answers a request carrying a session cookie for the session read from it (DESIGN.md
	// §13.8.2) instead of handing it back (`v1-images-session-cookie`); a moderator's session is still
	// handed back. Needs FEED_GO_SERVE_V1_IMAGES (Validate).
	ImagesServeSession bool
	// ImagesServeQueryToken is FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN (default off): the PUBLIC
	// `/api/v1/images` route reads a `?token=` sent with no Authorization header (DESIGN.md §13.8.1)
	// instead of handing it back (`bearer-query-token`): a principal-cache hit is decided as the same key
	// in the header (a miss filled from the primary first, as the header key's miss is), a token that
	// stands for no session is answered signed out, and every other value (one with no ApiKey row, which
	// may be the webhook token, included) is handed back under its own `v1-images-query-token-*` reason. Needs FEED_GO_V1_IMAGES_SERVE_BEARER, the header path it reuses
	// (and through it FEED_GO_BEARER_AUTH and FEED_GO_SERVE_V1_IMAGES) (Validate).
	ImagesServeQueryToken bool
	// ImagesServeKeyNone is FEED_GO_V1_IMAGES_SERVE_KEY_NONE (default off): the PUBLIC `/api/v1/images`
	// route reads an Authorization header with no token part as resolveSession does, as no API
	// credential (the cookies decide the session), instead of handing it back (`v1-images-key-none`).
	// Needs FEED_GO_V1_IMAGES_SERVE_BEARER (Validate).
	ImagesServeKeyNone bool
	// ImagesServeKeyScope is FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE (default off): the PUBLIC
	// `/api/v1/images` route decides an API key holding neither MediaRead nor AIServicesRead as
	// applySessionScope does under the app's REST_SCOPE_ENFORCE (RestScopeEnforce: signed out under
	// `enforce`, the key's user with neither view otherwise) instead of handing it back
	// (`v1-images-key-scope`). Needs FEED_GO_V1_IMAGES_SERVE_BEARER and REST_SCOPE_ENFORCE set
	// (Validate).
	ImagesServeKeyScope bool
	// ImagesServeOAuthKey is FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY (default off): the PUBLIC
	// `/api/v1/images` route reads an API key the app never caches (an OAuth client's key, an `Access`
	// token) from the primary, as the app reads it on every request, and decides it as any key that is
	// not a full-scope personal key, instead of handing it back (`bearer-key-uncacheable`). Needs
	// FEED_GO_V1_IMAGES_SERVE_BEARER (Validate) and FEED_GO_BEARER_KEY_MISS_FILL (ValidateImagesOAuthKey).
	ImagesServeOAuthKey bool
	// SearchServeOAuthKey is FEED_GO_SEARCH_SERVE_OAUTH_KEY (default off): on the PUBLIC
	// `/api/search/*` route only, an API key the app never caches (an OAuth client's key, an `Access`
	// token) is read from the primary, as the app reads it on every request, and decided as the route's
	// wrapper decides it under the app's REST_SCOPE_ENFORCE (server.searchResolve), instead of handing
	// it back (`bearer-key-uncacheable`). It lives here, beside the v1 routes' OAuth switches, because it
	// shares their prerequisites: REST_SCOPE_ENFORCE set (Validate) and FEED_GO_BEARER_KEY_MISS_FILL
	// (ValidateSearchOAuthKey). Inert without FEED_GO_SEARCH_SERVE_CREDENTIAL (the route then reads no
	// API key at all).
	SearchServeOAuthKey bool
	// SearchServeScopedKey is FEED_GO_SEARCH_SERVE_SCOPED_KEY (default off): on the PUBLIC
	// `/api/search/*` route only, an API key the principal cache holds that is not a full-scope personal
	// key (a scoped key, a `System` key, a `User` key holding Full plus another bit) is decided as the
	// route's wrapper decides it under the app's REST_SCOPE_ENFORCE (server.searchResolve), instead of
	// handing it back (`bearer-scoped-key`). It needs REST_SCOPE_ENFORCE set (Validate) and adds no
	// primary read (so no miss fill and no eval-mode override). Inert without FEED_GO_SEARCH_SERVE_CREDENTIAL (the route then reads no API key).
	SearchServeScopedKey bool
	// AnswerUnknownKey is FEED_GO_V1_ANSWER_UNKNOWN_KEY (default off): on the PUBLIC `/api/v1/images`,
	// `/api/v1/models` and `/api/v1/models/[id]` routes, an API key the primary has no ApiKey row for
	// (FEED_GO_BEARER_KEY_MISS_FILL's read found none) is answered signed out with the credentialed
	// headers, as Node answers it (getSessionFromBearerToken returns null; no route answers 401), instead
	// of handed back `bearer-key-unknown` (DESIGN.md §16.15). A `?token=` sent with a session cookie is
	// still handed back: it may be the webhook token. Needs FEED_GO_BEARER_AUTH (Validate).
	AnswerUnknownKey bool
	// ParityImages is FEED_GO_SERVE_PARITY_V1_IMAGES (default off): the serve-side parity sampler
	// (FEED_GO_SERVE_PARITY_SAMPLE_RATE) also replays answers the public `/api/v1/images` route served,
	// to ImagesFallbackURL, its API-key answers included (DESIGN.md §7.2). Off, that route is never
	// replayed. Needs ImagesFallbackURL (Validate).
	ParityImages bool
	// ServeQuery is FEED_GO_V1_MODELS_SERVE_QUERY (default off): a public `GET /api/v1/models` request
	// with a text `query` is answered here, from the search index the Node app reads (DESIGN.md
	// §16.11), instead of falling back (`v1-models-query`). Needs SearchHost (Validate).
	ServeQuery bool
	// PrototypeKeysFallBack is FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK (default off): a `GET
	// /api/v1/models` query key named after an Object.prototype member falls back
	// (`v1-models-prototype-key`) instead of being ignored (v1models.Config.PrototypeKeysFallBack).
	PrototypeKeysFallBack bool
	// SearchHost and SearchAPIKey are SEARCH_HOST and SEARCH_API_KEY, the Node app's own search
	// settings (its `searchClient`); SearchTimeout is MEILI_CALL_TIMEOUT_MS (default 2500 ms), the
	// bound the Node app puts on each search call (the client here caps it at
	// v1models.MaxSearchTimeout). With no SearchHost a text query always falls back.
	SearchHost    string
	SearchAPIKey  string
	SearchTimeout time.Duration
	// SearchAPIKeyNext is SEARCH_API_KEY_NEXT: SEARCH_API_KEY's value once the backend's master key
	// is rotated. Set, the client uses whichever of the two the backend accepts
	// (v1models.MeiliClient.SetNextAPIKey). Unset = SearchAPIKey only.
	SearchAPIKeyNext string
	// CircuitTripThreshold, CircuitWindow and CircuitCooldown are the Node app's search circuit
	// settings (MEILI_CIRCUIT_TRIP_THRESHOLD, MEILI_CIRCUIT_WINDOW_SECONDS,
	// MEILI_CIRCUIT_COOLDOWN_SECONDS); 0 (unset, or not a positive integer) = the Node app's default.
	CircuitTripThreshold int
	CircuitWindow        time.Duration
	CircuitCooldown      time.Duration
	// ServeDataMiss is FEED_GO_V1_MODELS_SERVE_DATA_MISS (default off): on the public
	// `GET /api/v1/models` and `/api/v1/models/{id}` routes, a model-data cache miss is computed with
	// the cache's own lookup (written back, and read on the primary for a lag-flagged model, when
	// FEED_GO_CACHE_WRITEBACK lists model-data) instead of falling back (`v1-models-data-miss`;
	// DESIGN.md §16.7). A shadow sample computes it whenever FEED_GO_COMPUTE_MISSES is on, this
	// switch or not. Needs FEED_GO_COMPUTE_MISSES (ValidateMisses).
	ServeDataMiss bool
	// ServeTagsMiss is FEED_GO_V1_MODELS_SERVE_TAGS_MISS (default off): on both public model routes,
	// a model-tags cache miss is computed with modelTagCache's lookup (written back when
	// FEED_GO_CACHE_WRITEBACK lists model-tags) instead of falling back (`v1-models-tags-miss`). A
	// shadow sample computes it whenever FEED_GO_COMPUTE_MISSES is on. Needs FEED_GO_COMPUTE_MISSES.
	ServeTagsMiss bool
	// ServeTagNameStale is FEED_GO_V1_MODELS_SERVE_TAG_NAME_STALE (default off): on both public model
	// routes, a tag-name (`basic-tags`) entry past its day is named by tagCache's lookup on the
	// replica, as the Node reader that wins the revalidate lock names it, instead of falling back
	// (`v1-models-tag-name-stale`). Nothing is written. A shadow sample does so whenever
	// FEED_GO_COMPUTE_MISSES is on. Needs FEED_GO_COMPUTE_MISSES.
	ServeTagNameStale bool
	// ServeShowcaseMiss is FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS (default off): on both public model
	// routes, a version-showcase miss that is a bust's debounce marker or a lag-flagged version is
	// decided as Node's lookup decides it (the flagged versions on the primary) instead of falling
	// back (`v1-models-showcase-miss`). A shadow sample does so whenever FEED_GO_COMPUTE_MISSES is on.
	// It also revalidates a stale uncurated version-showcase entry on the replica, as Node's reader
	// that wins the revalidate lock does, instead of falling back (`v1-models-showcase-stale`), unless
	// a recent write flagged its version; a shadow sample does that only with this switch on.
	// Needs FEED_GO_COMPUTE_MISSES.
	ServeShowcaseMiss bool
	// ServeFilesMiss is FEED_GO_V1_MODELS_SERVE_FILES_MISS (default off): on both public model routes,
	// a version-files miss is computed with filesForModelVersionCache's lookup, and a stale entry
	// revalidated as Node's fetch revalidates it (written back, under Node's revalidate lock, when
	// FEED_GO_CACHE_WRITEBACK lists version-files), instead of falling back (`v1-models-files-miss`,
	// `v1-models-files-stale`). A shadow sample does so whenever FEED_GO_COMPUTE_MISSES is on, writing
	// nothing. Needs FEED_GO_COMPUTE_MISSES.
	ServeFilesMiss bool
	// ServeFilename is FEED_GO_V1_MODELS_SERVE_FILENAME (default off): on both public model routes, a
	// download file name whose model or version name holds non-ASCII text is named as Node names it
	// (the Node engine's case folding and trim, internal/v1models/jscanon.json) instead of falling back
	// (`v1-models-filename`). A shadow sample always does. Reads nothing, so it needs no miss
	// computation.
	ServeFilename bool
	// AnswerNotFound is FEED_GO_V1_MODELS_ANSWER_NOT_FOUND (default off): a public
	// `GET /api/v1/models/{id}` request for a model the model statement returns no row for, with the
	// model's lag flag read clean, is answered here with Node's 404 (outcome `not_found`) instead of
	// falling back (`v1-models-not-found`; DESIGN.md §16.8). A not-found answer Go cannot decide that
	// way still falls back. It changes nothing while Serve is off.
	AnswerNotFound bool
	// ServeAllowCommercialUse is FEED_GO_V1_MODELS_SERVE_ALLOW_COMMERCIAL_USE (default off): a
	// `GET /api/v1/models` request with `allowCommercialUse` is computed with getModelsRaw's clause
	// instead of falling back (`v1-models-allowCommercialUse`) on
	// a public request (a shadow sample always computes it: it reads no cache and writes nothing).
	ServeAllowCommercialUse bool
	// ServePaidAccess is FEED_GO_V1_MODELS_SERVE_PAID_ACCESS (default off): a `GET /api/v1/models`
	// request with `paidAccess` is computed with getModelsRaw's permanent paid-access clause instead of
	// falling back (`v1-models-paidAccess`) on
	// a public request (a shadow sample always computes it: it reads no cache and writes nothing).
	ServePaidAccess bool
	// ServeOrigin is FEED_GO_V1_MODELS_SERVE_ORIGIN (default off): a public `GET /api/v1/models/{id}`
	// request with an Origin is answered here, with withBlockScope's CORS for the block-app allow-list
	// decided as the app decides it (v1models.BlockOrigins; DESIGN.md §16.8), instead of falling back
	// (`v1-models-origin`). It reads the app's own BlockAllowedOrigins, AppsDomain and PreviewDomain,
	// which must each be set, as on the app (ValidateOrigin). It changes nothing while Serve is off.
	ServeOrigin bool
	// BlockAllowedOrigins, AppsDomain and PreviewDomain are the app's BLOCK_ALLOWED_ORIGINS, APPS_DOMAIN
	// and APP_ASSISTANT_PREVIEW_DOMAIN; each *Set reports whether the variable is set at all (to "" or
	// a value), which ServeOrigin requires. AppsDomain is the app's default (civit.ai) when unset.
	BlockAllowedOrigins, AppsDomain, PreviewDomain          string
	BlockAllowedOriginsSet, AppsDomainSet, PreviewDomainSet bool
	// ServeSupportsGeneration is FEED_GO_V1_MODELS_SERVE_SUPPORTS_GENERATION (default off): a
	// `GET /api/v1/models` request with `supportsGeneration` is computed (getModelsRaw's
	// GenerationCoverage clause over the `generation-coverage-next` column, runModelSearch's
	// covered-version filter, the search's canGenerate filter on a text query) instead of falling back
	// (`v1-models-supportsGeneration`) on
	// a public request (a shadow sample always computes it: it reads no cache and writes nothing).
	ServeSupportsGeneration bool
	// ServeGallerySettingsMiss is FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS (default off): on both
	// public model routes, a minor or SFW-only model's gallery-settings key absent from the cache is held
	// as Node's rebuild decides (hydrate.Sources.GalleryHolds, image.getInfinite's: the model's row on
	// the replica, lag-aware; the whole entry written back where FEED_GO_CACHE_WRITEBACK lists
	// gallery-settings) instead of falling back (`gallery-settings-miss`), in the shadow and served
	// alike. Needs FEED_GO_COMPUTE_MISSES (ValidateMisses).
	ServeGallerySettingsMiss bool
	// ServeMembershipMiss is FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS (default off): on both public
	// model routes, an owner's creator-membership miss is computed as getValidCreatorMembershipMap
	// computes it (hydrate.Sources.CreatorMembershipsComputed, model.getAll's; written back where
	// FEED_GO_CACHE_WRITEBACK lists creator-memberships) instead of falling back
	// (`v1-models-membership-miss`), in the shadow too, except while creator-memberships is written
	// back (a shadow sample writes nothing, so it then keeps the fallback). Needs FEED_GO_COMPUTE_MISSES
	// (ValidateMisses).
	ServeMembershipMiss bool
	// The list's input answers and ports (v1models.Config: AnswerInputEnum and the rest), each default
	// off, each its own: FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM (`v1-models-input-enum`),
	// _ANSWER_SORT (`v1-models-sort`), _ANSWER_SORT_RECENTLY_ADDED (`v1-models-sort`: Recently Added),
	// _ANSWER_INPUT_BOOL (`v1-models-input-bool`), _ANSWER_IDS (`v1-models-ids`), _ANSWER_QUERY and
	// _SERVE_QUERY_CURSOR (`v1-models-query`). They read nothing.
	AnswerInputEnum, AnswerSort, AnswerSortRecentlyAdded, AnswerInputBool, AnswerIDs, AnswerQuery bool
	ServeQueryCursor                                                                              bool
	// ServeUsernameMiss is FEED_GO_V1_MODELS_SERVE_USERNAME_MISS (default off): a list `username` the
	// replica has no user for is looked up on the primary, as getModelsRaw does, and answered from it
	// (getModelsRaw's 404 when the primary has none either) instead of falling back
	// (`v1-models-username-miss`). It reads the primary the miss computation opens, so it needs
	// FEED_GO_COMPUTE_MISSES and a FEED_GO_CACHE_WRITEBACK that opens the primary (ValidateUsernameMiss).
	ServeUsernameMiss bool
	// OriginHosts is FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS (default off): `[id]`'s block-app origin decision
	// (FEED_GO_V1_MODELS_SERVE_ORIGIN) normalizes a canonical dotted-decimal IPv4 host and a comma in a
	// special scheme's host as WHATWG does (and refuses a port `new URL()` refuses), so an allow-list
	// holding such entries is known instead of handed back (`v1-models-origin-list`).
	// Needs FEED_GO_V1_MODELS_SERVE_ORIGIN (Validate). It reads nothing new.
	OriginHosts bool
	// IDServeOtherMethods is FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS (default off): `[id]` computes a
	// bodyless PUT, PATCH or DELETE as a GET (PublicEndpoint has no method gate) instead of handing it
	// back (`method`). Inert without FEED_GO_V1_MODELS_ID_SERVE_METHODS, which decides every method.
	IDServeOtherMethods bool
	// IDServeOriginPreflight is FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT (default off): `[id]` answers
	// a preflight (OPTIONS, no Authorization) whose Origin the block-app allow-list does not accept with
	// the preflight's 200 (withBlockScope passes it to PublicEndpoint) instead of handing it back
	// (`method`). Needs FEED_GO_V1_MODELS_SERVE_ORIGIN, whose decision it reads (Validate); inert without
	// FEED_GO_V1_MODELS_ID_SERVE_METHODS, which decides every method.
	IDServeOriginPreflight bool
	// ServeTagUnicode is FEED_GO_V1_MODELS_SERVE_TAG_UNICODE (default off): the list's `tag`
	// blocked-name test is made with JS's lowercasing, so a non-ASCII tag or blocked name is answered
	// instead of handed back (`v1-models-tag`). It reads nothing new.
	ServeTagUnicode bool
	// AnswerMalformed is FEED_GO_V1_MODELS_ANSWER_MALFORMED (default off): a list query the schema
	// certainly refuses is answered with the app's 400 and its own body instead of handed back.
	// AnswerCursor is FEED_GO_V1_MODELS_ANSWER_CURSOR (default off): a cursor parseCursor certainly
	// refuses, likewise (`v1-models-cursor`). They read nothing.
	AnswerMalformed, AnswerCursor bool
	// ServeFilters, ServeAvailability and ServeUser are FEED_GO_V1_MODELS_SERVE_FILTERS (`hidePaid`,
	// `onSale`, `checkpointType`, `fileFormats`, `modelVersionIds`, `rating`), _SERVE_AVAILABILITY and
	// _SERVE_USER (default off each): the list filters computed as getModelsRaw computes them instead of
	// handed back (`v1-models-<key>`). They read nothing a list request does not already read.
	ServeFilters, ServeAvailability, ServeUser bool
	// ServeTagname is FEED_GO_V1_MODELS_SERVE_TAGNAME (default off): the list's `tagname` (z.string())
	// is read as modelFeedTagNames reads it (`tagname !== undefined ? [tagname] : tag`: a present
	// `tagname` replaces `tag`, an empty one filtering nothing) instead of handed back
	// (`v1-models-tagname`). It reads only what `tag` reads.
	ServeTagname bool
	// ServePrice is FEED_GO_V1_MODELS_SERVE_PRICE and ServeDownloadable FEED_GO_V1_MODELS_SERVE_DOWNLOADABLE
	// (default off each): the list's `priceMin` / `priceMax` (the price range) and `downloadable` (the
	// Download Available filter) computed as getModelsRaw computes them instead of handed back
	// (`v1-models-priceMin`, `v1-models-priceMax`, `v1-models-downloadable`). They read nothing a list
	// request does not already read.
	ServePrice, ServeDownloadable bool
	// ServeDescriptionOwner is FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER (default off): a signed-in
	// list page holding one of the viewer's own models whose description may name media is answered
	// with the owner view of that description instead of handed back (`v1-models-description-owner`).
	// It reads the statement a reader's page already sends. Reached only for a signed-in viewer
	// (FEED_GO_V1_MODELS_SERVE_SIGNED_IN).
	ServeDescriptionOwner bool
	// ServeBaseModelsEmpty is FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY, ServeFollowedSignedOut
	// FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT and ServeFromPlatform FEED_GO_V1_MODELS_SERVE_FROM_PLATFORM
	// (default off each): a lone empty `baseModels` read as no base model filter (else `v1-models-query`
	// with a text query, `v1-models-base-models-empty` without), `followed` from a caller with no user answered as the signed-out search (else
	// `v1-models-followed`), and `fromPlatform` computed with getModelsRaw's trainingStatus clause (else
	// `v1-models-fromPlatform`). They read nothing a list request does not already read.
	ServeBaseModelsEmpty, ServeFollowedSignedOut, ServeFromPlatform bool
	// ServeIDsNumber is FEED_GO_V1_MODELS_SERVE_IDS_NUMBER and ServeQueryEncoding
	// FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING (default off each): an `ids` part Number() reads as an
	// int4 integer in another spelling, and a `%` not followed by two hex digits, read as the app reads
	// them instead of handed back (`v1-models-ids-number`, `v1-models-query-encoding`). AnswerID is
	// FEED_GO_V1_MODELS_ID_ANSWER_ID (default off), `[id]` only: the path segment read as its schema
	// reads it, a refused one answered with the app's 400 (`v1-models-id`). They read nothing.
	ServeIDsNumber, ServeQueryEncoding, AnswerID bool
	// ServeQueryUTF8 is FEED_GO_V1_MODELS_SERVE_QUERY_UTF8 (default off; needs
	// FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING, Validate): escaped bytes in the list query that decode to
	// invalid UTF-8 are read as URLSearchParams reads them (each maximal invalid subpart one U+FFFD)
	// instead of handed back (`v1-models-query-utf8`). It reads nothing new.
	ServeQueryUTF8 bool
	// IDAnswerLagFlagged is FEED_GO_V1_MODELS_ID_ANSWER_LAG_FLAGGED (default off; needs
	// FEED_GO_V1_MODELS_ANSWER_NOT_FOUND), `[id]` only: a model the statement finds no row for whose lag
	// flag is set is answered with Node's 404 too (Node reads the same replica without the flag) instead
	// of handed back (`v1-models-not-found`, detail `lag-flagged`). It reads nothing new.
	IDAnswerLagFlagged bool
	// IDAnswerRowsDropped is FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED (default off; needs
	// FEED_GO_V1_MODELS_ANSWER_NOT_FOUND), `[id]` only: a model the statement returns a row for that
	// getModelsWithVersions then drops (no model data, no Published version it may show) is answered
	// with Node's 404 too (the deleted handler's `items.length === 0`) instead of handed back
	// (`v1-models-not-found`, detail `rows-dropped`). It reads nothing new.
	IDAnswerRowsDropped bool
	// TrainingDataDriftOmit is FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT (default off), on a
	// hand-back-off route only (FEED_GO_HANDBACK_OFF, or a request carrying the no-hand-back header): a
	// body with a Training Data candidate while the Node app's published Training Data rules are not
	// exactly this build's is answered with every Training Data file left out instead of the
	// `v1-models-training-data-drift` hand-back (the 503 there). It reads nothing new.
	TrainingDataDriftOmit bool
}

// LoadV1Models reads the V1Models settings from the environment.
func LoadV1Models() V1Models {
	c := V1Models{
		BaseURL: os.Getenv("NEXTAUTH_URL"),
		Serve:   boolEnv("FEED_GO_SERVE_V1_MODELS", false),
		// `GET /api/v1/model-versions/{id}`: its own switch, under its own clock prefix.
		ServeModelVersions:           boolEnv("FEED_GO_SERVE_V1_MODEL_VERSIONS", false),
		ModelVersionsServeCredential: boolEnv("FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL", false),
		ModelVersionsAnswerMethod:    boolEnv("FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD", false),
		ModelVersionsParityKeys:      boolEnv("FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS", false),
		ServeImages:                  boolEnv("FEED_GO_SERVE_V1_IMAGES", false),
		FallbackURL:                  strings.TrimSpace(os.Getenv("FEED_GO_V1_FALLBACK_URL")),
		// The images route's own upstream (never FallbackURL's).
		ImagesFallbackURL: strings.TrimSpace(os.Getenv("FEED_GO_V1_IMAGES_FALLBACK_URL")),
		BearerAuth:        boolEnv("FEED_GO_V1_BEARER_AUTH", false),
		// The list's API credentials, on the public route.
		ServeCredential: boolEnv("FEED_GO_V1_MODELS_SERVE_CREDENTIAL", false),
		// The list's session cookies that resolve to nobody, on the public route.
		ServeSessionAnon: boolEnv("FEED_GO_V1_MODELS_SERVE_SESSION_ANON", false),
		// The list's signed-in callers (a session user, a full-scope key's user), as the viewer.
		ServeSignedIn: boolEnv("FEED_GO_V1_MODELS_SERVE_SIGNED_IN", false),
		// A signed-in viewer's own `username` filter, answered with the addon tag exclusions off.
		ServeOwnUsername: boolEnv("FEED_GO_V1_MODELS_SERVE_OWN_USERNAME", false),
		// The list's keys the app never caches (an OAuth client's key, an Access token), signed out.
		ServeOAuthKey: boolEnv("FEED_GO_V1_MODELS_SERVE_OAUTH_KEY", false),
		// The list's bearers that stand for no session, and an Authorization header with no token.
		ServeKeyProvider: boolEnv("FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER", false),
		ServeKeyNone:     boolEnv("FEED_GO_V1_MODELS_SERVE_KEY_NONE", false),
		// The list's Authorization tokens sent beside a session cookie, decided as the token alone.
		ServeBearerWithCookie: boolEnv("FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE", false),
		// The list's own lists (hidden, followed, favorites), for the caller they belong to.
		ServeOwnList: boolEnv("FEED_GO_V1_MODELS_SERVE_OWN_LIST", false),
		// The favorites list sorted Recently Added (the CollectionItem join), with ServeOwnList.
		ServeOwnListRecent: boolEnv("FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT", false),
		// An own list from a credential that stands for no session: the handler's answer with no user.
		AnswerKeyOwnListNoSession: boolEnv("FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION", false),
		// The list's remaining hand-backs past the Node deletion (civitai#11218), each its own.
		AnswerMalformedKey:    boolEnv("FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY", false),
		AnswerSearchBusy:      boolEnv("FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY", false),
		ServeFavoritesMissing: boolEnv("FEED_GO_V1_MODELS_SERVE_FAVORITES_MISSING", false),
		ImagesBearerAuth:      boolEnv("FEED_GO_V1_IMAGES_BEARER_AUTH", false),
		ImagesServeBearer:     boolEnv("FEED_GO_V1_IMAGES_SERVE_BEARER", false),
		// The images route's session cookies.
		ImagesServeSession: boolEnv("FEED_GO_V1_IMAGES_SERVE_SESSION", false),
		// The images route's `?token=` API keys (no Authorization header).
		ImagesServeQueryToken: boolEnv("FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN", false),
		// The images route's Authorization header with no token part, keys short of its scope, and
		// keys the app never caches.
		ImagesServeKeyNone:  boolEnv("FEED_GO_V1_IMAGES_SERVE_KEY_NONE", false),
		ImagesServeKeyScope: boolEnv("FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE", false),
		ImagesServeOAuthKey: boolEnv("FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY", false),
		// Site search's keys the app never caches, decided under REST_SCOPE_ENFORCE.
		SearchServeOAuthKey: boolEnv("FEED_GO_SEARCH_SERVE_OAUTH_KEY", false),
		// Site search's cached keys short of a full-scope personal key, decided under REST_SCOPE_ENFORCE.
		SearchServeScopedKey: boolEnv("FEED_GO_SEARCH_SERVE_SCOPED_KEY", false),
		// API keys with no ApiKey row, answered signed out on the three public v1 routes.
		AnswerUnknownKey:  boolEnv("FEED_GO_V1_ANSWER_UNKNOWN_KEY", false),
		ParityImages:      boolEnv("FEED_GO_SERVE_PARITY_V1_IMAGES", false),
		ServeQuery:        boolEnv("FEED_GO_V1_MODELS_SERVE_QUERY", false),
		SearchHost:        strings.TrimSpace(os.Getenv("SEARCH_HOST")),
		SearchAPIKey:      os.Getenv("SEARCH_API_KEY"),
		SearchAPIKeyNext:  os.Getenv("SEARCH_API_KEY_NEXT"),
		SearchTimeout:     2500 * time.Millisecond,
		ServeDataMiss:     boolEnv("FEED_GO_V1_MODELS_SERVE_DATA_MISS", false),
		ServeTagsMiss:     boolEnv("FEED_GO_V1_MODELS_SERVE_TAGS_MISS", false),
		ServeTagNameStale: boolEnv("FEED_GO_V1_MODELS_SERVE_TAG_NAME_STALE", false),
		ServeShowcaseMiss: boolEnv("FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS", false),
		ServeFilesMiss:    boolEnv("FEED_GO_V1_MODELS_SERVE_FILES_MISS", false),
		ServeFilename:     boolEnv("FEED_GO_V1_MODELS_SERVE_FILENAME", false),
		AnswerNotFound:    boolEnv("FEED_GO_V1_MODELS_ANSWER_NOT_FOUND", false),
		ServeOrigin:       boolEnv("FEED_GO_V1_MODELS_SERVE_ORIGIN", false),
		// The list filters and the two misses served behind their own switches.
		ServeAllowCommercialUse:  boolEnv("FEED_GO_V1_MODELS_SERVE_ALLOW_COMMERCIAL_USE", false),
		ServePaidAccess:          boolEnv("FEED_GO_V1_MODELS_SERVE_PAID_ACCESS", false),
		ServeSupportsGeneration:  boolEnv("FEED_GO_V1_MODELS_SERVE_SUPPORTS_GENERATION", false),
		ServeGallerySettingsMiss: boolEnv("FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS", false),
		ServeMembershipMiss:      boolEnv("FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS", false),
		// The list's input answers and ports.
		AnswerInputEnum:         boolEnv("FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM", false),
		AnswerSort:              boolEnv("FEED_GO_V1_MODELS_ANSWER_SORT", false),
		AnswerSortRecentlyAdded: boolEnv("FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED", false),
		AnswerInputBool:         boolEnv("FEED_GO_V1_MODELS_ANSWER_INPUT_BOOL", false),
		AnswerIDs:               boolEnv("FEED_GO_V1_MODELS_ANSWER_IDS", false),
		AnswerQuery:             boolEnv("FEED_GO_V1_MODELS_ANSWER_QUERY", false),
		ServeQueryCursor:        boolEnv("FEED_GO_V1_MODELS_SERVE_QUERY_CURSOR", false),
		ServeUsernameMiss:       boolEnv("FEED_GO_V1_MODELS_SERVE_USERNAME_MISS", false),
		OriginHosts:             boolEnv("FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS", false),
		IDServeOtherMethods:     boolEnv("FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS", false),
		IDServeOriginPreflight:  boolEnv("FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT", false),
		ServeTagUnicode:         boolEnv("FEED_GO_V1_MODELS_SERVE_TAG_UNICODE", false),
		// The list's answers to a query or cursor the app certainly refuses, with the app's own body.
		AnswerMalformed: boolEnv("FEED_GO_V1_MODELS_ANSWER_MALFORMED", false),
		AnswerCursor:    boolEnv("FEED_GO_V1_MODELS_ANSWER_CURSOR", false),
		// The list filters served behind their own switches.
		ServeFilters:      boolEnv("FEED_GO_V1_MODELS_SERVE_FILTERS", false),
		ServeAvailability: boolEnv("FEED_GO_V1_MODELS_SERVE_AVAILABILITY", false),
		ServeUser:         boolEnv("FEED_GO_V1_MODELS_SERVE_USER", false),
		ServeTagname:      boolEnv("FEED_GO_V1_MODELS_SERVE_TAGNAME", false),
		// The price range, the Download Available filter and the owner view of a description.
		ServePrice:            boolEnv("FEED_GO_V1_MODELS_SERVE_PRICE", false),
		ServeDownloadable:     boolEnv("FEED_GO_V1_MODELS_SERVE_DOWNLOADABLE", false),
		ServeDescriptionOwner: boolEnv("FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER", false),
		// A lone empty baseModels, followed with no user, fromPlatform.
		ServeBaseModelsEmpty:   boolEnv("FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY", false),
		ServeFollowedSignedOut: boolEnv("FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT", false),
		ServeFromPlatform:      boolEnv("FEED_GO_V1_MODELS_SERVE_FROM_PLATFORM", false),
		// Number()-spelled ids and lenient percent-decoding on the list; the `[id]` segment's schema.
		ServeIDsNumber:     boolEnv("FEED_GO_V1_MODELS_SERVE_IDS_NUMBER", false),
		ServeQueryEncoding: boolEnv("FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING", false),
		ServeQueryUTF8:     boolEnv("FEED_GO_V1_MODELS_SERVE_QUERY_UTF8", false),
		AnswerID:           boolEnv("FEED_GO_V1_MODELS_ID_ANSWER_ID", false),
		IDAnswerLagFlagged: boolEnv("FEED_GO_V1_MODELS_ID_ANSWER_LAG_FLAGGED", false),
		// A dropped statement row's 404 (`rows-dropped`).
		IDAnswerRowsDropped: boolEnv("FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED", false),
		// A Training Data rules drift on a hand-back-off route: every Training Data file left out.
		TrainingDataDriftOmit: boolEnv("FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT", false),

		PrototypeKeysFallBack: boolEnv("FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK", false),
	}
	c.BlockAllowedOrigins, c.BlockAllowedOriginsSet = os.LookupEnv("BLOCK_ALLOWED_ORIGINS")
	c.AppsDomain, c.AppsDomainSet = os.LookupEnv("APPS_DOMAIN")
	if !c.AppsDomainSet {
		// The app's schema default (`z.string().default('civit.ai')`).
		c.AppsDomain = "civit.ai"
	}
	c.PreviewDomain, c.PreviewDomainSet = os.LookupEnv("APP_ASSISTANT_PREVIEW_DOMAIN")
	var enforce string
	enforce, c.RestScopeEnforceSet = os.LookupEnv("REST_SCOPE_ENFORCE")
	c.RestScopeEnforce = RestScopeEnforcement(enforce)
	if ms, err := strconv.Atoi(strings.TrimSpace(os.Getenv("MEILI_CALL_TIMEOUT_MS"))); err == nil && ms > 0 {
		c.SearchTimeout = time.Duration(ms) * time.Millisecond
	}
	c.CircuitTripThreshold = positiveIntEnv("MEILI_CIRCUIT_TRIP_THRESHOLD", 0)
	c.CircuitWindow = time.Duration(positiveIntEnv("MEILI_CIRCUIT_WINDOW_SECONDS", 0)) * time.Second
	c.CircuitCooldown = time.Duration(positiveIntEnv("MEILI_CIRCUIT_COOLDOWN_SECONDS", 0)) * time.Second
	return c
}

// Validate refuses a serve switch with nowhere to send its fallbacks: FEED_GO_SERVE_V1_MODELS on
// without FEED_GO_V1_FALLBACK_URL, or FEED_GO_SERVE_V1_IMAGES on without FEED_GO_V1_IMAGES_FALLBACK_URL
// (its one upstream), would leave every request the port does not answer unanswerable. It also refuses
// FEED_GO_V1_BEARER_AUTH without bearerAuth (FEED_GO_BEARER_AUTH, Config.BearerAuth): with no key
// resolver every key would fall back anyway, so the setting would claim what it cannot do. The same
// holds for FEED_GO_V1_IMAGES_BEARER_AUTH and FEED_GO_V1_IMAGES_SERVE_BEARER, and the latter is also
// refused without FEED_GO_SERVE_V1_IMAGES (the public route computes nothing then), as is
// FEED_GO_V1_IMAGES_SERVE_SESSION; FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN is refused without
// FEED_GO_BEARER_AUTH or without FEED_GO_V1_IMAGES_SERVE_BEARER (the key path it reuses), and
// FEED_GO_V1_ANSWER_UNKNOWN_KEY without FEED_GO_BEARER_AUTH.
// FEED_GO_V1_MODELS_SERVE_CREDENTIAL is refused without
// FEED_GO_BEARER_AUTH or without FEED_GO_SERVE_V1_MODELS, FEED_GO_V1_MODELS_SERVE_SESSION_ANON without
// FEED_GO_SERVE_V1_MODELS, and FEED_GO_V1_MODELS_SERVE_SIGNED_IN without FEED_GO_SERVE_V1_MODELS or with
// neither FEED_GO_V1_MODELS_SERVE_SESSION_ANON nor FEED_GO_V1_MODELS_SERVE_CREDENTIAL (the two reads
// whose signed-in callers it answers: with neither, it would answer nobody).
func (c V1Models) Validate(bearerAuth bool) error {
	if c.OriginHosts && !c.ServeOrigin {
		return errors.New("FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS is on without FEED_GO_V1_MODELS_SERVE_ORIGIN: GET /api/v1/models/[id] decides an Origin only with that switch, so it would decide no origin host")
	}
	if c.IDServeOriginPreflight && !c.ServeOrigin {
		return errors.New("FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT is on without FEED_GO_V1_MODELS_SERVE_ORIGIN: an OPTIONS /api/v1/models/[id] Origin is decided only with that switch's block-app allow-list, so it would answer nothing")
	}
	if c.ServeQueryUTF8 && !c.ServeQueryEncoding {
		return errors.New("FEED_GO_V1_MODELS_SERVE_QUERY_UTF8 is on without FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING: GET /api/v1/models reads invalid UTF-8 as the app does only on the lenient decoding that switch turns on, so it would decide nothing")
	}
	if c.Serve && c.FallbackURL == "" {
		return errors.New("FEED_GO_SERVE_V1_MODELS is on without FEED_GO_V1_FALLBACK_URL: the public model routes need the Node app that serves /api/v1 for their fallbacks")
	}
	if c.ServeImages && c.ImagesFallbackURL == "" {
		return errors.New("FEED_GO_SERVE_V1_IMAGES is on without FEED_GO_V1_IMAGES_FALLBACK_URL: the public images route needs the Node app that serves /api/v1/images for its fallbacks (FEED_GO_V1_FALLBACK_URL is never used for it)")
	}
	if c.ServeQuery && c.SearchHost == "" {
		return errors.New("FEED_GO_V1_MODELS_SERVE_QUERY is on without SEARCH_HOST: a text query on GET /api/v1/models reads the search index the Node app reads")
	}
	if c.BearerAuth && !bearerAuth {
		return errors.New("FEED_GO_V1_BEARER_AUTH is on without FEED_GO_BEARER_AUTH: GET /api/v1/models/{id} reads API keys with the key resolver that switch turns on")
	}
	if c.ModelVersionsServeCredential && !bearerAuth {
		return errors.New("FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL is on without FEED_GO_BEARER_AUTH: GET /api/v1/model-versions/{id} reads API keys and sessions with the resolver that switch turns on")
	}
	if c.ModelVersionsServeCredential && !c.ServeModelVersions {
		return errors.New("FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL is on without FEED_GO_SERVE_V1_MODEL_VERSIONS: the route computes nothing, so it would answer no credential")
	}
	if c.ModelVersionsAnswerMethod && !c.ServeModelVersions {
		return errors.New("FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD is on without FEED_GO_SERVE_V1_MODEL_VERSIONS: the route answers nothing, so it would answer no method")
	}
	if c.ServeCredential && !bearerAuth {
		return errors.New("FEED_GO_V1_MODELS_SERVE_CREDENTIAL is on without FEED_GO_BEARER_AUTH: GET /api/v1/models reads API keys with the key resolver that switch turns on")
	}
	if c.ServeCredential && !c.Serve {
		return errors.New("FEED_GO_V1_MODELS_SERVE_CREDENTIAL is on without FEED_GO_SERVE_V1_MODELS: the public model routes compute nothing, so it would answer no API key")
	}
	if c.ServeSessionAnon && !c.Serve {
		return errors.New("FEED_GO_V1_MODELS_SERVE_SESSION_ANON is on without FEED_GO_SERVE_V1_MODELS: the public model routes compute nothing, so it would answer no session cookie")
	}
	if c.ServeSignedIn && !c.Serve {
		return errors.New("FEED_GO_V1_MODELS_SERVE_SIGNED_IN is on without FEED_GO_SERVE_V1_MODELS: the public model routes compute nothing, so it would answer no signed-in caller")
	}
	if c.ServeOwnUsername && !c.ServeSignedIn {
		return errors.New("FEED_GO_V1_MODELS_SERVE_OWN_USERNAME is on without FEED_GO_V1_MODELS_SERVE_SIGNED_IN: GET /api/v1/models answers a viewer only with that switch, so it would answer no own username filter")
	}
	if c.ServeKeyProvider && !c.ServeCredential {
		return errors.New("FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER is on without FEED_GO_V1_MODELS_SERVE_CREDENTIAL: GET /api/v1/models reads an API key only with that switch, so it would answer no provider token")
	}
	if c.ServeBearerWithCookie && !c.ServeCredential {
		return errors.New("FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE is on without FEED_GO_V1_MODELS_SERVE_CREDENTIAL: GET /api/v1/models reads an API key only with that switch, so it would answer no key sent with a session cookie")
	}
	if c.ServeOAuthKey && !c.ServeCredential {
		return errors.New("FEED_GO_V1_MODELS_SERVE_OAUTH_KEY is on without FEED_GO_V1_MODELS_SERVE_CREDENTIAL: GET /api/v1/models reads an API key only with that switch, so it would answer no OAuth key")
	}
	if c.ServeSignedIn && !c.ServeSessionAnon && !c.ServeCredential {
		return errors.New("FEED_GO_V1_MODELS_SERVE_SIGNED_IN is on without FEED_GO_V1_MODELS_SERVE_SESSION_ANON or FEED_GO_V1_MODELS_SERVE_CREDENTIAL: GET /api/v1/models reads a session cookie only with the first and an API key only with the second, so it would answer no signed-in caller")
	}
	if c.ImagesBearerAuth && !bearerAuth {
		return errors.New("FEED_GO_V1_IMAGES_BEARER_AUTH is on without FEED_GO_BEARER_AUTH: GET /api/v1/images reads API keys with the key resolver that switch turns on")
	}
	if c.ImagesServeBearer && !bearerAuth {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_BEARER is on without FEED_GO_BEARER_AUTH: GET /api/v1/images reads API keys with the key resolver that switch turns on")
	}
	if c.ParityImages && c.ImagesFallbackURL == "" {
		return errors.New("FEED_GO_SERVE_PARITY_V1_IMAGES is on without FEED_GO_V1_IMAGES_FALLBACK_URL: an images replay goes to the Node app that route hands back to")
	}
	if c.ImagesServeBearer && !c.ServeImages {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_BEARER is on without FEED_GO_SERVE_V1_IMAGES: the public images route computes nothing, so it would answer no API key")
	}
	if c.AnswerUnknownKey && !bearerAuth {
		return errors.New("FEED_GO_V1_ANSWER_UNKNOWN_KEY is on without FEED_GO_BEARER_AUTH: the public v1 routes read API keys with the key resolver that switch turns on")
	}
	if c.ImagesServeQueryToken && !bearerAuth {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN is on without FEED_GO_BEARER_AUTH: GET /api/v1/images reads a ?token= API key with the key resolver that switch turns on")
	}
	if c.ImagesServeQueryToken && !c.ImagesServeBearer {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN is on without FEED_GO_V1_IMAGES_SERVE_BEARER: a ?token= API key is decided on the public images route's key path, which that switch turns on")
	}
	for _, sw := range []struct {
		on   bool
		name string
	}{
		{c.ImagesServeKeyNone, "FEED_GO_V1_IMAGES_SERVE_KEY_NONE"},
		{c.ImagesServeKeyScope, "FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE"},
		{c.ImagesServeOAuthKey, "FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY"},
	} {
		if sw.on && !c.ImagesServeBearer {
			return errors.New(sw.name + " is on without FEED_GO_V1_IMAGES_SERVE_BEARER: GET /api/v1/images decides an API credential only with that switch, so it would decide none")
		}
	}
	if c.SearchServeOAuthKey && !c.RestScopeEnforceSet {
		return errors.New("FEED_GO_SEARCH_SERVE_OAUTH_KEY is on without REST_SCOPE_ENFORCE: site search answers an OAuth key signed out or as its user as the app's REST_SCOPE_ENFORCE decides it, so set it as the app's pods have it")
	}
	if c.SearchServeScopedKey && !c.RestScopeEnforceSet {
		return errors.New("FEED_GO_SEARCH_SERVE_SCOPED_KEY is on without REST_SCOPE_ENFORCE: site search answers a scoped API key signed out or as its user as the app's REST_SCOPE_ENFORCE decides it, so set it as the app's pods have it")
	}
	if c.ImagesServeKeyScope && !c.RestScopeEnforceSet {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE is on without REST_SCOPE_ENFORCE: a key short of the images route's scope is answered as the app's REST_SCOPE_ENFORCE decides it, so set it as the app's pods have it")
	}
	if c.ImagesServeSession && !c.ServeImages {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_SESSION is on without FEED_GO_SERVE_V1_IMAGES: the public images route computes nothing, so it would answer no session")
	}
	return nil
}

// ValidateOrigin refuses FEED_GO_V1_MODELS_SERVE_ORIGIN unless BLOCK_ALLOWED_ORIGINS, APPS_DOMAIN and
// APP_ASSISTANT_PREVIEW_DOMAIN are each set (to "" where the app has none): the decision reads the
// app's values, and an unset one here where the app sets it would answer an origin the app allows as
// one it does not, so each must be mirrored explicitly.
func (c V1Models) ValidateOrigin() error {
	if !c.ServeOrigin {
		return nil
	}
	for _, v := range []struct {
		set  bool
		name string
	}{
		{c.BlockAllowedOriginsSet, "BLOCK_ALLOWED_ORIGINS"},
		{c.AppsDomainSet, "APPS_DOMAIN"},
		{c.PreviewDomainSet, "APP_ASSISTANT_PREVIEW_DOMAIN"},
	} {
		if !v.set {
			return errors.New("FEED_GO_V1_MODELS_SERVE_ORIGIN is on without " + v.name + ": GET /api/v1/models/{id} decides an Origin with the app's own value, so set it as the app has it (\"\" for none)")
		}
	}
	return nil
}

// ValidateModelVersionsParityKeys refuses FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS without a key to sign the
// replays (secret: Config.ParityReplaySecret): unsigned, the Node app would bookkeep every replayed key a
// second time.
func (c V1Models) ValidateModelVersionsParityKeys(secret string) error {
	if c.ModelVersionsParityKeys && strings.TrimSpace(secret) == "" {
		return errors.New("FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS is on without AUTH_INTERNAL_TOKEN or FEED_GO_PARITY_REPLAY_SECRET: a key replay to the Node app must be signed")
	}
	return nil
}

// RestScopeEnforcement is the app's REST_SCOPE_ENFORCE schema (src/env/server-schema.ts:
// `z.enum(['off', 'report', 'enforce']).default('off').catch('off')`): one of the three values exactly,
// case and spaces included, or `off`.
func RestScopeEnforcement(v string) string {
	switch v {
	case "off", "report", "enforce":
		return v
	}
	return "off"
}

// ValidateImagesOAuthKey refuses FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY unless the principal-cache miss
// fill is wired (missFill: FEED_GO_BEARER_KEY_MISS_FILL on, outside eval mode and a frozen clock): an
// OAuth key is never cached, so without that primary read every one would still be handed back as a
// miss, and the setting would claim what it cannot do.
func (c V1Models) ValidateImagesOAuthKey(missFill bool) error {
	if c.ImagesServeOAuthKey && !missFill {
		return errors.New("FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY is on without FEED_GO_BEARER_KEY_MISS_FILL: an OAuth key is never in the principal cache, so its ApiKey row is read from the primary by the miss fill that switch turns on (never in eval mode)")
	}
	return nil
}

// ValidateSearchOAuthKey refuses FEED_GO_SEARCH_SERVE_OAUTH_KEY unless the principal-cache miss fill
// is wired (missFill: FEED_GO_BEARER_KEY_MISS_FILL on, outside eval mode and a frozen clock): an OAuth
// key is never cached, so without that primary read every one would still be handed back as a miss,
// and the setting would claim what it cannot do.
func (c V1Models) ValidateSearchOAuthKey(missFill bool) error {
	if c.SearchServeOAuthKey && !missFill {
		return errors.New("FEED_GO_SEARCH_SERVE_OAUTH_KEY is on without FEED_GO_BEARER_KEY_MISS_FILL: an OAuth key is never in the principal cache, so its ApiKey row is read from the primary by the miss fill that switch turns on (never in eval mode)")
	}
	return nil
}

// ValidateOwnList refuses FEED_GO_V1_MODELS_SERVE_OWN_LIST without FEED_GO_V1_MODELS_SERVE_SIGNED_IN
// (the session and full-key viewers it answers own lists for are that switch's) or without
// REST_SCOPE_ENFORCE set: a scoped key's 401 follows the app's value, and an unset one here where the
// app sets it would answer a key the app refuses, so it must be mirrored explicitly from the app's own
// setting. It also refuses FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT without
// FEED_GO_V1_MODELS_SERVE_OWN_LIST (no favorites list is read without it) or without
// FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED (without it the list falls back on that sort before
// any own list is read): either way the setting would claim what it cannot do.
func (c V1Models) ValidateOwnList() error {
	if c.ServeOwnListRecent && !c.ServeOwnList {
		return errors.New("FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT is on without FEED_GO_V1_MODELS_SERVE_OWN_LIST: GET /api/v1/models reads a favorites list only with that switch")
	}
	if c.ServeOwnListRecent && !c.AnswerSortRecentlyAdded {
		return errors.New("FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT is on without FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED: GET /api/v1/models reads sort=Recently Added only with that switch")
	}
	if !c.ServeOwnList {
		return nil
	}
	if !c.ServeSignedIn {
		return errors.New("FEED_GO_V1_MODELS_SERVE_OWN_LIST is on without FEED_GO_V1_MODELS_SERVE_SIGNED_IN: GET /api/v1/models answers an own list only for a viewer that switch decides")
	}
	if !c.RestScopeEnforceSet {
		return errors.New("FEED_GO_V1_MODELS_SERVE_OWN_LIST is on without REST_SCOPE_ENFORCE: a scoped key's 401 on an own list follows the app's REST_SCOPE_ENFORCE, so set it as the app's pods have it")
	}
	return nil
}

// ValidateMisses refuses any of the v1 models miss switches (FEED_GO_V1_MODELS_SERVE_DATA_MISS,
// _TAGS_MISS, _TAG_NAME_STALE, _SHOWCASE_MISS, _FILES_MISS, _GALLERY_SETTINGS_MISS, _MEMBERSHIP_MISS) without computeMisses (FEED_GO_COMPUTE_MISSES,
// Config.ComputeMisses): with no miss computation every such miss would fall back anyway, so the
// setting would claim what it cannot do.
func (c V1Models) ValidateMisses(computeMisses bool) error {
	if computeMisses {
		return nil
	}
	for _, sw := range []struct {
		on   bool
		name string
	}{
		{c.ServeDataMiss, "FEED_GO_V1_MODELS_SERVE_DATA_MISS"},
		{c.ServeTagsMiss, "FEED_GO_V1_MODELS_SERVE_TAGS_MISS"},
		{c.ServeTagNameStale, "FEED_GO_V1_MODELS_SERVE_TAG_NAME_STALE"},
		{c.ServeShowcaseMiss, "FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS"},
		{c.ServeFilesMiss, "FEED_GO_V1_MODELS_SERVE_FILES_MISS"},
		{c.ServeGallerySettingsMiss, "FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS"},
		{c.ServeMembershipMiss, "FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS"},
	} {
		if sw.on {
			return errors.New(sw.name + " is on without FEED_GO_COMPUTE_MISSES: that miss on the v1 model routes is computed by the miss computation that switch turns on")
		}
	}
	return nil
}

// ValidateOAuthKey refuses FEED_GO_V1_MODELS_SERVE_OAUTH_KEY unless the principal-cache miss fill is
// wired (missFill: FEED_GO_BEARER_KEY_MISS_FILL on, outside eval mode and a frozen clock): an OAuth key
// is never cached, so without that primary read every one would still be handed back as a miss, and
// the setting would claim what it cannot do.
func (c V1Models) ValidateOAuthKey(missFill bool) error {
	if c.ServeOAuthKey && !missFill {
		return errors.New("FEED_GO_V1_MODELS_SERVE_OAUTH_KEY is on without FEED_GO_BEARER_KEY_MISS_FILL: an OAuth key is never in the principal cache, so its ApiKey row is read from the primary by the miss fill that switch turns on (never in eval mode)")
	}
	return nil
}

// ValidateUsernameMiss refuses FEED_GO_V1_MODELS_SERVE_USERNAME_MISS unless the primary is open
// (primaryOpen: FEED_GO_COMPUTE_MISSES on and a FEED_GO_CACHE_WRITEBACK cache that reads the primary,
// which is when the process opens DATABASE_URL): without it every username miss would fall back
// anyway, so the setting would claim what it cannot do.
func (c V1Models) ValidateUsernameMiss(primaryOpen bool) error {
	if c.ServeUsernameMiss && !primaryOpen {
		return errors.New("FEED_GO_V1_MODELS_SERVE_USERNAME_MISS is on without the primary database open: it needs FEED_GO_COMPUTE_MISSES and a FEED_GO_CACHE_WRITEBACK cache that reads the primary (DATABASE_URL)")
	}
	return nil
}
