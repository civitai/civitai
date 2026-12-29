// Package server is the HTTP surface: the public tRPC path for the one procedure (and `model.getAll`'s
// and `image.getInfinite`'s, computed only with ServeModelGetAll / ServeInfinite), the public REST
// `GET /api/v1/models` routes (computed only with ServeV1Models, v1models_serve.go) and
// `GET /api/v1/images` route (computed only with ServeV1Images, v1images_serve.go), and the internal
// shadow-compare endpoints (that procedure, `image.getInfinite`, `model.getAll`, and the public REST
// `GET /api/v1/images` and `/api/v1/models` routes).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/trace"

	"github.com/civitai/civitai/apps/feed-go/internal/activesales"
	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auctions"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/checknotifications"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/contestdetails"
	"github.com/civitai/civitai/apps/feed-go/internal/dbpool"
	"github.com/civitai/civitai/apps/feed-go/internal/devalue"
	"github.com/civitai/civitai/apps/feed-go/internal/donationgoal"
	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
	"github.com/civitai/civitai/apps/feed-go/internal/entitycollaborators"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/followedannouncements"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/homeblock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
	"github.com/civitai/civitai/apps/feed-go/internal/placementspace"
	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/resourceselect"
	"github.com/civitai/civitai/apps/feed-go/internal/safe"
	"github.com/civitai/civitai/apps/feed-go/internal/searchhydration"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
	"github.com/civitai/civitai/apps/feed-go/internal/sitechrome"
	"github.com/civitai/civitai/apps/feed-go/internal/stickercosmetics"
	"github.com/civitai/civitai/apps/feed-go/internal/stickerplacements"
	"github.com/civitai/civitai/apps/feed-go/internal/storylineposts"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
	"github.com/civitai/civitai/apps/feed-go/internal/votabletags"
)

// Procedure is the one tRPC path this service answers.
const Procedure = "image.getImagesAsPostsInfinite"

// ProcedureInfinite is the tRPC procedure shadowed at /internal/shadow/<it>, and served on the public
// route only with Server.ServeInfinite (FEED_GO_SERVE_INFINITE, default off).
const ProcedureInfinite = "image.getInfinite"

// ProcedureModelGetAll is the tRPC procedure shadowed at /internal/shadow/<it>, and served on the public
// route only with Server.ServeModelGetAll (FEED_GO_SERVE_MODEL_GETALL, default off).
const ProcedureModelGetAll = "model.getAll"

// Endpoint labels: every feed_go_* series carries `feed_endpoint`, one of these, so CPU per call and
// parity read per endpoint (DESIGN.md §10).
const (
	EndpointAsPosts     = "as-posts"     // tRPC image.getImagesAsPostsInfinite
	EndpointV1Images    = "v1-images"    // REST GET /api/v1/images
	EndpointInfinite    = "infinite"     // tRPC image.getInfinite (served only with ServeInfinite)
	EndpointModelGetAll = "model-getall" // tRPC model.getAll (served only with ServeModelGetAll)
)

// Endpoints is every feed_endpoint value, in a fixed order (the seeded series are per endpoint).
var Endpoints = []string{EndpointAsPosts, EndpointV1Images, EndpointInfinite, EndpointModelGetAll, EndpointV1Models, EndpointV1ModelsID, EndpointAssociated, EndpointSearch}

// ShadowEndpoints are the endpoints a shadow sample is compared for (their shadow-mode series are
// seeded): every one but site search, whose Node implementation is deleted (DESIGN.md §20.3), so
// nothing samples it and its shadow endpoint and handler are gone. as-posts (§20.1), v1-models-id
// (§20.7) and v1-images (§20.5) are not sampled either and their shadow endpoints are not mounted, but
// they stay listed (their series seeded at 0) because their shadow handlers remain for the golden and
// port tests.
var ShadowEndpoints = []string{EndpointAsPosts, EndpointV1Images, EndpointInfinite, EndpointModelGetAll, EndpointV1Models, EndpointV1ModelsID, EndpointAssociated}

// V1ImagesPath is the REST route the v1-images shadow describes.
const V1ImagesPath = "/api/v1/images"

// DefaultRequestBudget bounds one computation (Server.RequestBudget, FEED_GO_REQUEST_BUDGET_MS): the
// served path and a shadow sample's compute both run under it. Past it the request falls back
// (reason `deadline`) and nothing computed so far is sent.
const DefaultRequestBudget = 6 * time.Second

// NodeParityBudget bounds a public image.getInfinite or model.getAll computation under
// NodeTimeoutParity, in place of the request budget (never below it: Server.serveBudget).
//
// Why: the app's procedures have no request deadline of their own. getInfinite makes one feed call
// under its own 5 s FEED_PRIMARY_TIMEOUT_MS and then loads the page's rows, and getAll runs its
// statements to their end; neither gives up on the request itself. Under the request budget (6 s) a
// computation that outlives it is the `deadline` fallback, and the app then starts the request again
// from the beginning. This budget is past anything those procedures take in a working cluster, and
// short of the time the edge in front of the service waits for an answer, so it is the app's
// behaviour, bounded only where the edge would end the request anyway.
const NodeParityBudget = 90 * time.Second

// ListenerBudget is the budget the public listener's write deadline is sized for
// (PublicHTTPServer): the longest budget any public route computes under (serveBudget), so the
// request budget, or NodeParityBudget when a parity switch puts a route under it and that is the
// longer.
func (s *Server) ListenerBudget() time.Duration {
	b := s.budget()
	for _, e := range ServedEndpoints {
		b = max(b, s.serveBudget(e))
	}
	return b
}

// shadowSampleTimeout bounds a whole shadow sample (compute under the request budget, then compare).
const shadowSampleTimeout = 30 * time.Second

// verifiedBotHeader is VERIFIED_BOT_HEADER: a verified crawler is "authorized" where NSFW is viewable.
const verifiedBotHeader = "x-civitai-verified-bot"

// sampledKey marks a request rebuilt from a Node sample (a shadow comparison or a Go-first probe):
// its headers are the ones the app's route saw after applyApiRequestPolicy.
type sampledKey struct{}

func withSampled(ctx context.Context) context.Context {
	return context.WithValue(ctx, sampledKey{}, true)
}

func isSampled(ctx context.Context) bool {
	v, _ := ctx.Value(sampledKey{}).(bool)
	return v
}

// crawlerKey carries the verified-crawler decision trpcRequestPolicy made for a public request (the
// crawler's name, "" for none), as applyApiRequestPolicy leaves it in the request's header.
type crawlerKey struct{}

func withCrawlerDecision(ctx context.Context, bot string) context.Context {
	return context.WithValue(ctx, crawlerKey{}, bot)
}

// crawlerDecision is the decision withCrawlerDecision carries ("" for none); decided false when the
// request had none made here (ServeCrawlers off, a REST route, a Node sample).
func crawlerDecision(ctx context.Context) (bot string, decided bool) {
	bot, decided = ctx.Value(crawlerKey{}).(string)
	return bot, decided
}

// policyHeader is h as the app's API request policy leaves it for a request whose verified-crawler
// header this service decided (applyApiRequestPolicy: the crawler set, or the header removed), so an
// eval capture of it reads as the app's route saw it; h itself, unchanged, when nothing was decided.
func policyHeader(h http.Header, bot string, decided bool) http.Header {
	if !decided {
		return h
	}
	h = h.Clone()
	if bot != "" {
		h.Set(verifiedBotHeader, bot)
	} else {
		h.Del(verifiedBotHeader)
	}
	return h
}

// verifiedCrawler is requestVerifiedCrawler (src/server/utils/browsing-level.ts) as the app reads it
// after applyApiRequestPolicy has decided the header:
//
//   - on a Node sample, the app has already decided it, so its value is read as the app parses it
//     (parseVerifiedBotHeader: `googlebot` or `bingbot`, anything else is no crawler);
//   - on a public tRPC request with ServeCrawlers on, trpcRequestPolicy decided it as the app does
//     (apipolicy.VerifiedBot), whatever header came in;
//   - on any other public request, a crawler's user agent never gets here: apiRequestPolicy (serve)
//     hands it back first (`crawler-user-agent`). For any other user agent the app's policy removes
//     whatever header came in, so it is no crawler whatever it carries.
func verifiedCrawler(r *http.Request) bool {
	if isSampled(r.Context()) {
		v := r.Header.Get(verifiedBotHeader)
		return v == "googlebot" || v == "bingbot"
	}
	bot, _ := crawlerDecision(r.Context())
	return bot != ""
}

// servesCrawler is verifiedCrawler on the two routes that compute a verified crawler only with
// ServeCrawlers on (image.getImagesAsPostsInfinite, model.getAll); off, such a request has already
// fallen back (`verified-bot`, or `crawler-user-agent` on the public route).
func (s *Server) servesCrawler(r *http.Request) bool {
	return s.ServeCrawlers && verifiedCrawler(r)
}

// verifiedBotFallback is the `verified-bot` fallback of image.getImagesAsPostsInfinite and
// model.getAll with ServeCrawlers off: a request carrying the verified-crawler header (a Node sample's,
// the app's decision; or one sent to the public route, which the app's policy may strip) is the app's.
// On, the header is read as the app reads it (verifiedCrawler).
func (s *Server) verifiedBotFallback(r *http.Request) error {
	if !s.ServeCrawlers && r.Header.Get(verifiedBotHeader) != "" {
		return fallback.New("verified-bot")
	}
	return nil
}

// parseTRPCInput is trpc.ParseInput of r under this server's decode switches: every tRPC route reads
// its input here, so a switch reaches each of them alike.
func (s *Server) parseTRPCInput(r *http.Request) (map[string]any, error) {
	return trpc.ParseInput(r, trpc.DecodeOptions{HandBackNestedUndefined: s.TRPCHandBackNestedUndefined})
}

// Server wires a request to the port.
type Server struct {
	// Version is this binary's release (main.version), sent as VersionHeader on every public answer
	// (PublicMux). Empty, the header is not sent.
	Version string
	// HeapDump serves the heap-threshold dump (heapdump.Dumper.Handler) on the internal listener only;
	// nil (FEED_GO_HEAP_DUMP off) mounts nothing.
	HeapDump http.Handler
	// Readiness answers the internal /readyz (the zero value is ready); Drain fails it at shutdown.
	Readiness Readiness
	Resolver  *auth.Resolver
	// CallerLimit is the signed-in tRPC caller rate limit (FEED_GO_TRPC_CALLER_LIMIT, behind the app's
	// trpc-caller-rate-limit flag; nil: none), on every public tRPC route (withCallerLimit).
	CallerLimit *CallerLimit
	// KeyThrottle is the failed-API-key-authentication throttle (behind the app's api-key-auth-throttle
	// flag; nil: none), applied to every public request by PublicMux (withKeyThrottle).
	KeyThrottle *auth.KeyThrottle
	Deps        *feed.Deps
	Hosts       browsing.HostColors
	// HostPrimaries is each color's SERVER_DOMAIN_<COLOR> (config.HostPrimaries): the board color of
	// image.getInfinite's `newCreators` reads it.
	HostPrimaries map[string]string
	// GenerationData reads GenerationDataLoginFlag per host color (gendata.go). While it is on, a
	// signed-out image.getInfinite answers without `metaSelect` and a served `/api/v1/images?withMeta=
	// true` is counted against V1MetaRate; while it is unknown, either request is handed back. nil
	// (no FLIPT_URL): the flag reads off, and nothing changes.
	GenerationData *GenerationDataGate
	// V1MetaRate is the cache cluster the `images-meta` rate-limit windows live on (chargeV1Meta);
	// V1MetaRateKeyPrefix is prefixCacheKey's namespace (CACHE_KEY_NAMESPACE + ":", empty in
	// production). nil while the flag is on: every `withMeta=true` request is handed back.
	V1MetaRate          V1MetaCounter
	V1MetaRateKeyPrefix string
	// GenerationDataViewer reads GenerationDataLoginFlag per viewer, as Node's getFeatureFlags evaluates
	// it for a signed-in or keyed caller (entity the user's id, buildFliptContext(user, host)). Read only
	// with V1ImagesServeMetaViewer on (v1MetaViewerDecision); nil (no FLIPT_URL): such a caller is
	// decided as before the switch.
	GenerationDataViewer UserFlagReader
	// ImageHotSort reads ImageHotSortFlag (`imageHotSort`) as the images handler's getFeatureFlags
	// evaluates it for the caller (v1hotsort.go), for a `sort=Hot` request read as Most Reactions
	// (feed.V1Ports.HotAsReactions, FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS). nil (no FLIPT_URL, or the
	// switch off): every such request is handed back (ReasonV1HotSortFlag).
	ImageHotSort UserFlagReader
	// V1ImagesServeMetaViewer is FEED_GO_V1_IMAGES_SERVE_META_VIEWER (default off): a signed-in or keyed
	// `/api/v1/images?withMeta=true` is decided on the flag as evaluated for its user
	// (GenerationDataViewer): off, served uncounted; on, counted on its user's `images-meta` window.
	// Off, such a request is handed back (`generation-data-viewer`) unless the anonymous answer is off.
	V1ImagesServeMetaViewer bool
	// V1ImagesAnswerMetaRateLimited is FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED (default off): a
	// `withMeta=true` request past its `images-meta` window is answered Node's 429 here
	// (nodeanswer.V1ImagesMetaRateLimited), counted as Node counts it. Off, it is handed back
	// (`v1-images-meta-rate-limited`) and Node counts and answers it.
	V1ImagesAnswerMetaRateLimited bool
	// v1MetaNow is the clock of the images-meta 429's `retryAt` (nil: time.Now).
	v1MetaNow   func() time.Time
	RegionRules []browsing.RegionRule
	// RegionBlockRules is REGION_BLOCK_CONFIG (config.RegionBlockRules): a public request from a region
	// on it is the app's 451, answered here with AnswerRegionBlocked, else handed to the route's
	// fallback, where applyApiRequestPolicy answers it.
	RegionBlockRules []browsing.RegionRule
	// AnswerRegionBlocked is FEED_GO_ANSWER_REGION_BLOCKED (default off): write the app's 451 to a
	// request from a blocked region here (writeRegionBlocked, outcome `region_blocked`) instead of
	// proxying it as the `region-blocked` fallback. Off, the request is handed back as before.
	AnswerRegionBlocked bool
	// HandBackOff is FEED_GO_HANDBACK_OFF (default empty): the public routes, by endpoint label
	// (ServedEndpoints), whose Node implementation is gone, so a request this service does not answer
	// there is never handed back: it is answered with an explicit 503 here (handback_off.go). Empty,
	// every route hands back as before.
	HandBackOff map[string]bool
	// The fixed answers (fixed_answer.go, DESIGN.md §6.3), each FEED_GO_* switch default off: a
	// request the Node app answers with a response the request alone decides is written here (outcome
	// `fixed_answer`) instead of handed back. Off, it is the same fallback as before.
	//
	// V1ModelsAnswerMethod is FEED_GO_V1_MODELS_ANSWER_METHOD: `/api/v1/models` to a method other than
	// GET, MixedAuthEndpoint's CORS preflight 200 (OPTIONS) or 405 (anything else).
	V1ModelsAnswerMethod bool
	// V1ModelsIDServeMethods is FEED_GO_V1_MODELS_ID_SERVE_METHODS: on `/api/v1/models/{id}`, HEAD and
	// a POST with no body computed as a GET (PublicEndpoint has no method gate), and OPTIONS without
	// an Origin or an Authorization answered with the CORS preflight's 200.
	V1ModelsIDServeMethods bool
	// V1ModelsIDServeBearerSpace is FEED_GO_V1_MODELS_ID_SERVE_BEARER_SPACE: on `/api/v1/models/{id}`,
	// a bearer with a space or tab inside it is looked up as any bearer (auth.DetailOptions.InnerSpace)
	// instead of handed back (`bearer-malformed`).
	V1ModelsIDServeBearerSpace bool
	// V1ModelsIDServeBearerLatin1 is FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1: on `/api/v1/models/{id}`,
	// a bearer holding a byte above 0x7f is read as Node reads it and looked up as any bearer
	// (auth.DetailOptions.Latin1) instead of handed back (`bearer-malformed`).
	V1ModelsIDServeBearerLatin1 bool
	// V1ModelsIDServeOAuthKey is FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY: on `/api/v1/models/{id}`, a key
	// the app never caches is read from its primary row and decided as withBlockScope decides it
	// (auth.DetailOptions.OAuthKey) instead of handed back (`bearer-key-uncacheable`).
	V1ModelsIDServeOAuthKey bool
	// V1ModelsIDServeOtherMethods is FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS (default off; with
	// V1ModelsIDServeMethods): `/api/v1/models/{id}` to a bodyless PUT, PATCH or DELETE is computed as a
	// GET, as PublicEndpoint (no method gate) answers it (civitai.com 2026-12-01: each the GET's 200).
	// Off, each is the `method` fallback.
	V1ModelsIDServeOtherMethods bool
	// V1ModelsIDServeOriginPreflight is FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT (default off; with
	// V1ModelsIDServeMethods and V1ModelsServeOrigin): `/api/v1/models/{id}` to a preflight (OPTIONS, no
	// Authorization) whose Origin the block-app allow-list does not accept (BlockOrigins) is answered
	// with the preflight's 200, as withBlockScope passes it to PublicEndpoint (v1ModelsIDPreflightOrigin).
	// Off, any preflight with an Origin is the `method` fallback.
	V1ModelsIDServeOriginPreflight bool
	// V1ImagesServeMethods is FEED_GO_V1_IMAGES_SERVE_METHODS: the same on `/api/v1/images` (no
	// block-scope middleware, so every OPTIONS is the preflight's 200).
	V1ImagesServeMethods bool
	// V1ImagesServeOtherMethods is FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS (default off; with
	// V1ImagesServeMethods): a bodyless PUT, PATCH or DELETE on `/api/v1/images` is computed as a GET
	// (PublicEndpoint has no method gate), instead of `method`; with it on, a request Next's body parser
	// reads first is `method-body` and any other method `method-other`.
	V1ImagesServeOtherMethods bool
	// V1ImagesServeCrawlers is FEED_GO_V1_IMAGES_SERVE_CRAWLERS (default off): the public
	// `/api/v1/images` route decides the verified-crawler header as the app's API request policy does
	// (v1ImagesRequestPolicy, the tRPC routes' trpcRequestPolicy) instead of the `crawler-user-agent`
	// hand-back; a request only the app reads exactly is `crawler-unreadable`.
	V1ImagesServeCrawlers bool
	// V1ModelsAnswerAuthOnly is FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY: `/api/v1/models`' 401 to a
	// signed-out caller naming `favorites` or `hidden`.
	V1ModelsAnswerAuthOnly bool
	// V1ModelsAnswerPageLimit is FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT: `/api/v1/models`' paging 429.
	V1ModelsAnswerPageLimit bool
	// V1ImagesAnswerPageLimit is FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT: `/api/v1/images`' paging 429.
	V1ImagesAnswerPageLimit bool
	// V1ImagesAnswerFeedRefused is FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED: `/api/v1/images`' 400 to a
	// query the feed mapper refuses (`feed-refused`).
	V1ImagesAnswerFeedRefused bool
	// V1ImagesAnswerCursor is FEED_GO_V1_IMAGES_ANSWER_CURSOR: `/api/v1/images`' 400 to a cursor that
	// is neither the feed's own nor an offset in range (`v1-cursor`).
	V1ImagesAnswerCursor bool
	// V1ImagesServeUsernameMiss is FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS (default off): with the primary
	// read wired (feed.V1Deps.Primary), `/api/v1/images`' legacy-path 404 to a username neither database
	// has (nodeanswer.V1ImagesUserNotFound), written here; the feed path's empty page and a user found on
	// the primary are computed by the port. Off, the `v1-username-miss` hand-back.
	V1ImagesServeUsernameMiss bool
	// TRPCAnswerOrigin is FEED_GO_TRPC_ANSWER_ORIGIN: on the public tRPC routes, the app's 401 to a
	// request from an origin it does not accept that carries no credential (errOriginFor). Only for a
	// deployment in front of a production build of the app (a non-production build accepts every
	// origin).
	TRPCAnswerOrigin bool
	// TRPCAnswerMalformed is FEED_GO_TRPC_ANSWER_MALFORMED: on the public tRPC routes, an answer at the
	// app's status and tRPC code, with this service's own message, to a request the app certainly
	// refuses (nodeanswer.TRPCMalformed: malformedAnswer's callers). A malformed envelope is answered
	// 400, as the app answers it. Off, each is its fallback, handed back as before.
	TRPCAnswerMalformed bool
	// TRPCHandBackNestedUndefined is FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED (default off): on every
	// tRPC route reading an input (parseTRPCInput), a nested superjson `undefined` annotation over a
	// value that is not null is the `input-envelope` hand-back (trpc.DecodeOptions, branch
	// `annotation`). Off, the value there is read as it is, as before the switch.
	TRPCHandBackNestedUndefined bool
	// InfiniteServeInputEnvelope is FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE: on the public
	// image.getInfinite route, the app's 400 (its ZodError) to an unbatched GET with no `input` that
	// carries no credential (errNoInputFor). Off, it is the `input-envelope` fallback, as before.
	InfiniteServeInputEnvelope bool
	// InfiniteServeBatch is FEED_GO_INFINITE_SERVE_BATCH: on the public image.getInfinite route, a tRPC
	// batch of one call (batchOfOneInput) is computed as the unbatched call and, served, written as the
	// app writes a batch (writeBatchOfOne); anything but a served page is handed back as the request
	// came. Off, every batch is the `input-envelope` fallback, as before.
	InfiniteServeBatch bool
	// ServeTRPCBatch is FEED_GO_SERVE_TRPC_BATCH (trpc_batch.go, DESIGN.md §38): a tRPC batch of the
	// batch-served procedures (`/api/trpc/<p1>,<p2>?batch=1`, or `?batch=1` on one of their own routes)
	// is served when every call in it is, each computed here as its own route computes it, and written
	// as the app writes a batch; anything else hands the whole batch back as it came (`batch-partial`,
	// `batch-shape`). Off, the multi-procedure route hands every batch back (`trpc-batch-off`) and each
	// procedure's own route keeps its `input-envelope` hand-back of a batch, as before.
	ServeTRPCBatch bool
	// batchCallHook runs at the start of each tRPC batch call's decision (tests only).
	batchCallHook func(procedure string)
	// batchCalls counts the tRPC batch calls running, an abandoned one included (it outlives its
	// request until it ends); tests wait on it.
	batchCalls sync.WaitGroup
	// AnswerInfiniteFeedUnavailable is FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE (default off): on the
	// public image.getInfinite route, write the app's 503 here (writeFeedUnavailable, outcome
	// `feed_unavailable`) for a feed-service failure the app answers with it whatever
	// feed-service-degrade says (feed.UnavailableError), instead of handing the request back as the
	// `feed-unavailable` / `feed-status` fallback, where the app calls the feed again. That second call
	// is made here instead, once, before the 503 (feed.WithFeedRetry, feed_go_feed_retry_total). Off,
	// the request is handed back as before, with no retry here.
	AnswerInfiniteFeedUnavailable bool
	// AnswerInfiniteFeedUnavailableNoTime is FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME (default
	// off): with AnswerInfiniteFeedUnavailable on, a failed feed call whose retry the request's budget
	// has no room for (less than one whole feed call left) gets a short second call here with the time
	// left (feed.WithShortRetry, at least feed.ShortRetryMin; outcomes short_recovered /
	// short_handed_back) instead of being handed back at once. A failed short call is handed back as
	// before: the switch never answers a 503 the hand-back would not have. (The name is from its first
	// version, which answered that failure with the 503.) Off, or with AnswerInfiniteFeedUnavailable
	// off, nothing changes.
	AnswerInfiniteFeedUnavailableNoTime bool
	// NodeTimeoutParity is FEED_GO_NODE_TIMEOUT_PARITY (default off): the public image.getInfinite and
	// model.getAll routes time out as the app's own procedures do (NodeParityBudget,
	// ServeInfiniteHTTP). Off, both run under the request budget, as before.
	NodeTimeoutParity bool
	// V1NodeTimeoutParity is FEED_GO_V1_NODE_TIMEOUT_PARITY (default off): the public
	// `GET /api/v1/models` list and `GET /api/v1/images` routes time out as the app's handlers do
	// (NodeParityBudget, serveBudget). Off, both run under the request budget, as before.
	V1NodeTimeoutParity bool
	// ParityLongInFlight is FEED_GO_NODE_PARITY_LONG_IN_FLIGHT (0 = DefaultParityLongInFlight): how many
	// NodeTimeoutParity and V1NodeTimeoutParity computations a pod runs past the request budget at once,
	// all routes together (parityLongSlot).
	ParityLongInFlight int
	// ServeCrawlers is FEED_GO_SERVE_CRAWLERS (default off): on the three tRPC feed routes the
	// verified-crawler header is decided here as the app's API request policy decides it
	// (apipolicy.VerifiedBot: the user agent, the client address, the crawlers' published ranges)
	// instead of handing every crawler user agent to the app (`crawler-user-agent`), and a verified
	// crawler is computed as the app computes it (verifiedCrawler): signed in for the domain cap where
	// NSFW is viewable, signed out elsewhere, never a viewer, never edge-cached. A crawler request only
	// the app can read exactly is the narrower `crawler-unreadable` fallback (apipolicy.ErrUnreadable).
	// image.getImagesAsPostsInfinite and model.getAll also compute a shadow sample that carries the
	// app's verified-crawler header (off, they fall back `verified-bot`), and on the public route ignore
	// an incoming header the app's policy strips. The REST routes are unchanged.
	ServeCrawlers bool
	// AsPostsMetricsFullWait is FEED_GO_AS_POSTS_METRICS_FULL_WAIT (default off): on the public
	// image.getImagesAsPostsInfinite route, a metrics lookup whose wait on another process's populate
	// lock ran out is continued to Node's budget and answered as Node does, an image whose stats never
	// landed statsUnknown (hydrate.WithMetricsFullWait; the waits a process holds at once are bounded
	// by hydrate.MissCompute.MetricsFullWait). Off, it is the `metrics-miss-failed` fallback, as
	// before. Never in the shadow or the Go-first probe.
	AsPostsMetricsFullWait bool
	// AsPostsHydrateEmptyRetry is FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY (default off): on the public
	// gallery route, a feed page whose ids the replica hydrates none of is read once more after a pause
	// (feed.WithHydrateRetry, counted in feed_go_feed_hydrate_retry_total), and a second empty read is
	// Node's empty page with the feed's cursor. Off, it is the `feed-hydrate-empty` fallback.
	AsPostsHydrateEmptyRetry bool
	// Fallback serves what this service does not (a reverse proxy to the Node app). Required to serve
	// public traffic; nil only in shadow-only deployments, where the public route is not exposed.
	Fallback http.Handler
	Metrics  *Metrics
	Log      *slog.Logger
	// ShadowQueue bounds concurrent shadow comparisons; a full queue drops (never blocks Node).
	ShadowQueue chan struct{}
	// ProbeQueue bounds concurrent Go-first probes (probe.go); a full queue drops the probe. Its own
	// queue, so a probe never takes a comparison's slot; the solo-phase CPU method sees both.
	ProbeQueue chan struct{}
	// Parity is the serve-side parity sampler (serveparity.go): a sampled served answer is replayed to
	// the Node app after it is written, and compared. nil (or a zero Rate) = off.
	Parity *ServeParity
	// EvalCapture is the eval capture (evalcapture.go, FEED_GO_EVAL_CAPTURE): nil = off, and then no
	// tap does anything.
	EvalCapture *EvalCapture
	// AllowedOrigins is the app's origin allow-list (config.AllowedOriginHosts). A public request whose
	// Origin (else Referer) host is not on it is handed to Fallback: the app's isAcceptableOrigin then
	// answers it (401 in production), and this service never serves one the app would refuse. The
	// one exception is PreviewOriginSuffixes below: a preview host it admits is served here although
	// the fallback app (whose allow-list holds exact hosts only) would refuse it, so a request this
	// service hands back from such a host still gets the app's 401. A forwarded request carries the
	// no-hand-back header and gets this service's own answer instead.
	AllowedOrigins map[string]bool
	// PreviewOriginSuffixes is config.PreviewOriginSuffixes (FEED_GO_PREVIEW_ORIGIN_SUFFIXES): an
	// Origin (else Referer) host that is a proper subdomain of one is on the allow-list too
	// (AcceptableOrigin, config.OriginHostAllowed). It never makes an empty AllowedOrigins non-empty:
	// with no exact hosts configured the origin 401s are still never written (originUndecided's
	// `no-allowlist`).
	PreviewOriginSuffixes []string

	// shadowStarts counts shadow samples and probes admitted to their queues; a phase whose start and
	// end readings differ overlapped another sample (phase CPU is then not attributed).
	shadowStarts atomic.Uint64
	// V1 serves the REST `/api/v1/images` shadow; nil = every such sample falls back.
	V1 *feed.V1Deps
	// Infinite serves the `image.getInfinite` shadow (and the public route, with ServeInfinite); nil =
	// every such sample or request falls back.
	Infinite *feed.InfiniteDeps
	// ServeInfinite is FEED_GO_SERVE_INFINITE (default off): compute `image.getInfinite` on the public
	// route. Off, every request there is the `infinite-off` fallback (proxied to the Node app) before
	// anything is computed or a serve slot taken.
	ServeInfinite bool
	// Models serves the `model.getAll` shadow (and the public route, with ServeModelGetAll); nil = every
	// such sample or request falls back.
	Models *modelfeed.Deps
	// ServeModelGetAll is FEED_GO_SERVE_MODEL_GETALL (default off): compute `model.getAll` on the public
	// route. Off, every request there is the `model-getall-off` fallback (proxied to the Node app)
	// before anything is computed or a serve slot taken.
	ServeModelGetAll bool
	// HomeBlock serves the public `homeBlock.getHomeBlock` route with ServeHomeBlock (homeblock.go); nil
	// = every request there is the `home-block-unconfigured` fallback.
	HomeBlock *homeblock.Deps
	// ServeHomeBlock is FEED_GO_SERVE_HOME_BLOCK (default off): compute `homeBlock.getHomeBlock` on the
	// public route. Off, every request there is the `home-block-off` fallback (proxied to the Node app)
	// before anything is computed or a serve slot taken.
	ServeHomeBlock bool
	// RemixGallery serves the public `placement.getRemixGalleryCardSummaries` route with ServeRemixCards
	// (remixgallery.go); nil = every request there is the `remix-gallery-unconfigured` fallback.
	RemixGallery *remixgallery.Deps
	// ServeRemixCards is FEED_GO_REMIX_GALLERY_SERVE_CARDS (default off): compute
	// `placement.getRemixGalleryCardSummaries` on the public route. Off, every request there is the
	// `remix-gallery-cards-off` fallback (proxied to the Node app) before anything is computed or a
	// serve slot taken.
	ServeRemixCards bool
	// ServeRemixVisibility is FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY (default off): compute
	// `placement.getRemixGalleryVisibility` on the public route (remixvisibility.go). Off, every request
	// there is the `remix-gallery-visibility-off` fallback (proxied to the Node app) before anything is
	// computed or a serve slot taken.
	ServeRemixVisibility bool
	// StorylinesReader and RemixGalleryReader read the `storylines` and `remix-gallery` Flipt flags
	// per viewer (remixStorylines); nil = every card-summaries request is the
	// `remix-gallery-flag-unknown` fallback. StorylinesReader is also storyline.getForPosts' flag
	// (storylinesOn); nil there = the `storyline-posts-flag-unknown` fallback.
	StorylinesReader   UserFlagReader
	RemixGalleryReader UserFlagReader
	// ResourceSelect serves the public `model.getResourceSelect` route with ServeResourceSelect
	// (resourceselect.go); nil = every request there is the `resource-select-unconfigured` fallback.
	ResourceSelect *resourceselect.Deps
	// ServeResourceSelect is FEED_GO_RESOURCE_SELECT_SERVE (default off): compute
	// `model.getResourceSelect` on the public route. Off, every request there is the
	// `resource-select-off` fallback (proxied to the Node app) before anything is computed or a serve
	// slot taken.
	ServeResourceSelect bool
	// UserCreator serves the public `user.getCreator` route with ServeUserCreator (usercreator.go); nil
	// (or no Cache) = every request there is the `user-creator-unconfigured` fallback.
	UserCreator *usercreator.Deps
	// ServeUserCreator is FEED_GO_SERVE_USER_CREATOR (default off): compute `user.getCreator` on the
	// public route. Off, every request there is the `user-creator-off` fallback (proxied to the Node app)
	// before anything is computed or a serve slot taken.
	ServeUserCreator bool
	// ActiveSales serves the public `model.getActiveSales` route with ServeActiveSales (activesales.go);
	// nil (or no Cache or Replica) = every request there is the `active-sales-unconfigured` fallback.
	ActiveSales *activesales.Deps
	// ServeActiveSales is FEED_GO_SERVE_ACTIVE_SALES (default off): compute `model.getActiveSales` on the
	// public route. Off, every request there is the `active-sales-off` fallback (proxied to the Node app)
	// before anything is computed or a serve slot taken.
	ServeActiveSales bool
	// StorylinePosts serves the public `storyline.getForPosts` route with ServeStorylinePosts
	// (storylineposts.go); nil (or no Replica, or no resolver) = every request there is the
	// `storyline-posts-unconfigured` fallback. It reads the `storylines` flag through StorylinesReader.
	StorylinePosts *storylineposts.Deps
	// ServeStorylinePosts is FEED_GO_SERVE_STORYLINE_POSTS (default off): compute `storyline.getForPosts`
	// on the public route. Off, every request there is the `storyline-posts-off` fallback (proxied to the
	// Node app) before anything is computed or a serve slot taken.
	ServeStorylinePosts bool
	// StickerPlacements serves the public `placement.getStickerPlacementsAndCounts` route with
	// ServeStickerPlacements (stickerplacements.go); nil (or no Cache or Replica) = every request there is
	// the `sticker-placements-unconfigured` fallback.
	StickerPlacements *stickerplacements.Deps
	// ServeStickerPlacements is FEED_GO_SERVE_STICKER_PLACEMENTS (default off): compute
	// `placement.getStickerPlacementsAndCounts` on the public route. Off, every request there is the
	// `sticker-placements-off` fallback (proxied to the Node app) before anything is computed or a serve
	// slot taken.
	ServeStickerPlacements bool
	// VotableTags serves the public `tag.getVotableTags` route with ServeVotableTags (votabletags.go);
	// nil (or no Cache, Replica or Prefs) = every request there is the `votable-tags-unconfigured`
	// fallback.
	VotableTags *votabletags.Deps
	// ServeVotableTags is FEED_GO_SERVE_VOTABLE_TAGS (default off): compute `tag.getVotableTags` on the
	// public route. Off, every request there is the `votable-tags-off` fallback (proxied to the Node app)
	// before anything is computed or a serve slot taken.
	ServeVotableTags bool
	// EngagedModels serves the public `user.getEngagedModelsByIds` route with ServeEngagedModels
	// (engagedmodels.go); nil (or no Replica) = every request there is the `engaged-models-unconfigured`
	// fallback.
	EngagedModels *engagedmodels.Deps
	// ServeEngagedModels is FEED_GO_SERVE_ENGAGED_MODELS (default off): compute
	// `user.getEngagedModelsByIds` on the public route. Off, every request there is the
	// `engaged-models-off` fallback (proxied to the Node app) before anything is computed or a serve slot
	// taken.
	ServeEngagedModels bool
	// DonationGoal serves the public `modelVersion.donationGoal` route with ServeDonationGoal
	// (donationgoal.go); nil (or no Cache or Replica) = every request there is the
	// `donation-goal-unconfigured` fallback.
	DonationGoal *donationgoal.Deps
	// ServeDonationGoal is FEED_GO_SERVE_DONATION_GOAL (default off): compute `modelVersion.donationGoal` on
	// the public route. Off, every request there is the `donation-goal-off` fallback (proxied to the Node
	// app) before anything is computed or a serve slot taken.
	ServeDonationGoal bool
	// PlacementSpace serves the public `placement.getSpace` route with ServePlacementSpace
	// (placementspace.go); nil (or no Primary or Replica) = every request there is the
	// `placement-space-unconfigured` fallback.
	PlacementSpace *placementspace.Deps
	// ServePlacementSpace is FEED_GO_SERVE_PLACEMENT_SPACE (default off): compute `placement.getSpace` on
	// the public route. Off, every request there is the `placement-space-off` fallback (proxied to the
	// Node app) before anything is computed or a serve slot taken.
	ServePlacementSpace bool
	// CheckNotifications serves the public `user.checkNotifications` route with ServeCheckNotifications
	// (checknotifications.go); nil (or no Notifications client or Replica) = every request there is the
	// `check-notifications-unconfigured` fallback.
	CheckNotifications *checknotifications.Deps
	// ServeCheckNotifications is FEED_GO_SERVE_CHECK_NOTIFICATIONS (default off): compute
	// `user.checkNotifications` on the public route. Off, every request there is the
	// `check-notifications-off` fallback (proxied to the Node app) before anything is computed or a serve
	// slot taken.
	ServeCheckNotifications bool
	// SiteChrome serves the public `system.getLiveNow` and `system.getSiteStatus` routes with ServeLiveNow
	// and ServeSiteStatus (sitechrome.go); nil (or no Redis) = every request there is the
	// `site-chrome-unconfigured` fallback.
	SiteChrome *sitechrome.Deps
	// ServeLiveNow is FEED_GO_SERVE_LIVE_NOW (default off): compute `system.getLiveNow` on the public
	// route. Off, every request there is the `live-now-off` fallback (proxied to the Node app) before
	// anything is read or a serve slot taken.
	ServeLiveNow bool
	// ServeSiteStatus is FEED_GO_SERVE_SITE_STATUS (default off): compute `system.getSiteStatus` on the
	// public route. Off, every request there is the `site-status-off` fallback, as ServeLiveNow's.
	ServeSiteStatus bool
	// BugLatest serves the public `bug.getLatest` route with ServeBugLatest (sitechrome.go); nil (or no
	// Replica) = every request there is the `site-chrome-unconfigured` fallback.
	BugLatest *sitechrome.BugDeps
	// ServeBugLatest is FEED_GO_SERVE_BUG_LATEST (default off): compute `bug.getLatest` on the public
	// route. Off, every request there is the `bug-latest-off` fallback.
	ServeBugLatest bool
	// ViewerChrome is the replica the signed-in chrome reads (`chat.getUnreadCount`,
	// `announcement.getDismissedAnnouncements`) send their statements to (sitechrome.go); nil =
	// every request on either route is the `viewer-chrome-unconfigured` fallback.
	ViewerChrome sitechrome.Querier
	// ServeChatUnreadCount is FEED_GO_SERVE_CHAT_UNREAD_COUNT (default off): compute
	// `chat.getUnreadCount` on the public route. Off, every request there is the `chat-unread-count-off`
	// fallback (proxied to the Node app) before anything is read or a serve slot taken.
	ServeChatUnreadCount bool
	// ServeDismissedAnnouncements is FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS (default off): compute
	// `announcement.getDismissedAnnouncements` on the public route. Off, every request there is the
	// `dismissed-announcements-off` fallback.
	ServeDismissedAnnouncements bool
	// StickerCosmetics serves the public `cosmetic.getSticker` route with ServeStickerCosmetics
	// (stickercosmetics.go); nil (or no Cache) = every request there is the
	// `sticker-cosmetics-unconfigured` fallback.
	StickerCosmetics *stickercosmetics.Deps
	// ServeStickerCosmetics is FEED_GO_SERVE_STICKER_COSMETICS (default off): compute
	// `cosmetic.getSticker` on the public route. Off, every request there is the `sticker-cosmetics-off`
	// fallback.
	ServeStickerCosmetics bool
	// FreeStanding is the replica `placement.getFreeStanding` sends its counts to (freestanding.go); nil
	// = every request there is the `free-standing-unconfigured` fallback.
	FreeStanding placement.Querier
	// ServeFreeStanding is FEED_GO_SERVE_FREE_STANDING (default off): compute
	// `placement.getFreeStanding` on the public route. Off, every request there is the
	// `free-standing-off` fallback (proxied to the Node app) before anything is read or a serve slot taken.
	ServeFreeStanding bool
	// SearchHydration reads the profile pictures `user.getSearchHydration` answers
	// (searchhydration.go; hydrate.Sources); nil = every request there is the
	// `search-hydration-unconfigured` fallback.
	SearchHydration searchhydration.Pictures
	// ServeSearchHydration is FEED_GO_SERVE_SEARCH_HYDRATION (default off): compute
	// `user.getSearchHydration` on the public route. Off, every request there is the
	// `search-hydration-off` fallback.
	ServeSearchHydration bool
	// EntityCollaborators is the replica `entityCollaborator.get` sends its statement to
	// (signedinreads.go); nil = every request there is the `entity-collaborators-unconfigured` fallback.
	EntityCollaborators entitycollaborators.Querier
	// ServeEntityCollaborators is FEED_GO_SERVE_ENTITY_COLLABORATORS (default off): compute
	// `entityCollaborator.get` on the public route. Off, every request there is the
	// `entity-collaborators-off` fallback (proxied to the Node app) before anything is read.
	ServeEntityCollaborators bool
	// Auctions reads the fetchThroughCache entry `auction.getAll` answers (signedinreads.go); nil = every
	// request there is the `auctions-unconfigured` fallback.
	Auctions *auctions.Deps
	// ServeAuctions is FEED_GO_SERVE_AUCTIONS (default off): compute `auction.getAll` on the public
	// route. Off, every request there is the `auctions-off` fallback.
	ServeAuctions bool
	// FollowedAnnouncements is the replica `announcement.getFollowedAnnouncements` sends its statement to
	// (emptyreads.go); nil = every request there is the `followed-announcements-unconfigured` fallback.
	FollowedAnnouncements followedannouncements.Querier
	// ServeFollowedAnnouncements is FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS (default off): compute
	// `announcement.getFollowedAnnouncements` on the public route. Off, every request there is the
	// `followed-announcements-off` fallback (proxied to the Node app) before anything is read.
	ServeFollowedAnnouncements bool
	// CreatorAnnouncementsReader reads the `creator-announcements` flag per viewer (the
	// procedure's isFlagProtected); nil = every request there is handed back.
	CreatorAnnouncementsReader UserFlagReader
	// ContestDetails is the replica `image.getContestCollectionDetails` sends its statement to
	// (emptyreads.go); nil = every request there is the `contest-details-unconfigured` fallback.
	ContestDetails contestdetails.Querier
	// ServeContestDetails is FEED_GO_SERVE_CONTEST_DETAILS (default off): compute
	// `image.getContestCollectionDetails` on the public route. Off, every request there is the
	// `contest-details-off` fallback.
	ServeContestDetails bool
	// MysteryBoxReader and UserMenuV2Reader read the `mystery-box` and `user-menu-v2` flags per viewer
	// (user.checkNotifications' box and prize counts); nil = every request there is handed back.
	MysteryBoxReader UserFlagReader
	UserMenuV2Reader UserFlagReader
	// GenerationDataRoute serves the public `image.getGenerationData` route with ServeGenerationData
	// (generationdata.go); nil (or no Cache, Replica or Prefs) = every request there is the
	// `generation-data-unconfigured` fallback. Not GenerationData: that is the login flag's gate
	// (gendata.go).
	GenerationDataRoute *generationdata.Deps
	// GenerationDataServeAPIKey is FEED_GO_GENERATION_DATA_SERVE_API_KEY (default off; inert without
	// ServeGenerationData): image.getGenerationData decides an API key as createContext and
	// enforceTokenScope decide it (generationDataViewer), on the compute and on the refused-Origin path
	// (bearerOrigin): a full-scope personal key is answered as the session it reads as, any other key
	// holding MediaRead as its user with neither the owner's nor the moderator's view
	// (generationdata.Request.KeyUser), a key without it gets the app's 403 FORBIDDEN
	// (nodeanswer.GenerationDataKeyScope). Off, a full-scope personal key is the
	// `generation-data-api-key` hand-back and any other the resolver's `bearer-scoped-key`.
	GenerationDataServeAPIKey bool
	// GenerationDataServeOAuthKey is FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY (default off; with
	// GenerationDataServeAPIKey and the key-miss fill): a key the app never caches (an OAuth client's
	// token, an `Access` token) is read from its primary row (auth.ResolveOptions.Uncacheable) and
	// decided by keyScopeViewer; an admitted OAuth client's token is answered only with OAuthAudit set
	// (its audit row written after the answer), else `generation-data-oauth-audit`. Off, the
	// `bearer-key-uncacheable` hand-back.
	GenerationDataServeOAuthKey bool
	// ServeGenerationData is FEED_GO_SERVE_GENERATION_DATA (default off): compute
	// `image.getGenerationData` on the public route. Off, every request there is the
	// `generation-data-off` fallback (proxied to the Node app) before anything is computed or a serve
	// slot taken.
	ServeGenerationData bool
	// GenerationDataServeSSR is FEED_GO_GENERATION_DATA_SERVE_SSR (default off): answer the SSR serve
	// endpoint `/internal/serve/image.getGenerationData` (generationdata.go) from GenerationDataRoute.
	// Off, every request there is the `generation-data-ssr-off` hand-back once the body is parsed, before
	// any store is read or a serve slot taken. ServeGenerationData does not open it, nor it the public route.
	GenerationDataServeSSR bool
	// HiddenPrefs answers `hiddenPreferences.getHidden` on the SSR serve endpoint with HiddenPrefsServeSSR
	// (hiddenprefs.go); nil (or no Cache) = every request there is `hidden-prefs-unconfigured`.
	HiddenPrefs *hiddenprefs.Deps
	// HiddenPrefsServeSSR is FEED_GO_HIDDEN_PREFS_SERVE_SSR (default off): answer the SSR serve endpoint
	// `/internal/serve/hiddenPreferences.getHidden`. Off, every request there is the
	// `hidden-prefs-ssr-off` hand-back once the body is parsed, before any store is read or a serve slot
	// taken.
	HiddenPrefsServeSSR bool
	// UserCreatorServeSSR is FEED_GO_USER_CREATOR_SERVE_SSR (default off): answer the SSR serve endpoint
	// `/internal/serve/user.getCreator` (ssr_serve.go). Off, every request there is the
	// `user-creator-ssr-off` hand-back once the body is parsed, before any store is read or a serve slot
	// taken.
	UserCreatorServeSSR bool
	// CommentSection serves the public `commentv3.getSection` route with ServeCommentSection
	// (commentv3.go); nil = every request there is the `comment-section-unconfigured` fallback.
	CommentSection *commentv3.Deps
	// ServeCommentSection is FEED_GO_SERVE_COMMENT_SECTION (default off): compute `commentv3.getSection`
	// on the public route. Off, every request there is the `comment-section-off` fallback (proxied to the
	// Node app) before anything is computed or a serve slot taken.
	ServeCommentSection bool
	// CommentProfanity is the masking filter of the comment section's `maskedContent`
	// (profanity.Checker.Masking): the lists maskProfanityInHtml reads. nil = every comment-section request is the
	// `comment-mask-unconfigured` fallback.
	CommentProfanity *profanity.Checker
	// PersonalHotLead reads the `personal-hot-lead` flag per viewer (personal_lead.go); nil = every
	// request that flag could lead is the model-getall-personal-hot-lead-unknown fallback.
	PersonalHotLead UserFlagReader
	// ServePersonalLeadCursor is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR (default off): serve a later
	// page (a cursor) of a flagged viewer's Hot feed with their cached lead excluded (personal_lead.go,
	// modelfeed.Request.PersonalLeadCursor). Off, every later page the flag leads falls back, as before;
	// page 1 is ServePersonalLeadPage1's.
	ServePersonalLeadCursor bool
	// ServePersonalLeadPage1 is FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 (default off): serve page 1 of a
	// flagged viewer's Hot feed led by their lead (personal_lead.go, modelfeed.Request.PersonalLeadFirstPage).
	// Off, page 1 falls back, as before.
	ServePersonalLeadPage1 bool
	// UserHubs reads the `user-hubs` flag per viewer (hubs.go) for an image.getInfinite `hubId`; nil =
	// every such request is the infinite-hub-flag-unknown fallback.
	UserHubs UserFlagReader
	// FliptDeploymentID is FLIPT_DEPLOYMENT_ID: the `deploymentId` targeting property Node's
	// buildFliptContext adds when it is set.
	FliptDeploymentID string
	// WriteDevalue is TRPC_WRITE_DEVALUE, the main app's own switch (default off: every answer is
	// superjson). On, an answer this service computes on a public route is written as devalue, byte for
	// byte as the app writes it, exactly when the app would: a web bundle that can read it
	// (trpc.CanDecodeDevalueResponse) and an answer that is not edge-cacheable (trpc.DevalueWrite).
	// Proxied answers are the app's own bytes, and the shadow comparison always computes superjson.
	WriteDevalue bool
	// V1Models serves the REST `/api/v1/models` and `/api/v1/models/[id]` shadows (v1models.go), and
	// their public routes with ServeV1Models; nil = every such sample or request falls back.
	V1Models *V1ModelsDeps
	// ServeV1Models is FEED_GO_SERVE_V1_MODELS (default off); off, every request is the v1-models-off fallback.
	ServeV1Models bool
	// ServeV1ModelVersions is FEED_GO_SERVE_V1_MODEL_VERSIONS (default off): `GET
	// /api/v1/model-versions/{id}` (v1modelversions.go, mounted with V1Fallback); off, every request is
	// the v1-model-versions-off fallback.
	ServeV1ModelVersions bool
	// V1ModelVersionsServeCredential is FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL (default off): the
	// public model-versions route decides its caller as MixedAuthEndpoint does (v1ModelVersionsCaller:
	// an API key or `?token=` through the list's key reading, a session cookie through Resolve) instead of
	// handing back `bearer-token` / `v1-model-versions-session-cookie`, and decides a `poi` or Private
	// version for that caller (the owner and a moderator see it, anyone else gets Node's 404) instead of
	// `v1-model-versions-restricted`; a moderator reads unpublished versions (DESIGN.md §37.5).
	V1ModelVersionsServeCredential bool
	// V1ModelVersionsAnswerMethod is FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD (default off): a public
	// model-versions request with a method other than GET is answered with MixedAuthEndpoint's preflight
	// 200 or 405 (v1Method) instead of the `method` hand-back.
	V1ModelVersionsAnswerMethod bool
	// V1ModelVersionsServeRegionEtag is FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG (default off): the
	// public model-versions route answers a restricted region (the SFW level, the .com face, the
	// region's `private, no-store`), an `etag` query (MixedAuthEndpoint's X-Expires, read on
	// V1ModelVersionsPrimary; a query read leniently, as URLSearchParams reads it) and every
	// conditional request (the headers as Node hands them to fresh) instead of handing them back
	// (`v1-model-versions-region`, `-etag`, `-conditional`; DESIGN.md §37.2).
	V1ModelVersionsServeRegionEtag bool
	// V1ModelVersionsPrimary is the primary (DATABASE_URL, Node's dbWrite) the `etag` check reads
	// (v1models.ReplicationStatus, shared through v1ModelVersionsReplicationStatus); nil with the switch
	// on hands an `etag` query back as before.
	V1ModelVersionsPrimary v1models.Querier
	// v1ModelVersionsReplication is the `etag` check's shared read (v1ModelVersionsReplicationStatus);
	// tests may set it before the first request.
	v1ModelVersionsReplication     *v1models.ReplicationStatus
	v1ModelVersionsReplicationOnce sync.Once
	// v1ModelVersionsEtagTimeout replaces V1ModelVersionsEtagTimeout (zero: that; tests only).
	v1ModelVersionsEtagTimeout time.Duration
	// v1ModelVersionsNow is the clock X-Expires is read from (nil: clock.Now; tests only).
	v1ModelVersionsNow func() time.Time
	// V1ModelsServeOrigin is FEED_GO_V1_MODELS_SERVE_ORIGIN (default off): a public `[id]` request with
	// an Origin is answered with withBlockScope's CORS decided by BlockOrigins (DESIGN.md §16.8) instead
	// of falling back (`v1-models-origin`). Off, it falls back as before the switch existed.
	V1ModelsServeOrigin bool
	// BlockOrigins is the block-app origin allow-list V1ModelsServeOrigin reads; nil with it on = every
	// such request is the `v1-models-origin-list` fallback.
	BlockOrigins *v1models.BlockOrigins
	// ServeV1Images is FEED_GO_SERVE_V1_IMAGES (default off); off, every request on the public
	// `/api/v1/images` route is the v1-images-off fallback (v1images_serve.go).
	ServeV1Images bool
	// V1BearerAuth is FEED_GO_V1_BEARER_AUTH (default off; needs FEED_GO_BEARER_AUTH, so Resolver.APIKeys
	// is set): `[id]`, shadow and public alike, decides an API credential as the Node route does
	// (v1DetailCredential, auth.Resolver.DetailCredential; DESIGN.md §16.10) instead of falling back on
	// every one (`bearer-token`). The list is unaffected either way. Off, both routes behave exactly as
	// before it existed.
	V1BearerAuth bool
	// V1ModelsServeCredential is FEED_GO_V1_MODELS_SERVE_CREDENTIAL (default off; needs
	// FEED_GO_BEARER_AUTH and FEED_GO_SERVE_V1_MODELS): the PUBLIC `GET /api/v1/models` route decides an
	// API credential (an Authorization header or a `?token=`) as MixedAuthEndpoint does
	// (auth.Resolver.ListCredential; DESIGN.md §16.12) and answers the keys Node searches for signed
	// out, instead of handing every one back `bearer-token`. The shadow is unaffected. Off, the route
	// behaves exactly as before it existed.
	V1ModelsServeCredential bool
	// V1ListAnonSessions is FEED_GO_V1_MODELS_SERVE_SESSION_ANON (default off; needs
	// FEED_GO_SERVE_V1_MODELS): the PUBLIC `GET /api/v1/models` route reads a session cookie on a request
	// carrying no API credential as MixedAuthEndpoint does (Resolver.Resolve; v1ListSession; DESIGN.md
	// §16.13) and answers one that resolves to nobody with the signed-out body and the credentialed
	// headers, instead of handing every one back (`v1-models-session-cookie`). A resolved user is still
	// handed back. The shadow is unaffected. Off, the route behaves exactly as before it existed.
	V1ListAnonSessions bool
	// V1ListSignedIn is FEED_GO_V1_MODELS_SERVE_SIGNED_IN (default off; needs FEED_GO_SERVE_V1_MODELS
	// and FEED_GO_V1_MODELS_SERVE_SESSION_ANON or FEED_GO_V1_MODELS_SERVE_CREDENTIAL): on the PUBLIC
	// `GET /api/v1/models` route, a session cookie V1ListAnonSessions resolves to a non-banned user, and
	// a full-scope personal key V1ModelsServeCredential reads, are answered for that user as the viewer
	// (v1models.ListViewer; DESIGN.md §16.14) instead of handed back (`v1-models-session`,
	// `v1-models-key-full`). A moderator, a query naming an own list and file preferences not read here
	// are still handed back, each under its own `v1-models-signed-in-*` reason. The shadow is
	// unaffected. Off, the route behaves exactly as before it existed.
	V1ListSignedIn bool
	// V1ModelsServeOAuthKey is FEED_GO_V1_MODELS_SERVE_OAUTH_KEY (default off; needs
	// FEED_GO_V1_MODELS_SERVE_CREDENTIAL and FEED_GO_BEARER_KEY_MISS_FILL): on the PUBLIC
	// `GET /api/v1/models` route, an API key whose ApiKey row exists but which the app never caches (an
	// OAuth client's key, an `Access` token) is read from the primary as getSessionFromBearerToken reads
	// it and answered with the signed-out body (auth.ListOptions.Uncacheable; DESIGN.md §16.12),
	// instead of handed back `bearer-key-uncacheable`. An own list, a due lastUsedAt write without
	// FEED_GO_BEARER_LAST_USED_WRITE and an expiring key are still handed back. Off, the route behaves
	// exactly as before it existed.
	V1ModelsServeOAuthKey bool
	// V1ModelsServeKeyProvider is FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER (default off; needs
	// FEED_GO_V1_MODELS_SERVE_CREDENTIAL): on the PUBLIC `GET /api/v1/models` route, a bearer
	// getSessionFromBearerToken answers with no session without a lookup (a token holding `:`, the
	// orchestrator service token) is answered with the signed-out body (auth.ListOptions.NoSessionToken)
	// instead of handed back (`v1-models-key-provider`, `v1-models-key-service`). An own list is still
	// handed back (`v1-models-key-own-list`).
	V1ModelsServeKeyProvider bool
	// V1ModelsServeKeyNone is FEED_GO_V1_MODELS_SERVE_KEY_NONE (default off): on the PUBLIC
	// `GET /api/v1/models` route, a credential readRequestBearerToken reads no token from (auth.ListKeyNone:
	// an Authorization header with no token part, or an empty first `?token=` with no header) is decided
	// as resolveSession decides it, by the cookies: none is the signed-out body; a session cookie goes the session
	// cookie's way (FEED_GO_V1_MODELS_SERVE_SESSION_ANON, read without the Authorization header), and is
	// handed back `v1-models-key-none` without that switch. The headers stay the credentialed arm.
	V1ModelsServeKeyNone bool
	// V1ModelsServeBearerWithCookie is FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE (default off; needs
	// FEED_GO_V1_MODELS_SERVE_CREDENTIAL): on the PUBLIC `GET /api/v1/models` route, a request whose
	// Authorization header carries a token (auth.ListHeaderBearer) beside a session cookie is decided as
	// the token alone (v1ListCredential) instead of handed back `v1-models-session-cookie`:
	// resolveSession reads no cookie once readRequestBearerToken gave a token. The headers are the
	// credentialed arm, as for the token alone. A `?token=`, an empty header, a header with no token
	// part and several header lines beside a session cookie are handed back as before.
	V1ModelsServeBearerWithCookie bool
	// V1ModelsServeOwnList is FEED_GO_V1_MODELS_SERVE_OWN_LIST (default off; needs
	// FEED_GO_V1_MODELS_SERVE_SIGNED_IN and REST_SCOPE_ENFORCE set): on the PUBLIC `GET /api/v1/models`
	// route, a query naming the caller's own `hidden`, `followed` or `favorites` list is answered for
	// that caller (signedInViewer, scopedOwnList; DESIGN.md §16.16) instead of handed back
	// (`v1-models-signed-in-own-list`, `v1-models-key-own-list`): a session's or a full-scope key's
	// user, and a scoped key's user, whose 401 follows RestScopeEnforce. Off, the route behaves exactly
	// as before it existed.
	V1ModelsServeOwnList bool
	// V1ModelsAnswerKeyOwnListNoSession is FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION (default
	// off): on the PUBLIC `GET /api/v1/models` route, a query naming an own list from an API credential
	// that stands for no session (a key with no ApiKey row decided as signed out, a banned user's full
	// key, a token getSessionFromBearerToken answers with no session) is decided as the handler decides
	// it with no user (noSessionOwnList): `favorites` or `hidden` named is its 401, `followed` alone the
	// signed-out search; instead of handed back (`v1-models-key-own-list`). A credential that stands
	// for a user (a scoped key, an OAuth client's key) is still handed back. Off, the route behaves
	// exactly as before it existed.
	V1ModelsAnswerKeyOwnListNoSession bool
	// V1ModelsAnswerMalformedKey is FEED_GO_V1_MODELS_ANSWER_MALFORMED_KEY (default off): on the PUBLIC
	// `GET /api/v1/models` route, an Authorization bearer still holding a tab or a non-ASCII byte once JS-trimmed (the app hashes
	// `key.trim()`) is decided as
	// a key with no ApiKey row (auth.ListOptions.MalformedKey) instead of `bearer-malformed`. Off, the
	// route behaves exactly as before it existed.
	V1ModelsAnswerMalformedKey bool
	// RestScopeEnforce is the app's REST_SCOPE_ENFORCE (`off`, `report` or `enforce`), read only by
	// V1ModelsServeOwnList's scoped-key decision and ServeV1ImagesKeyScope's.
	RestScopeEnforce string
	// V1ImagesBearerAuth is FEED_GO_V1_IMAGES_BEARER_AUTH (default off; needs FEED_GO_BEARER_AUTH): a
	// `/api/v1/images` SHADOW sample carrying an API credential (its description, never the key) is
	// computed for the viewer the key stands for (auth.Resolver.ImagesCredential; DESIGN.md §13.8.1)
	// instead of falling back `bearer-token`. Off, the shadow behaves as before it existed.
	V1ImagesBearerAuth bool
	// ServeV1ImagesBearer is FEED_GO_V1_IMAGES_SERVE_BEARER (default off; needs FEED_GO_BEARER_AUTH
	// and FEED_GO_SERVE_V1_IMAGES): the PUBLIC `/api/v1/images` route answers a request carrying an API
	// credential the same way, instead of handing it back `bearer-token`. Off, the public route behaves
	// as before it existed. Independent of V1ImagesBearerAuth, so the shadow can read the share before
	// anything is served.
	ServeV1ImagesBearer bool
	// ServeV1ImagesSession is FEED_GO_V1_IMAGES_SERVE_SESSION (default off; needs
	// FEED_GO_SERVE_V1_IMAGES): the PUBLIC `/api/v1/images` route answers a request carrying a session
	// cookie for the session the resolver reads from it (signed out for one that does not resolve, the
	// anonymous body for a banned user, as getApiAuthSession's `whenBanned: 'anonymous'`), instead of
	// handing it back (`v1-images-session-cookie`, `v1-images-session`). A moderator's session is still
	// handed back (`v1-images-session-moderator`). Off, the public route behaves as before it existed;
	// the shadow, which computes every cookie sample, is the same either way.
	ServeV1ImagesSession bool
	// ServeV1ImagesQueryToken is FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN (default off; needs
	// FEED_GO_V1_IMAGES_SERVE_BEARER): on the PUBLIC `/api/v1/images` route, a `?token=` with no
	// Authorization header is read (auth.ImagesOptions.QueryToken): a principal-cache hit is decided as
	// the same key in the header (a miss filled from the primary first, as the header key's miss is), a
	// token that stands for no session is answered signed out, and everything else (a value with no
	// ApiKey row, which may be the webhook token, included) is handed back under a
	// `v1-images-query-token-*` reason, counted by class
	// (feed_go_v1_images_query_token_total). Off, such a request is `bearer-query-token`, as before it
	// existed. The shadow never sees one (the Node sampler does not sample a `?token=` request).
	ServeV1ImagesQueryToken bool
	// ServeV1ImagesKeyNone is FEED_GO_V1_IMAGES_SERVE_KEY_NONE (default off; needs
	// FEED_GO_V1_IMAGES_SERVE_BEARER): on the PUBLIC `/api/v1/images` route, an Authorization header
	// with no token part (auth.HeaderKeyNone: `Bearer`, `Bearer `) is read as resolveSession reads it,
	// as no API credential: the cookies decide the session (signed out with none; a session cookie
	// needs ServeV1ImagesSession, as without the header), instead of `v1-images-key-none`. The answer
	// keeps the credentialed headers (the header is there). Off, the route behaves as before.
	ServeV1ImagesKeyNone bool
	// ServeV1ImagesKeyScope is FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE (default off; needs
	// FEED_GO_V1_IMAGES_SERVE_BEARER and REST_SCOPE_ENFORCE set): on the PUBLIC `/api/v1/images`
	// route, an API key holding neither MediaRead nor AIServicesRead is decided as applySessionScope
	// decides it under RestScopeEnforce (auth.ImagesOptions.KeyScope): signed out under `enforce`, the
	// key's user with neither view under `off` and `report` (a moderator's flag withheld, as
	// applySessionScope withholds it), instead of `v1-images-key-scope`. Off, as before.
	ServeV1ImagesKeyScope bool
	// ServeV1ImagesOAuthKey is FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY (default off; needs
	// FEED_GO_V1_IMAGES_SERVE_BEARER and FEED_GO_BEARER_KEY_MISS_FILL): on the PUBLIC `/api/v1/images`
	// route, an API key whose ApiKey row the app never caches (an OAuth client's key, an `Access`
	// token) is read from the primary as getSessionFromBearerToken reads it on every request and
	// decided as any key that is not a full-scope personal key (auth.ImagesOptions.Uncacheable): its
	// user with neither view, held to the route's scope, instead of `bearer-key-uncacheable`. Off, as
	// before.
	ServeV1ImagesOAuthKey bool
	// V1AnswerUnknownKey is FEED_GO_V1_ANSWER_UNKNOWN_KEY (default off; needs FEED_GO_BEARER_AUTH, and
	// does anything only with FEED_GO_BEARER_KEY_MISS_FILL, the only read that finds a key has no row):
	// on the PUBLIC `/api/v1/images`, `/api/v1/models` and `/api/v1/models/[id]` routes, an API key the
	// primary has no ApiKey row for (auth.UnknownKey) is answered signed out with the credentialed
	// headers, as Node answers it, instead of handed back `bearer-key-unknown` (answerUnknownKey;
	// DESIGN.md §16.15). Each route still needs its own key switch (ServeV1ImagesBearer and, for a
	// `?token=`, ServeV1ImagesQueryToken; V1ModelsServeCredential; V1BearerAuth). A `?token=` sent with a
	// session cookie is handed back (`v1-unknown-key-cookie`): it may be the webhook token. Counted
	// (feed_go_v1_unknown_key_total) on or off. Off, every route behaves exactly as before it existed.
	V1AnswerUnknownKey bool
	// V1Fallback serves what the public `/api/v1/models` routes do not (a reverse proxy to the Node app
	// that answers `/api/v1`, FEED_GO_V1_FALLBACK_URL: a different upstream from Fallback). The routes
	// are mounted only when it is set.
	V1Fallback http.Handler
	// V1ImagesFallback serves what the public `/api/v1/images` route does not
	// (FEED_GO_V1_IMAGES_FALLBACK_URL: the Node pool that answers that route). The route is mounted
	// only when it is set; V1Fallback is never used for it.
	V1ImagesFallback http.Handler
	// Associated serves the `model.getAssociatedResourcesCardData` shadow and, with ServeAssociated, its
	// public route (associated.go); nil = every such sample or request falls back
	// (`model-assoc-unconfigured`).
	Associated *modelfeed.AssocDeps
	// ServeAssociated is FEED_GO_SERVE_ASSOCIATED (default off): compute
	// `model.getAssociatedResourcesCardData` on the public route. Off, every request there is the
	// `model-associated-off` fallback (proxied to the Node app) before anything is computed or a serve
	// slot taken. The shadow runs either way.
	ServeAssociated bool
	// ServeAssociatedSignedIn is FEED_GO_SERVE_ASSOCIATED_SIGNED_IN (default off): with ServeAssociated,
	// compute a public-route request that carries a session too. Off, such a request is the
	// `model-associated-signed-in` hand-back and only signed-out requests are computed.
	ServeAssociatedSignedIn bool
	// WildcardsReader reads the `wildcards` Flipt flag per viewer (WildcardsFlag) for a Wildcards card's
	// canGenerate on model.getAssociatedResourcesCardData; nil = such a card falls back
	// (`model-assoc-wildcards`).
	WildcardsReader UserFlagReader
	// Search serves the public `POST /api/search/*` route (sitesearch.go): the search backend and the
	// rate-limit store. The shadow needs neither (it reshapes the backend response Node recorded).
	Search *SearchDeps
	// SearchProfanity is civitai.com's site-search profanity check (internal/profanity), run on the
	// public route and on shadow samples alike; nil hands back every query with text on the SFW site.
	SearchProfanity *profanity.Checker
	// ServeSearch is FEED_GO_SERVE_SEARCH (default off); off, every request on the public
	// `/api/search/*` route is the search-off fallback.
	ServeSearch bool
	// SearchServeProfanity is FEED_GO_SEARCH_SERVE_PROFANITY (default off): on the SFW site a search the
	// profanity check refuses is answered here with Node's 422 refusal (nodeanswer.SearchProfanity),
	// once the rate limit counted it; off, it is the `search-profanity` hand-back.
	SearchServeProfanity bool
	// SearchAnswerMethod is FEED_GO_SEARCH_ANSWER_METHOD (default off): a public `/api/search/*`
	// request whose method is not POST gets MixedAuthEndpoint's answer here (nodeanswer.SearchMethod:
	// the preflight's 200, the 405) when the request is one Next answers it to; off, it is the `method`
	// hand-back.
	SearchAnswerMethod bool
	// SearchAnswerRegionBlocked is FEED_GO_SEARCH_ANSWER_REGION_BLOCKED (default off): a public
	// `/api/search/*` request from a blocked region gets the handler's 451 here, with
	// MixedAuthEndpoint's headers, when the wrapper passes it to the handler unchanged
	// (searchRegionDecided); off, and for any other, it is the `region-blocked` hand-back.
	SearchAnswerRegionBlocked bool
	// SearchAnswerMethodEscapedPath is FEED_GO_SEARCH_ANSWER_METHOD_ESCAPED_PATH (default off): with
	// SearchAnswerMethod, a non-POST request to an escaped path Next still routes to the handler
	// (searchRoutedEscaped: `GET /api/search/My%20Video%20(1).mp4`) gets the wrapper's answer too,
	// instead of the `search-method-path` hand-back.
	SearchAnswerMethodEscapedPath bool
	// InfiniteAnswerFeedRefused is FEED_GO_INFINITE_ANSWER_FEED_REFUSED (default off): image.getInfinite's
	// BAD_REQUEST to a feed query the mapper rejects (nodeanswer.InfiniteFeedRefused), written here; off,
	// the `feed-<reason>` hand-back.
	InfiniteAnswerFeedRefused bool
	// InfiniteServeUsernameMiss is FEED_GO_INFINITE_SERVE_USERNAME_MISS (default off): with the primary
	// read wired (feed.InfiniteDeps.Primary), image.getInfinite's 404 to a username neither database has
	// (nodeanswer.InfiniteUserNotFound), written here; off, the `username-miss` hand-back.
	InfiniteServeUsernameMiss bool
	// InfiniteAnswerInputSort is FEED_GO_INFINITE_ANSWER_INPUT_SORT (default off): image.getInfinite's
	// schema 400 to a sort outside ImageSort (inputSortAfterViewer); off, the `input-sort` hand-back.
	InfiniteAnswerInputSort bool
	// InfiniteNullParity is FEED_GO_INFINITE_NULL_PARITY (default off): image.getInfinite's input read
	// for JSON nulls as its schema reads them (feed.InfiniteNullRefused) before it is parsed: a null the
	// schema refuses is its 400 (inputNullAfterViewer; a batch handed back), a level null decided by
	// the domain cap (levelNullAnswer). Off, a null reads as an absent key, as before.
	InfiniteNullParity bool
	// InfiniteServeCredential is FEED_GO_INFINITE_SERVE_CREDENTIAL (default off): on image.getInfinite
	// only, an API key that is not a full-scope personal key (the `bearer-scoped-key` hand-back) is
	// decided as createContext and enforceTokenScope decide it (infiniteViewer): a key holding
	// MediaRead is answered as its user with neither the owner's nor the moderator's view
	// (feed.InfiniteRequest.KeyUser), a key without it gets the app's 403 FORBIDDEN
	// (nodeanswer.InfiniteKeyScope); a moderator's key reads as its user without moderator rights.
	InfiniteServeCredential bool
	// InfiniteServeCredentialPaths is FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS (default off; inert without
	// InfiniteServeCredential): image.getInfinite's paths that read the key outside infiniteViewer decide
	// it with infiniteViewer too (infiniteCredentialPaths): the refused-Origin path (bearerOrigin) and the
	// no-input and sort answers (viewerAheadOfInput); a malformed envelope on the refused-Origin path whose
	// status the app decides otherwise is handed back (originKeyEnvelope). Off, a scoped key on the refused-Origin path is the
	// `bearer-scoped-key` hand-back with the safe detail `origin`.
	InfiniteServeCredentialPaths bool
	// InfiniteAnswerUnknownKey is FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY (default off): on
	// image.getInfinite, an API key the primary has no ApiKey row for (auth.UnknownKey) is no session, as
	// createContext reads it (signedOutUnknownKey): the signed-out answer, and on a foreign Origin the
	// app's origin refusal (bearerOrigin). Off, the `bearer-key-unknown` hand-back.
	InfiniteAnswerUnknownKey bool
	// InfiniteServeOAuthKey is FEED_GO_INFINITE_SERVE_OAUTH_KEY (default off; with
	// InfiniteServeCredential): on image.getInfinite, a key the app never caches (an OAuth client's key,
	// an `Access` token) is read from its primary row (auth.ResolveOptions.Uncacheable) and decided by
	// keyScopeViewer (infinite_credential.go). Off, the `bearer-key-uncacheable` hand-back.
	InfiniteServeOAuthKey bool
	// OAuthAudit is FEED_GO_INFINITE_OAUTH_AUDIT_WRITE (nil: off): the pool the external-OAuth
	// scope-usage audit row is inserted through (oauth_audit.go). With it, an OAuth client's key that
	// enforceTokenScope admits on image.getInfinite is answered here, and its row written, instead of
	// handed back (`infinite-oauth-audit`).
	OAuthAudit auth.Execer
	// oauthAuditInFlight counts the audit inserts running (MaxOAuthAuditInFlight); oauthAuditWrites
	// waits for them.
	oauthAuditInFlight atomic.Int32
	oauthAuditWrites   sync.WaitGroup
	// GetAllServeCredential is FEED_GO_GETALL_SERVE_CREDENTIAL (default off): on model.getAll only, an
	// API key that is not a full-scope personal key (the `bearer-scoped-key` hand-back) is decided as
	// createContext and enforceTokenScope decide it (getAllViewer), on every path that reads the key: the
	// compute, the refused-Origin path (bearerOrigin), and the no-input, `page` and null answers. A key
	// holding ModelsRead is answered as its user without the owner's or the moderator's view
	// (modelfeed.Viewer.KeyUser), a key without it gets the app's 403 FORBIDDEN
	// (nodeanswer.GetAllKeyScope); a moderator's key reads as its user without moderator rights.
	GetAllServeCredential bool
	// GetAllServeUsernameMiss is FEED_GO_GETALL_SERVE_USERNAME_MISS (default off): with the primary read
	// wired (modelfeed.Deps.Primary), model.getAll's 404 `User not found` to a creator name neither
	// database has (nodeanswer.GetAllUserNotFound), written here; off, the `model-username-miss`
	// hand-back.
	GetAllServeUsernameMiss bool
	// GetAllAnswerUnknownKey is FEED_GO_GETALL_ANSWER_UNKNOWN_KEY (default off): on model.getAll, an API
	// key the primary has no ApiKey row for (auth.UnknownKey) is no session, as createContext reads it
	// (signedOutUnknownKey): the signed-out answer, and on a foreign Origin the app's origin refusal
	// (bearerOrigin). Off, the `bearer-key-unknown` hand-back.
	GetAllAnswerUnknownKey bool
	// SearchServeCredential is FEED_GO_SEARCH_SERVE_CREDENTIAL (default off): a public `/api/search/*`
	// request carrying an API key in its Authorization header is decided as MixedAuthEndpoint decides
	// it (searchCredential: the key's session, through Resolver) instead of the `bearer-token`
	// hand-back; with SearchAnswerRegionBlocked a blocked region's request with such a key gets the
	// handler's 451 (searchRegionCredential). A `?token=` with no Authorization line is still handed back.
	SearchServeCredential bool
	// SearchServeOAuthKey is FEED_GO_SEARCH_SERVE_OAUTH_KEY (default off; needs
	// FEED_GO_BEARER_KEY_MISS_FILL and REST_SCOPE_ENFORCE set, inert without SearchServeCredential): on the
	// public `/api/search/*` route only, an API key the app never caches (an OAuth client's key, an
	// `Access` token) is read from the primary as the app reads it and decided as MixedAuthEndpoint and
	// the handler decide it under RestScopeEnforce (searchResolve), instead of the
	// `bearer-key-uncacheable` hand-back; with SearchAnswerRegionBlocked a blocked region's request with
	// such a key gets the handler's 451.
	SearchServeOAuthKey bool
	// SearchServeScopedKey is FEED_GO_SEARCH_SERVE_SCOPED_KEY (default off; needs REST_SCOPE_ENFORCE set,
	// inert without SearchServeCredential): on the public `/api/search/*` route only, an API key the
	// principal cache holds that is not a full-scope personal key (`bearer-scoped-key`: a scoped key, a
	// `System` key, a `User` key holding Full plus another bit) is decided as MixedAuthEndpoint and the
	// handler decide it under RestScopeEnforce (searchResolve), instead of handed back.
	SearchServeScopedKey bool
	// SearchAnswerInvalid is FEED_GO_SEARCH_ANSWER_INVALID (default off): the route's 400 to a body its
	// schema certainly refuses, its 404 to a path its catch-all does not answer and its 403 to an index
	// it does not search, written here (nodeanswer.SearchInvalid) after the rate limit and the
	// profanity refusal; off, the `search-input-invalid`, `search-path` and `search-index` hand-backs.
	SearchAnswerInvalid bool
	// SearchAnswerUpstreamRejection is FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION (default off): the
	// backend's 4xx (but 401 and 403) passed through as Node passes it (nodeanswer.SearchUpstreamRejection);
	// off, the `search-upstream-status` hand-back.
	SearchAnswerUpstreamRejection bool
	// SearchAnswerRateLimited is FEED_GO_SEARCH_ANSWER_RATE_LIMITED (default off): the route's 429 past
	// its rate limit, with Retry-After, written here (nodeanswer.SearchRateLimited); off, the
	// `search-rate-limited` hand-back.
	SearchAnswerRateLimited bool
	// SearchAnswerBodyParser is FEED_GO_SEARCH_ANSWER_BODY_PARSER (default off): Next's body-parser
	// refusals (413 past the limit, 400 `Invalid JSON`) written here (nodeanswer.SearchBodyParser) for a
	// request Next routes to the handler; off, the `search-body-size` and `search-input` hand-backs.
	SearchAnswerBodyParser bool
	// SearchStripUnknownKeys is FEED_GO_SEARCH_STRIP_UNKNOWN_KEYS (default off): a body key outside the
	// schema is dropped as zod strips it (sitesearch.ParseBodyWith); off, `input-unknown-key`.
	SearchStripUnknownKeys bool
	// SearchAnswerBanned is FEED_GO_SEARCH_ANSWER_BANNED (default off): a banned session's request gets
	// MixedAuthEndpoint's 403 here (nodeanswer.SearchBanned); off, the `search-banned` hand-back.
	SearchAnswerBanned bool
	// SearchAnswerUnknownKey is FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY (default off; needs FEED_GO_BEARER_AUTH
	// and SearchServeCredential, and does anything only with FEED_GO_BEARER_KEY_MISS_FILL): on the
	// PUBLIC `/api/search/*` route, an API key the primary has no ApiKey row for (auth.UnknownKey) is
	// searched signed out with the credentialed headers, as Node answers it, instead of handed back
	// `bearer-key-unknown`; with SearchAnswerRegionBlocked a blocked region's such request gets the 451
	// (searchUnknownKey; DESIGN.md §16.15). Counted (feed_go_v1_unknown_key_total, feed_endpoint
	// site-search) on or off. Off, the route behaves exactly as before it existed.
	SearchAnswerUnknownKey bool
	// SearchFallback serves what the public `/api/search/*` route does not (FEED_GO_SEARCH_FALLBACK_URL:
	// the Node app answering it). The route is mounted only when it is set.
	SearchFallback http.Handler
	// EvalMode is FEED_GO_EVAL_MODE (default off; config.LoadEval, DESIGN.md §19.7): every request a
	// public route hands back is answered with the hand-back stub (handBack: HandbackStatus and
	// HandbackReasonHeader) instead of being proxied, so no fallback upstream is ever dialled; and the
	// internal shadow and probe routes are not mounted (InternalMux).
	EvalMode bool
	// RequestBudget bounds one computation (0 = DefaultRequestBudget).
	RequestBudget time.Duration
	// MaxInFlight caps the public requests this pod computes at once (ResolveMaxInFlight; 0 =
	// dbpool.DefaultMaxConns, never unlimited), across EVERY public route: the gallery procedure,
	// model.getAll and image.getInfinite share one pool of slots, so one route can hold slots another
	// then sheds for. For the gallery and image.getInfinite it stands in for the Node app's
	// `heavy-image` bulkhead; Node has no bulkhead on model.getAll. A request past it is not computed:
	// it is the `bulkhead` fallback, proxied to the Node app (feed_go_fallback_total and
	// feed_go_serve_in_flight are per endpoint). Shadow samples and probes are bounded by their own
	// queues and never take a serve slot.
	MaxInFlight int

	// Tracer starts the request spans (DESIGN.md §10.3); nil = tracing off: no span, no header read or
	// written, no exemplar.
	Tracer trace.Tracer
	// Propagator extracts an inbound traceparent (public and internal routes); used only with Tracer.
	Propagator propagation.TextMapPropagator
	// Events writes the fallback and error lines (events.go); nil = an EventLog over Log with fallback
	// lines off and errors at the default rate.
	Events     *EventLog
	eventsOnce sync.Once
	ev         *EventLog

	// inFlight counts the public requests holding a serve slot (feed_go_serve_in_flight).
	inFlight atomic.Int64
	// parityLongInFlight counts the NodeParityBudget computations past the request budget now
	// (parityLongSlot).
	parityLongInFlight atomic.Int64

	// The shadow goroutines' lifetime: bg is cancelled by Close, which then waits on shadows.
	bgOnce   sync.Once
	bg       context.Context
	stopBG   context.CancelFunc
	shadowMu sync.Mutex
	closing  bool
	shadows  sync.WaitGroup

	// computeFn and computeV1Fn replace compute / computeV1 in the shadow path (tests only; nil in
	// production).
	computeFn         func(context.Context, *http.Request) (*computed, error)
	computeV1Fn       func(context.Context, *http.Request) (*computed, error)
	computeInfiniteFn func(context.Context, *http.Request) (*computed, error)
	computeModelsFn   func(context.Context, *http.Request) (*computed, error)
	// computeV1ModelsFn replaces both REST model computes (tests only).
	computeV1ModelsFn func(context.Context, *http.Request) (*computed, error)
	// computeV1ModelVersionsFn replaces the `GET /api/v1/model-versions/{id}` compute (tests only).
	computeV1ModelVersionsFn func(context.Context, *http.Request) (*computed, error)
	// serveModelVersionFn replaces the model-versions port (v1models.ServeModelVersion) behind the real
	// request checks and caller decision (tests only).
	serveModelVersionFn func(context.Context, *v1models.Deps, v1models.VersionRequest) (*v1models.VersionAnswer, error)
	// computeAssociatedFn replaces computeAssociated (tests only).
	computeAssociatedFn func(context.Context, *http.Request) (*computed, error)
	// computeHomeBlockFn replaces computeHomeBlock (tests only).
	computeHomeBlockFn func(context.Context, *http.Request) (*computed, error)
	// computeRemixCardsFn replaces computeRemixCards (tests only).
	computeRemixCardsFn func(context.Context, *http.Request) (*computed, error)
	// computeCommentSectionFn replaces computeCommentSection (tests only).
	computeCommentSectionFn func(context.Context, *http.Request) (*computed, error)
	// computeUserCreatorFn replaces computeUserCreator (tests only).
	computeUserCreatorFn func(context.Context, *http.Request) (*computed, error)
	// computeActiveSalesFn replaces computeActiveSales (tests only).
	computeActiveSalesFn func(context.Context, *http.Request) (*computed, error)
	// computeStorylinePostsFn replaces computeStorylinePosts (tests only).
	computeStorylinePostsFn func(context.Context, *http.Request) (*computed, error)
	// computeStickerPlacementsFn replaces computeStickerPlacements (tests only).
	computeStickerPlacementsFn func(context.Context, *http.Request) (*computed, error)
	// computeVotableTagsFn replaces computeVotableTags (tests only).
	computeVotableTagsFn func(context.Context, *http.Request) (*computed, error)
	// computeEngagedModelsFn replaces computeEngagedModels (tests only).
	computeEngagedModelsFn func(context.Context, *http.Request) (*computed, error)
	// computeDonationGoalFn replaces computeDonationGoal (tests only).
	computeDonationGoalFn func(context.Context, *http.Request) (*computed, error)
	// computePlacementSpaceFn replaces computePlacementSpace (tests only).
	computePlacementSpaceFn func(context.Context, *http.Request) (*computed, error)
	// computeCheckNotificationsFn replaces computeCheckNotifications (tests only).
	computeCheckNotificationsFn func(context.Context, *http.Request) (*computed, error)
	// computeLiveNowFn and computeSiteStatusFn replace computeLiveNow and computeSiteStatus (tests only).
	computeLiveNowFn    func(context.Context, *http.Request) (*computed, error)
	computeSiteStatusFn func(context.Context, *http.Request) (*computed, error)
	// computeBugLatestFn replaces computeBugLatest (tests only).
	computeBugLatestFn func(context.Context, *http.Request) (*computed, error)
	// computeChatUnreadCountFn and computeDismissedAnnouncementsFn replace computeChatUnreadCount and
	// computeDismissedAnnouncements (tests only).
	computeChatUnreadCountFn        func(context.Context, *http.Request) (*computed, error)
	computeDismissedAnnouncementsFn func(context.Context, *http.Request) (*computed, error)
	// computeStickerCosmeticsFn replaces computeStickerCosmetics (tests only).
	computeStickerCosmeticsFn func(context.Context, *http.Request) (*computed, error)
	// computeFreeStandingFn and computeSearchHydrationFn replace computeFreeStanding and
	// computeSearchHydration (tests only).
	computeFreeStandingFn    func(context.Context, *http.Request) (*computed, error)
	computeSearchHydrationFn func(context.Context, *http.Request) (*computed, error)
	// computeEntityCollaboratorsFn and computeAuctionsFn replace computeEntityCollaborators and
	// computeAuctions (tests only).
	computeEntityCollaboratorsFn func(context.Context, *http.Request) (*computed, error)
	computeAuctionsFn            func(context.Context, *http.Request) (*computed, error)
	// computeFollowedAnnouncementsFn and computeContestDetailsFn replace computeFollowedAnnouncements and
	// computeContestDetails (tests only).
	computeFollowedAnnouncementsFn func(context.Context, *http.Request) (*computed, error)
	computeContestDetailsFn        func(context.Context, *http.Request) (*computed, error)
	// computeGenerationDataFn replaces computeGenerationData (tests only).
	computeGenerationDataFn func(context.Context, *http.Request) (*computed, error)
	// computeHiddenPrefsFn replaces computeHiddenPrefs (tests only).
	computeHiddenPrefsFn func(context.Context, *http.Request) (*computed, error)
	// computeRemixVisibilityFn replaces computeRemixVisibility (tests only).
	computeRemixVisibilityFn func(context.Context, *http.Request) (*computed, error)
	// computeResourceSelectFn replaces computeResourceSelect (tests only).
	computeResourceSelectFn func(context.Context, *http.Request) (*computed, error)
}

// phaseClock is the start of one shadow phase.
type phaseClock struct {
	wall   time.Time
	cpu    time.Duration
	cpuOK  bool
	starts uint64
	solo   bool
}

// startPhase begins a shadow phase. The caller holds a queue slot, so a queue length of 1 (and no
// probe running) means this is the only sample in flight.
func (s *Server) startPhase() phaseClock {
	p := phaseClock{starts: s.shadowStarts.Load()}
	p.solo = s.aloneInFlight()
	p.cpu, p.cpuOK = processCPU()
	p.wall = time.Now()
	return p
}

// endPhase records a phase's wall time always, and the process CPU delta over it only when the phase
// was solo throughout: no other sample in flight at its start, none admitted before its end. Process
// CPU is then this sample's own (plus background runtime/GC work and any scrape, DESIGN.md §10).
// ctx carries the sample's span: a sampled one is the wall histogram's exemplar.
func (s *Server) endPhase(ctx context.Context, p phaseClock, endpoint, phase, outcome string) {
	wall := time.Since(p.wall).Seconds()
	tracing.Observe(ctx, s.Metrics.ShadowPhase.WithLabelValues(endpoint, phase, outcome), wall)
	if !p.solo || !p.cpuOK {
		return
	}
	cpu, ok := processCPU()
	if !ok || s.shadowStarts.Load() != p.starts || !s.aloneInFlight() {
		return
	}
	s.Metrics.ShadowPhaseCPU.WithLabelValues(endpoint, phase, outcome).Add((cpu - p.cpu).Seconds())
	s.Metrics.ShadowPhaseSolo.WithLabelValues(endpoint, phase, outcome).Inc()
	s.Metrics.ShadowPhaseSoloWall.WithLabelValues(endpoint, phase, outcome).Add(wall)
}

// aloneInFlight: the caller's shadow sample is the only sample, probe or serve-parity replay holding a
// queue slot.
func (s *Server) aloneInFlight() bool {
	return len(s.ShadowQueue) == 1 && len(s.ProbeQueue) == 0 && s.parityQueueLen() == 0
}

// computed is one answer. payload may be a pooled buffer's bytes (buf): whoever ends up holding the
// computed releases it once payload is written or compared, and never reads payload after that.
// computeWithin releases an answer it discards.
type computed struct {
	payload []byte
	// buf owns payload when it is a pooled superjson payload, dbuf when it is a pooled devalue one (both
	// nil when payload is an ordinary slice, as in tests).
	buf  *superjson.Buffer
	dbuf *devalue.Buffer
	// value is the answer payload encodes (nil for the REST answers and in tests that set payload).
	value any
	// devalue: payload is devalue (a JSON string literal), not the superjson envelope (encode).
	devalue bool
	// devalueRefused is why devalue refused a value encode would have written as devalue (payload is
	// then superjson); nil otherwise.
	devalueRefused error
	ttl            *trpc.CacheTTL
	// trivial: answered without loading any image (feed.V1Answer.Trivial). Recorded as outcome
	// served_empty and result match_empty, so the per-served-call CPU and the match rate cover only
	// answers that did the work.
	trivial bool
	// v1Meta: a `/api/v1/images?withMeta=true` answer computed while generationDataRequiresLogin is on,
	// to be counted against the `images-meta` limit before it is written (chargeV1Meta); nil otherwise.
	v1Meta *v1MetaCharge
	// viewerClass is the sample's viewer class when the endpoint reports one (model-associated:
	// modelfeed.ViewerClasses; the tRPC feeds: FeedViewerClasses); "" = not reported. The body's
	// comparison result, and the headers' for the tRPC feeds, are also counted under it.
	viewerClass string
	// cached: the answer is a cached response body, no build. Recorded as outcome served_cached and
	// result match_cached, apart for the same reason. No compute sets it since the `[id]` origin
	// response cache read was dropped (DESIGN.md §20.7); replays carry it through as before.
	cached bool
	// notFound: the `/api/v1/models/[id]` not-found body, which Node answers with a 404
	// (v1models.Answer.NotFound). Compared in the shadow. The public route writes it as Node's 404 only
	// when absent is also set, and falls back on every other one (v1models_serve.go).
	notFound bool
	// absent: a notFound answer the public route may write as Node's 404 (v1models.Answer.Absent:
	// FEED_GO_V1_MODELS_ANSWER_NOT_FOUND on, and no statement row with the lag flag clean, or a dropped
	// row with FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED on). Recorded as outcome not_found
	// (OutcomeNotFound).
	absent bool
	// notFoundWhy: v1models.Answer.NotFoundWhy, the `v1-models-not-found` hand-back's logged detail.
	notFoundWhy string
	// trainingDataOmitted: a public model answer with every Training Data file left out on a rules
	// drift (v1models.Answer.TrainingDataOmitted, FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT). Recorded
	// as outcome training_data_omitted (OutcomeTrainingDataOmitted), never served, and never replayed
	// for parity (ParitySkippedTrainingDataOmitted).
	trainingDataOmitted bool
	// headers are a REST answer's response headers (v1models.ResponseHeaders): what the public route
	// writes and what the shadow compares. nil for the tRPC answers and for /api/v1/images.
	headers []v1models.Header
}

// compute answers a request, or returns a fallback/other error.
func (s *Server) compute(ctx context.Context, r *http.Request) (*computed, error) {
	req, user, err := s.prepareViewer(ctx, r)
	if err != nil {
		return nil, err
	}
	crawler := s.servesCrawler(r)
	res, err := feed.Serve(ctx, s.Deps, req)
	if err != nil {
		return nil, err
	}
	out := &computed{value: res.Value(), viewerClass: feedViewerClass(user, crawler)}
	if galleryCacheable(user, crawler, req.Input) {
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// galleryPorts are the gallery's switched input ports (feed.Config.Gallery); none without Deps.
func (s *Server) galleryPorts() feed.GalleryPorts {
	if s.Deps == nil {
		return feed.GalleryPorts{}
	}
	return s.Deps.Config.Gallery
}

// galleryCacheable is createContext's policy for the gallery's answer: the public TTL only without a
// session user (a banned user still has one) and without a verified crawler, unless
// noEdgeCacheWhen(isViewerScopedImageFeed) lowers it for a viewer-scoped input.
func galleryCacheable(user *auth.SessionUser, crawler bool, in *feed.Input) bool {
	return user == nil && !crawler && !in.ViewerScopedGallery() && !in.SortByRegion
}

// prepare is compute up to the handler call: the request's input, viewer and domain cap as
// feed.Serve takes them, and whether there is no session user at all. The Go-first probe runs the
// same steps (probe.go).
func (s *Server) prepare(ctx context.Context, r *http.Request) (feed.Request, bool, error) {
	req, user, err := s.prepareViewer(ctx, r)
	if err != nil {
		return feed.Request{}, false, err
	}
	return req, user == nil, nil
}

// prepareViewer is prepare with the session user it resolved (nil: none) instead of whether there is one.
func (s *Server) prepareViewer(ctx context.Context, r *http.Request) (feed.Request, *auth.SessionUser, error) {
	if r.Method != http.MethodGet {
		return feed.Request{}, nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return feed.Request{}, nil, s.inputEnvelopeError(ctx, r, EndpointAsPosts, err)
	}
	in, err := feed.ParseGallery(raw, s.galleryPorts())
	if err != nil {
		return feed.Request{}, nil, err
	}
	if err := s.verifiedBotFallback(r); err != nil {
		return feed.Request{}, nil, err
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return feed.Request{}, nil, err
	}
	authorized := user != nil && !user.Banned
	isModerator := authorized && user.IsModerator
	color := s.Hosts.ColorOf(r.Host)
	restricted := regionMatches(s.RegionRules, r)
	canViewNsfw := browsing.CanViewNsfw(color, restricted, isModerator)
	// requestDomainBrowsingLevelCap: a verified crawler counts as signed in where NSFW is viewable.
	cap := browsing.DomainCap(authorized || (s.servesCrawler(r) && canViewNsfw), canViewNsfw)
	sessionUserID := 0
	if authorized {
		sessionUserID = user.ID
	}
	if !browsing.FeedSortExempt(0, in.UserID, sessionUserID) {
		sortFor := browsing.SortAvailability{IsModerator: isModerator, CanViewNsfw: canViewNsfw, ShowNsfw: authorized && user.ShowNsfw}
		in.SortByRegion = browsing.SortByRegion(browsing.FeedModelImages, in.Sort, sortFor, browsing.CanViewNsfw(color, false, isModerator))
		in.Sort = browsing.ResolveFeedSort(browsing.FeedModelImages, in.Sort, sortFor)
	}

	req := feed.Request{Input: in, Cap: cap, BannedSession: user != nil && user.Banned, BoardColor: s.Hosts.BoardColorOf(r.Host, s.HostPrimaries)}
	if authorized {
		req.Viewer = &feed.Viewer{ID: user.ID, IsModerator: isModerator}
		req.ViewerUsername = user.Username
	}
	return req, user, nil
}

// infiniteFeedType is the feed menu an image.getInfinite input comes from, as withViewerFeedSort
// (src/server/utils/image-feed-sort.ts) reads it: an audio-only feed is the music feed.
func infiniteFeedType(types []string) string {
	if len(types) == 0 {
		return browsing.FeedImages
	}
	for _, t := range types {
		if t != "audio" {
			return browsing.FeedImages
		}
	}
	return browsing.FeedMusic
}

// computeInfinite answers an `image.getInfinite` request (getInfiniteImagesHandler), or returns a
// fallback/other error. The viewer, the domain cap and the region rules are read as for the gallery
// procedure (the same middleware runs on both), and so is the cache policy: a signed-out answer
// carries createContext's public TTL unless its input is viewer-scoped (InfiniteInput.ViewerScoped).
// Shadowed, and served on the public route only with ServeInfinite.
func (s *Server) computeInfinite(ctx context.Context, r *http.Request) (*computed, error) {
	req, user, crawler, err := s.prepareInfiniteViewer(ctx, r)
	if err != nil {
		return nil, err
	}
	cacheable := user == nil && !crawler
	ans, err := feed.ServeInfinite(ctx, s.Infinite, req)
	if err != nil {
		return nil, err
	}
	out := &computed{value: ans.Value, trivial: ans.Trivial, viewerClass: feedViewerClass(user, crawler)}
	if cacheable && !req.Input.ViewerScoped() && !req.Input.SortByRegion {
		// createContext: cacheable without a session user and without a verified crawler, unless
		// noEdgeCacheWhen(isViewerScopedInfiniteFeed) lowers it, as it does for a viewer-scoped input.
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// prepareInfiniteViewer is computeInfinite up to the handler call, with the session user it resolved
// (nil: none) and whether the request is a verified crawler's (createContext makes the answer
// edge-cacheable with neither); the Go-first probe runs the same steps. A verified crawler
// (verifiedCrawler) counts as signed in for the domain cap where NSFW is viewable
// (requestDomainBrowsingLevelCap) and is never cached; it is no viewer.
func (s *Server) prepareInfiniteViewer(ctx context.Context, r *http.Request) (feed.InfiniteRequest, *auth.SessionUser, bool, error) {
	if s.Infinite == nil {
		return feed.InfiniteRequest{}, nil, false, fallback.New("infinite-unconfigured")
	}
	if r.Method != http.MethodGet {
		return feed.InfiniteRequest{}, nil, false, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		// A GET with no input and no credential is the app's own 400 (errNoInputFor), answered with
		// InfiniteServeInputEnvelope; any other refusal is inputEnvelopeError's (TRPCAnswerMalformed).
		if fb := errNoInputFor(r, err); isKind(fb, nodeanswer.InfiniteNoInput) {
			return feed.InfiniteRequest{}, nil, false, fb
		}
		return feed.InfiniteRequest{}, nil, false, s.inputEnvelopeError(ctx, r, EndpointInfinite, err)
	}
	levelNull := ""
	if s.InfiniteNullParity {
		// Before the parser: a null the schema refuses is its 400 whatever else the input holds.
		if levelNull, err = feed.InfiniteNullRefused(raw); err != nil {
			// Its one error is the refusal (feed.NullRefusedPath names the path).
			path, _ := feed.NullRefusedPath(err)
			return feed.InfiniteRequest{}, nil, false, s.inputNullAfterViewer(ctx, r, err, path)
		}
	}
	in, err := feed.ParseInfiniteWith(raw, s.Infinite.Ports)
	if err != nil {
		if s.InfiniteAnswerInputSort && feed.SortOutsideSchema(err) {
			return feed.InfiniteRequest{}, nil, false, s.inputSortAfterViewer(ctx, r, err)
		}
		return feed.InfiniteRequest{}, nil, false, err
	}
	crawler := verifiedCrawler(r)
	user, keyUser, err := s.infiniteViewer(ctx, r)
	if err != nil {
		return feed.InfiniteRequest{}, nil, false, err
	}
	authorized := user != nil && !user.Banned
	if in.MetaSelect {
		// generationDataRequiresLogin (imageFeedInputForViewer): a signed-out viewer reads the page
		// without `metaSelect` while the flag is on; a banned session is decided by Node.
		keep, err := infiniteMetaSelect(s.generationDataStateFor(r.Host), authorized, user != nil && user.Banned)
		if err != nil {
			return feed.InfiniteRequest{}, nil, false, err
		}
		in.MetaSelect = keep
	}
	isModerator := authorized && user.IsModerator
	color := s.Hosts.ColorOf(r.Host)
	restricted := regionMatches(s.RegionRules, r)
	canViewNsfw := browsing.CanViewNsfw(color, restricted, isModerator)
	sessionUserID := 0
	if authorized {
		sessionUserID = user.ID
	}
	if !browsing.FeedSortExempt(in.CollectionID, in.UserID, sessionUserID) {
		sortFor := browsing.SortAvailability{IsModerator: isModerator, CanViewNsfw: canViewNsfw, ShowNsfw: authorized && user.ShowNsfw}
		in.SortByRegion = browsing.SortByRegion(infiniteFeedType(in.Types), in.Sort, sortFor, browsing.CanViewNsfw(color, false, isModerator))
		in.Sort = browsing.ResolveFeedSort(infiniteFeedType(in.Types), in.Sort, sortFor)
	}
	req := feed.InfiniteRequest{
		Input:      in,
		Cap:        browsing.DomainCap(authorized || (crawler && canViewNsfw), canViewNsfw),
		BoardColor: s.Hosts.BoardColorOf(r.Host, s.HostPrimaries),
	}
	if levelNull != "" {
		// FEED_GO_INFINITE_NULL_PARITY: a level null is the cap under one (applyDomainFeature), the
		// schema's 400 where nothing is capped; decided ahead of the handler, as the schema runs first.
		if err := levelNullAnswer(r, levelNull, req.Cap, crawler); err != nil {
			return feed.InfiniteRequest{}, nil, false, err
		}
	}
	if in.HubID != 0 {
		// getInfiniteImagesHandler's first step: the `userHubs` feature gate.
		if err := s.userHubs(ctx, user); err != nil {
			return feed.InfiniteRequest{}, nil, false, err
		}
	}
	if authorized {
		v := &feed.Viewer{ID: user.ID, IsModerator: isModerator}
		if keyUser {
			// credentialViews: neither the owner's nor the moderator's view, but still the user.
			req.KeyUser = v
		} else {
			req.Viewer = v
			req.ViewerUsername = user.Username
		}
	}
	return req, user, crawler, nil
}

// computeModelGetAll answers a `model.getAll` request (getModelsInfiniteHandler), or returns a
// fallback/other error. Viewer, domain cap and region rules are read as for the gallery procedure.
// Cache policy is createContext's, not edgeCacheIt's (model.router.ts's skipEdgeCache hands it a copy
// of ctx.cache): public TTL signed out, none for a session.
//
// A viewer the `personal-hot-lead` flag is on for falls back on every page of a feed Node leads
// (personalHotLead), here and so in the shadow too (an `unsupported` sample, never a diff), except a
// later page with ServePersonalLeadCursor on, which is computed with the cached lead excluded, and
// page 1 with ServePersonalLeadPage1 on, which is led by the viewer's lead (a shadow sample reads
// the lead Node cached and never computes one: modelfeed.Request.PersonalLeadNoCompute). The
// Go-first probe does not run that gate: it measures cache presence, which the gate does not read.
func (s *Server) computeModelGetAll(ctx context.Context, r *http.Request) (*computed, error) {
	req, user, err := s.prepareModelGetAllViewer(ctx, r)
	if err != nil {
		return nil, err
	}
	if err := s.personalHotLead(ctx, &req, user); err != nil {
		return nil, err
	}
	req.PersonalLeadNoCompute = sampledRequest(r)
	crawler := s.servesCrawler(r)
	ans, err := modelfeed.Serve(ctx, s.Models, req)
	if err != nil {
		return nil, err
	}
	out := &computed{value: ans.Value, trivial: ans.Trivial, viewerClass: feedViewerClass(user, crawler)}
	if user == nil && !crawler && !ans.Uncacheable {
		// createContext: cacheable without a session user (a banned user still has one) and without a
		// verified crawler.
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// prepareModelGetAllViewer is computeModelGetAll up to the handler call, with the session user it
// resolved (nil: none); the Go-first probe runs the same steps. The request carries its board color
// for `newCreators`.
func (s *Server) prepareModelGetAllViewer(ctx context.Context, r *http.Request) (modelfeed.Request, *auth.SessionUser, error) {
	if s.Models == nil {
		return modelfeed.Request{}, nil, fallback.New("model-getall-unconfigured")
	}
	if r.Method != http.MethodGet {
		return modelfeed.Request{}, nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return modelfeed.Request{}, nil, s.inputEnvelopeError(ctx, r, EndpointModelGetAll, err)
	}
	in, err := modelfeed.ParseWith(raw, s.Models.Config.Ports)
	// The schema's 400 for `page` (FEED_GO_GETALL_SERVE_INPUT_PAGE) or a null
	// (FEED_GO_GETALL_NULL_PARITY) comes after publicProcedure's
	// middlewares (the origin, decided before this compute, and the session and token scope): it is
	// carried through the same steps as a served answer and returned only once the viewer resolved;
	// a step that does not pass is the plain hand-back of the same reason.
	var pageAnswer error
	var plain error // the hand-back when a step below does not pass
	// So does a schema refusal TRPCAnswerMalformed answers (modelfeed.schemaRefused); off, it is
	// returned at once, as before.
	if a, ok := nodeanswer.From(err); ok && (a.Kind == nodeanswer.GetAllInputPage || a.Kind == nodeanswer.GetAllInputNull ||
		(a.Kind == nodeanswer.TRPCMalformed && s.TRPCAnswerMalformed)) {
		pageAnswer, plain, err = err, fallback.New(fallback.Reason(err)), nil
	}
	if err != nil {
		return modelfeed.Request{}, nil, err
	}
	if err := s.verifiedBotFallback(r); err != nil {
		if pageAnswer != nil {
			return modelfeed.Request{}, nil, plain
		}
		return modelfeed.Request{}, nil, err
	}
	// getAllViewer: createContext's session and, with GetAllServeCredential, enforceTokenScope's
	// decision of a key that is not a full-scope personal key, whose 403 comes ahead of the schema's
	// 400 (keyScopeOr).
	user, keyUser, err := s.getAllViewer(ctx, r)
	if err != nil {
		if pageAnswer != nil {
			return modelfeed.Request{}, nil, keyScopeOr(err, plain)
		}
		return modelfeed.Request{}, nil, err
	}
	if pageAnswer != nil {
		return modelfeed.Request{}, nil, pageAnswer
	}
	authorized := user != nil && !user.Banned
	isModerator := authorized && user.IsModerator
	color := s.Hosts.ColorOf(r.Host)
	restricted := regionMatches(s.RegionRules, r)
	canViewNsfw := browsing.CanViewNsfw(color, restricted, isModerator)
	req := modelfeed.Request{
		Input: in,
		// requestDomainBrowsingLevelCap: a verified crawler counts as signed in where NSFW is viewable.
		Cap:        browsing.DomainCap(authorized || (s.servesCrawler(r) && canViewNsfw), canViewNsfw),
		BoardColor: s.Hosts.BoardColorOf(r.Host, s.HostPrimaries),
	}
	if authorized {
		// A key user (getAllViewer) is still the request's user, but read without the owner's view
		// (credentialViews, modelFeedQueryOptions' heldViewer): modelfeed.Viewer.KeyUser.
		req.Viewer = &modelfeed.Viewer{ID: user.ID, Username: user.Username, IsModerator: isModerator, KeyUser: keyUser}
		// resolveRequestBrowsingLevels: no `browsingLevel` is the viewer's getRequestBrowsingLevel, read
		// off the session user (FEED_GO_GETALL_SERVE_LEVEL_ABSENT). A saved preference of another kind
		// is not read (its JavaScript truthiness is not reproduced): left 0 and marked, it falls back
		// as model-level-prefs-unread.
		if in.BrowsingLevel == nil && s.Models.Config.ServeLevelAbsent {
			if user.BrowsingPrefsUnread {
				req.ViewerLevelUnread = true
			} else {
				req.ViewerLevel = browsing.RequestLevel(true, isModerator, user.BrowsingLevel, user.ShowNsfw, canViewNsfw)
			}
		}
	}
	return req, user, nil
}

// computeV1 answers a REST `/api/v1/images` request (handleImagesRequest), or returns a fallback/other
// error. The body is plain JSON, as `res.json` writes it.
func (s *Server) computeV1(ctx context.Context, r *http.Request) (*computed, error) {
	return s.computeV1For(ctx, r, false)
}

// computeV1For is computeV1; serving, a request whose session cookie resolves to a user (a banned one
// included) falls back (`v1-images-session`) instead of being answered for that viewer: the public
// route serves cookie-less callers only (v1ImagesServeOnly hands a session cookie back first; this
// holds whatever cookie name the resolver reads). With ServeV1ImagesSession the session is answered as
// the shadow answers it (a cookie session reads with a cookie session's views: owner, and moderator
// for a moderator), except a moderator's (`v1-images-session-moderator`), whose moderator view is not
// yet measured against Node's in production; a banned user is answered the signed-out body, as
// `whenBanned: 'anonymous'`.
//
// A request carrying an API credential (any Authorization line, any non-empty `token` value: the
// looser reading of v1ModelsPreflight) falls back `bearer-token` unless the images bearer switch of
// this path is on (v1ImagesBearer); then the credential is decided as getApiAuthSession decides it
// (auth.Resolver.ImagesCredentialWith, a `?token=` read only when serving with
// ServeV1ImagesQueryToken: v1ImagesCredential) and the page is read with runImageSearch's credentialViews: a
// full-scope personal key as its user's cookie session reads it, any other key with neither the
// owner's nor the moderator's view but its user's id as the feed query's viewer (V1Request.Viewer and
// SessionUserID).
func (s *Server) computeV1For(ctx context.Context, r *http.Request, serving bool) (*computed, error) {
	if s.V1 == nil {
		return nil, fallback.New("v1-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	in, err := feed.ParseV1With(r.URL.RawQuery, s.V1.Ports)
	if err != nil {
		return nil, err
	}
	// getApiAuthSession(whenBanned: 'anonymous'): a banned session is no user at all.
	var (
		user   *auth.SessionUser
		full   = true
		apiKey = v1APICredential(r)
		// keyNone: an Authorization header with no token part, read as no API credential
		// (ServeV1ImagesKeyNone): resolveSession reads the cookies instead.
		keyNone = apiKey && s.v1ImagesBearer(serving) && s.Resolver != nil && s.v1ImagesKeyNone(r, serving)
	)
	if keyNone {
		apiKey = false
	}
	if apiKey {
		if !s.v1ImagesBearer(serving) || s.Resolver == nil {
			return nil, fallback.New("bearer-token")
		}
		kv, err := s.v1ImagesCredential(ctx, r, serving)
		if err != nil {
			return nil, err
		}
		user, full = kv.User, kv.Full
	} else {
		user, err = s.v1ImagesSessionUser(ctx, r, serving)
		if keyNone {
			s.countV1ImagesKeyPort(V1ImagesKeyPortNone, err)
		}
		if err != nil {
			return nil, err
		}
	}
	if serving && r.URL != nil && r.URL.Host != "" {
		// An absolute-form request line: r.Host is the URL's host and the Host header Node reads for
		// nextPage is gone (v1ModelsHost). A Node sample is rebuilt in origin form.
		return nil, fallback.New("v1-host")
	}
	// imageHotSort: a `sort=Hot` read as Most Reactions is answered only while the flag is known off for
	// this caller (withHotSortGate); otherwise handed back, before the meta window is read. The legacy
	// path reads Hot as Most Reactions whatever the flag (runImageSearch's `useLegacyMethod ?
	// withoutHotSort(data)`), so it reads no flag.
	if in.HotAsReactions && !in.Legacy() {
		if err := s.v1HotAsReactions(ctx, r, user, full); err != nil {
			return nil, err
		}
	}
	// generationDataRequiresLogin: `withMeta` stays, but while the flag is on for the caller a served
	// request is counted against the `images-meta` limit (its window read here, before the page;
	// counted by chargeV1Meta once the answer is written); anything this service cannot decide is
	// handed back (v1MetaDecision; a signed-in or keyed caller with V1ImagesServeMetaViewer is decided
	// on the flag as evaluated for its user).
	metaCharged := false
	if serving && in.WithMeta {
		if metaCharged, err = s.v1MetaDecision(ctx, r, user, full); err != nil {
			return nil, err
		}
	}
	var viewer *feed.Viewer
	viewerUsername := ""
	sessionUserID := 0
	if user != nil && !user.Banned {
		sessionUserID = user.ID
		if full {
			viewer = &feed.Viewer{ID: user.ID, IsModerator: user.IsModerator}
			viewerUsername = user.Username
		}
	}
	restricted := regionMatches(s.RegionRules, r)
	ans, err := feed.ServeV1(ctx, s.V1, feed.V1Request{
		Input: in, Viewer: viewer, ViewerUsername: viewerUsername, SessionUserID: sessionUserID,
		RegionRestricted: restricted, Host: r.Host, Path: r.URL.Path,
	})
	if err != nil {
		// A fixed answer of Node's past the count (the paging 429, the cursor 400s, the username 404)
		// is a counted request there: marked for the public route to count (chargeV1MetaFixed).
		return nil, withV1MetaCharge(err, metaCharged, user)
	}
	buf, err := superjson.PlainBuffer(ans.Body)
	if err != nil {
		return nil, err
	}
	// A header with no token part that reads as nobody is classed as a credential with no session
	// (its answer carries the credentialed headers); a cookie's user is classed as that session.
	c := &computed{payload: buf.Bytes(), buf: buf, trivial: ans.Trivial,
		viewerClass: v1ImagesViewerClass(user, apiKey || (keyNone && user == nil), full, verifiedCrawler(r))}
	if metaCharged {
		// Counted by the public route once it answers (serveV1ImagesLabelled), never by a probe.
		c.v1Meta = &v1MetaCharge{user: user}
	}
	return c, nil
}

// v1ImagesSessionUser is the images route's session read for a request with no API credential (or,
// with ServeV1ImagesKeyNone, an Authorization header with no token part): the cookie session, as
// resolveSession reads it. Serving, a user is handed back without ServeV1ImagesSession
// (`v1-images-session`), and a moderator's session always (`v1-images-session-moderator`).
func (s *Server) v1ImagesSessionUser(ctx context.Context, r *http.Request, serving bool) (*auth.SessionUser, error) {
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	if serving && user != nil {
		if !s.ServeV1ImagesSession {
			return nil, fallback.New("v1-images-session")
		}
		if user.IsModerator && !user.Banned {
			return nil, fallback.New("v1-images-session-moderator")
		}
	}
	return user, nil
}

// release hands a pooled payload back to its pool and drops payload, so a use after it reads nothing
// rather than another request's bytes. Safe on nil and when called twice.
func (c *computed) release() {
	if c == nil {
		return
	}
	c.buf.Release()
	c.dbuf.Release()
	c.buf, c.dbuf, c.payload = nil, nil, nil
}

// encode writes c.value into payload in the format the app writes this answer in: devalue when the
// request is marked for it (Server.WriteDevalue and a capable client, see serve) and the answer is not
// edge-cacheable (c.ttl), else superjson. Set c.ttl first. The shadow and probe paths never mark their
// requests, so their answers are superjson, the format the Node sampler sends. A value devalue
// refuses (a json column that is not JSON) is written as superjson for that answer, as the app's
// writer falls back (writeSerializeWithFallback).
func (c *computed) encode(ctx context.Context) error {
	if trpc.DevalueWrite(ctx, c.ttl) {
		_, phase := tracing.StartPhase(ctx, tracing.PhaseEncodeDevalue)
		b, err := devalue.PayloadBuffer(c.value)
		if err == nil {
			c.payload, c.dbuf, c.devalue = b.Bytes(), b, true
			phase.SetInt(tracing.AttrResponseBytes, len(c.payload))
			phase.End()
			return nil
		}
		phase.End()
		c.devalueRefused = err
	}
	_, phase := tracing.StartPhase(ctx, tracing.PhaseEncodeSuperjson)
	defer phase.End()
	buf, err := superjson.SerializeBuffer(c.value)
	if err != nil {
		return err
	}
	c.payload, c.buf = buf.Bytes(), buf
	phase.SetInt(tracing.AttrResponseBytes, len(c.payload))
	return nil
}

const (
	DevalueWriteDevalue   = "devalue"
	DevalueWriteFallback  = "superjson_fallback"
	DevalueWriteSuperjson = "superjson"
)

// noteWriteFormat counts a written answer by format, and logs a devalue fallback: the answer is
// correct (superjson, which every client reads), but a value devalue refuses is a payload shape to
// fix, as the app reports it through devalueFallbackObserver.
func (s *Server) noteWriteFormat(ctx context.Context, endpoint string, c *computed) {
	result := DevalueWriteSuperjson
	switch {
	case c.devalue:
		result = DevalueWriteDevalue
	case c.devalueRefused != nil:
		result = DevalueWriteFallback
		s.Log.Log(ctx, slog.LevelWarn, "devalue refused the answer; wrote superjson", traceAttrs(ctx, []any{"endpoint", endpoint, "err", c.devalueRefused.Error()})...)
	}
	s.Metrics.DevalueWrites.WithLabelValues(endpoint, result).Inc()
}

// apiRequestPolicy is the part of applyApiRequestPolicy (src/server/middleware/api-request-policy.ts)
// that the tRPC route runs before anything else and this service hands to the app rather than answer:
//
//   - a region on REGION_BLOCK_CONFIG (getRegion: cf-ipcountry, cf-region-code for US states, x-isuk
//     true|1 as GB) is errRegionBlocked: the app's 451, which answerRegionBlocked writes here with
//     AnswerRegionBlocked on, and which is otherwise the `region-blocked` fallback (the app answers it).
//   - a user agent matching a crawler pattern is `crawler-user-agent`: verifyBot may then set the
//     verified-crawler header (it also needs the IP in that crawler's published ranges), which changes
//     the answer. The REST routes leave that decision to the app; the tRPC feed routes make it here
//     with ServeCrawlers on (trpcRequestPolicy). A request whose user agent matches none can never be
//     verified, so its incoming header is the app's to strip; one that still carries it falls back in
//     prepare (`verified-bot`) with ServeCrawlers off.
//
// The policy's default response headers need nothing here: Cache-Control is written with every
// answer (trpc.WriteResult; the app's private default unless the answer is edge-cacheable).
func (s *Server) apiRequestPolicy(r *http.Request) error {
	// IsRegionRestricted is isRegionBlocked's match over any rule list (same region key and date).
	if regionMatches(s.RegionBlockRules, r) {
		return errRegionBlocked
	}
	if apipolicy.IsCrawlerUserAgent(r.Header.Get("User-Agent")) {
		return fallback.New("crawler-user-agent")
	}
	return nil
}

// trpcRequestPolicy is apiRequestPolicy for the tRPC feed routes. With ServeCrawlers on, the
// verified-crawler header is decided here as resolveVerifiedBotHeader decides it on a tRPC path
// (apipolicy.VerifiedBot) and carried on the returned request's context (verifiedCrawler reads it),
// in place of the `crawler-user-agent` hand-back: the region block first, as the app's policy runs
// it, then the crawler. A request only the app can read exactly is `crawler-unreadable`. Off, it is
// apiRequestPolicy.
func (s *Server) trpcRequestPolicy(r *http.Request) (*http.Request, error) {
	if !s.ServeCrawlers {
		return r, s.apiRequestPolicy(r)
	}
	return s.crawlerRequestPolicy(r)
}

// crawlerRequestPolicy is the API request policy with the verified-crawler header decided here: the
// region block first, as the app's policy runs it, then apipolicy.VerifiedBot (resolveVerifiedBotHeader:
// a tRPC and an `/api/v1` path are both bot-aware), carried on the returned request's context.
func (s *Server) crawlerRequestPolicy(r *http.Request) (*http.Request, error) {
	if regionMatches(s.RegionBlockRules, r) {
		return r, errRegionBlocked
	}
	bot, err := apipolicy.VerifiedBot(r.Header)
	if err != nil {
		return r, fallback.Wrap("crawler-unreadable", err)
	}
	return r.WithContext(withCrawlerDecision(r.Context(), bot)), nil
}

// regionMatches is IsRegionRestricted over rules for r's region (countryOf, cf-region-code), at the
// clock answers are computed at (clock.Now: FEED_GO_EVAL_NOW in eval mode, else the wall clock). Every
// region rule a route reads goes through it, so a dated rule is read at one instant everywhere.
func regionMatches(rules []browsing.RegionRule, r *http.Request) bool {
	return browsing.IsRegionRestricted(rules, countryOf(r), r.Header.Get("cf-region-code"), clock.Now())
}

func countryOf(r *http.Request) string {
	if v := r.Header.Get("x-isuk"); v == "true" || v == "1" {
		return "GB"
	}
	return r.Header.Get("cf-ipcountry")
}

// AcceptableOrigin is isAllowedOriginRequest (src/server/utils/origin-helpers.ts): the Origin header's
// host, else the Referer's, must be on the allow-list (config.OriginHostAllowed: an exact host, or a
// subdomain of a preview suffix); neither header means not acceptable. Every tRPC origin decision
// goes through it: a request it refuses is the one the bearer and fixed-answer paths then decide.
func AcceptableOrigin(r *http.Request, allowed map[string]bool, previewSuffixes []string) bool {
	host := config.HostFromURL(r.Header.Get("Origin"))
	if host == "" {
		host = config.HostFromURL(r.Header.Get("Referer"))
	}
	return config.OriginHostAllowed(host, allowed, previewSuffixes)
}

// errBulkhead is the `bulkhead` fallback: one value, so a pod shedding under load allocates nothing
// to say so.
var errBulkhead = fallback.New("bulkhead")

func (s *Server) maxInFlight() int64 {
	if s.MaxInFlight > 0 {
		return int64(s.MaxInFlight)
	}
	return dbpool.DefaultMaxConns
}

// ResolveMaxInFlight is the serve cap from FEED_GO_MAX_IN_FLIGHT (explicit, 0 = not set) and the
// replica pool's connection ceiling (poolMaxConns, as dbpool resolved it: FEED_GO_DB_MAX_CONNS, a
// pool_max_conns in the URL, or the default). Unset, the cap is the ceiling: every admitted compute
// can then hold a connection, so a full pod sheds at once instead of admitting computes that wait in
// the pool until the budget turns them into `deadline` fallbacks. An explicit cap wins, and one above
// the ceiling is logged as a warning (not refused). Both values are logged under their env names.
func ResolveMaxInFlight(log *slog.Logger, explicit, poolMaxConns int) int {
	if poolMaxConns <= 0 {
		poolMaxConns = dbpool.DefaultMaxConns
	}
	limit := poolMaxConns
	if explicit > 0 {
		limit = explicit
	}
	log.Info("serving limits", "FEED_GO_MAX_IN_FLIGHT", limit, "explicit", explicit > 0, "db_max_conns", poolMaxConns)
	if limit > poolMaxConns {
		log.Warn("FEED_GO_MAX_IN_FLIGHT exceeds the replica pool's max connections: computes past the pool wait for a connection, up to the request budget, instead of shedding",
			"FEED_GO_MAX_IN_FLIGHT", limit, "db_max_conns", poolMaxConns)
	}
	return limit
}

// acquireServe takes a serve slot, or reports false at once when MaxInFlight are already held: never
// a wait, as the Node bulkhead (acquireBulkheadSlot) never queues. No allocation either way.
func (s *Server) acquireServe() bool {
	limit := s.maxInFlight()
	for {
		n := s.inFlight.Load()
		if n >= limit {
			return false
		}
		if s.inFlight.CompareAndSwap(n, n+1) {
			return true
		}
	}
}

func (s *Server) releaseServe() {
	s.inFlight.Add(-1)
}

// InFlight is the number of public requests computing now.
func (s *Server) InFlight() int64 { return s.inFlight.Load() }

// computeServe is computeWithin for a public request, inside a serve slot. A full pod is the
// `bulkhead` fallback without computing anything. The slot is held for the computation only, never
// for the proxied fallback that may follow, and is released however the computation ends (answer,
// fallback, error, panic, deadline, client gone) by the deferred release. The slot shows on
// feed_go_serve_in_flight under endpoint, the route holding it.
func (s *Server) computeServe(r *http.Request, endpoint string, fn func(context.Context, *http.Request) (*computed, error)) (*computed, error) {
	return s.computeInSlot(r, endpoint, "serve", s.serveBudget(endpoint), fn)
}

// computeInSlot is computeServe under budget: the public routes' serveBudget, or the request budget
// for the SSR serve endpoint (ssrCompute). A budget past the request budget runs fn in a parity long
// slot (parityLongSlot). where is the panic counter's label (`serve`, or ModeSSR).
func (s *Server) computeInSlot(r *http.Request, endpoint, where string, budget time.Duration, fn func(context.Context, *http.Request) (*computed, error)) (*computed, error) {
	if !s.acquireServeWithin(r.Context(), endpoint) {
		return nil, errBulkhead
	}
	if emptyHydrateEndpoints[endpoint] {
		// The empty-hydrate log line (withEmptyHydrateNote), on every serving compute: the public
		// routes' and the SSR serve's.
		inner := fn
		fn = func(ctx context.Context, r *http.Request) (*computed, error) {
			return inner(s.withEmptyHydrateNote(ctx, endpoint, r), r)
		}
	}
	g := s.Metrics.ServeInFlight[endpoint]
	g.Inc()
	defer func() {
		g.Dec()
		s.releaseServe()
	}()
	if budget > s.budget() {
		fn = s.parityLongSlot(endpoint, fn)
	}
	return s.computeWithinBudget(r.Context(), r, where, budget, fn)
}

// DefaultParityLongInFlight is Server.ParityLongInFlight's default (FEED_GO_NODE_PARITY_LONG_IN_FLIGHT).
const DefaultParityLongInFlight = 4

func (s *Server) parityLongLimit() int64 {
	if s.ParityLongInFlight > 0 {
		return int64(s.ParityLongInFlight)
	}
	return DefaultParityLongInFlight
}

// parityLongSlot is fn for a computation under NodeParityBudget, bounded in how many such
// computations a pod may run past the request budget at once: when one reaches the request budget
// it takes a long slot (at most parityLongLimit per pod) for the rest of its run, and with none free
// it is cancelled and ends as the `deadline` fallback, exactly as without NodeTimeoutParity. So the
// serve slots (MaxInFlight) a slow-statement burst can hold past the request budget are bounded, and
// the other routes keep the rest.
func (s *Server) parityLongSlot(endpoint string, fn func(context.Context, *http.Request) (*computed, error)) func(context.Context, *http.Request) (*computed, error) {
	return func(ctx context.Context, r *http.Request) (*computed, error) {
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		var mu sync.Mutex
		held, refused, done := false, false, false
		t := time.AfterFunc(s.budget(), func() {
			mu.Lock()
			defer mu.Unlock()
			if done {
				return
			}
			if s.acquireParityLong() {
				held = true
				return
			}
			refused = true
			cancel()
		})
		// finish stops the timer and gives the slot back; deferred too, so a panic in fn (recovered
		// further up, in within) does the same.
		finish := func() bool {
			t.Stop()
			mu.Lock()
			defer mu.Unlock()
			done = true
			if held {
				held = false
				s.parityLongInFlight.Add(-1)
			}
			return refused
		}
		defer finish() // a second call does nothing
		c, err := fn(ctx, r)
		if finish() {
			c.release()
			s.Metrics.ParityLongRefused.WithLabelValues(endpoint).Inc()
			return nil, fallback.Safef("deadline", "budget %v, parity long slots full", s.budget())
		}
		return c, err
	}
}

func (s *Server) acquireParityLong() bool {
	limit := s.parityLongLimit()
	for {
		n := s.parityLongInFlight.Load()
		if n >= limit {
			return false
		}
		if s.parityLongInFlight.CompareAndSwap(n, n+1) {
			return true
		}
	}
}

func (s *Server) budget() time.Duration {
	if s.RequestBudget > 0 {
		return s.RequestBudget
	}
	return DefaultRequestBudget
}

// serveBudget is the budget of a public computation on endpoint: NodeParityBudget (never below the
// request budget) for image.getInfinite and model.getAll under NodeTimeoutParity, and for the
// `/api/v1/models` list and `/api/v1/images` under V1NodeTimeoutParity; the request budget otherwise.
// The shadow and the Go-first probe always run under the request budget.
func (s *Server) serveBudget(endpoint string) time.Duration {
	switch {
	case s.NodeTimeoutParity && (endpoint == EndpointInfinite || endpoint == EndpointModelGetAll),
		s.V1NodeTimeoutParity && (endpoint == EndpointV1Models || endpoint == EndpointV1Images):
		return max(s.budget(), NodeParityBudget)
	}
	return s.budget()
}

// background is the parent context of every shadow sample; Close cancels it.
func (s *Server) background() context.Context {
	s.bgOnce.Do(func() { s.bg, s.stopBG = context.WithCancel(context.Background()) })
	return s.bg
}

// Close stops the shadow path for shutdown: new samples are dropped, the running ones are cancelled,
// and Close waits for them to return (each releases its queue slot) or for ctx to end. Call it before
// closing the stores the samples read.
func (s *Server) Close(ctx context.Context) error {
	s.shadowMu.Lock()
	s.closing = true
	s.shadowMu.Unlock()
	s.background()
	s.stopBG()
	done := make(chan struct{})
	go func() {
		s.shadows.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// panicked records a recovered panic: the counter and one log line with the stack.
func (s *Server) panicked(where string, value any, stack []byte) {
	s.Metrics.Panics.WithLabelValues(where).Inc()
	s.Log.Error("recovered panic", "where", where, "panic", value, "stack", string(stack))
}

// computeWithin runs fn under the request budget. Whatever fn returns, the answer is all or nothing:
// past a deadline — the budget's, or an earlier one parent carries (a shadow sample's own bound) —
// even when fn returned a value (e.g. after a store read failed open on the expired context), it is
// the `deadline` fallback; once parent was cancelled (the client left, or shutdown) it is the
// `canceled` fallback; a panic anywhere in the computation, its errgroup workers included, is counted
// under where and is the `panic` fallback.
func (s *Server) computeWithin(parent context.Context, r *http.Request, where string, fn func(context.Context, *http.Request) (*computed, error)) (*computed, error) {
	return s.computeWithinBudget(parent, r, where, s.budget(), fn)
}

// computeWithinBudget is computeWithin under budget instead of the request budget.
func (s *Server) computeWithinBudget(parent context.Context, r *http.Request, where string, budget time.Duration, fn func(context.Context, *http.Request) (*computed, error)) (*computed, error) {
	var c *computed
	err := s.withinBudget(parent, where, budget, func(ctx context.Context) (err error) {
		c, err = fn(ctx, r)
		return err
	})
	if err != nil {
		c.release()
		return nil, err
	}
	return c, nil
}

// within is computeWithin for any computation (the Go-first probe's too): fn under the request
// budget, its panic, cancellation and deadline turned into the same fallbacks. An error from within
// means whatever fn produced must be discarded.
func (s *Server) within(parent context.Context, where string, fn func(context.Context) error) error {
	return s.withinBudget(parent, where, s.budget(), fn)
}

// withinBudget is within under budget instead of the request budget.
func (s *Server) withinBudget(parent context.Context, where string, budget time.Duration, fn func(context.Context) error) error {
	// One write-back budget for the whole computation: its cache writes, however many caches it
	// fills in sequence, wait at most one hydrate write bound in total (hydrate.WithWriteBudget).
	ctx, cancel := context.WithTimeout(hydrate.WithWriteBudget(parent), budget)
	defer cancel()
	_, err := safe.Call(func() (struct{}, error) { return struct{}{}, fn(ctx) })
	var pe *safe.PanicError
	if errors.As(err, &pe) {
		s.panicked(where, pe.Value, pe.Stack)
		return fallback.New("panic")
	}
	if errors.Is(parent.Err(), context.Canceled) {
		return fallback.New("canceled")
	}
	if ctx.Err() != nil {
		return fallback.Safef("deadline", "budget %v", budget)
	}
	return err
}

// ServeHTTP is the public route of the gallery procedure (Procedure).
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	fn := s.compute
	if s.computeFn != nil {
		fn = s.computeFn
	}
	if s.AsPostsMetricsFullWait {
		inner := fn
		fn = func(ctx context.Context, r *http.Request) (*computed, error) {
			return inner(hydrate.WithMetricsFullWait(ctx), r)
		}
	}
	if s.AsPostsHydrateEmptyRetry {
		inner := fn
		fn = func(ctx context.Context, r *http.Request) (*computed, error) {
			return inner(feed.WithHydrateRetry(ctx, s.countHydrateRetry), r)
		}
	}
	s.serve(w, r, EndpointAsPosts, Procedure, nil, fn)
}

// countHydrateRetry counts one gallery empty-hydrate retry's outcome.
func (s *Server) countHydrateRetry(outcome string) {
	if s.Metrics != nil {
		s.Metrics.HydrateRetry.WithLabelValues(EndpointAsPosts, outcome).Inc()
	}
}

// errModelGetAllOff is the `model-getall-off` fallback: the public model.getAll route with
// ServeModelGetAll off.
var errModelGetAllOff = fallback.New("model-getall-off")

// ServeModelGetAllHTTP is the public route of `model.getAll`. With ServeModelGetAll off (the default)
// every request is the `model-getall-off` fallback: nothing is computed and no serve slot is taken,
// the request is proxied to the Node app as it came.
func (s *Server) ServeModelGetAllHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeModelGetAll {
		off = errModelGetAllOff
	}
	fn := s.computeModelGetAll
	if s.computeModelsFn != nil {
		fn = s.computeModelsFn
	}
	s.serve(w, r, EndpointModelGetAll, ProcedureModelGetAll, off, fn)
}

// errInfiniteOff is the `infinite-off` fallback: the public image.getInfinite route with
// ServeInfinite off.
var errInfiniteOff = fallback.New("infinite-off")

// ServeInfiniteHTTP is the public route of `image.getInfinite`. With ServeInfinite off (the default)
// every request is the `infinite-off` fallback: nothing is computed and no serve slot is taken, the
// request is proxied to the Node app as it came.
func (s *Server) ServeInfiniteHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeInfinite {
		off = errInfiniteOff
	}
	fn := s.computeInfinite
	if s.computeInfiniteFn != nil {
		fn = s.computeInfiniteFn
	}
	if s.InfiniteServeBatch {
		// A batch of one call is computed as that call (unbatched), the batch kept on the context for
		// its own answer and its hand-back. A devalue-capable caller's batch keeps the hand-back: the
		// app's batch write format for it is not measured.
		if input, ok := batchOfOneInput(r); ok && (!s.WriteDevalue || !trpc.CanDecodeDevalueResponse(r.Header)) {
			// No feed retry here: a failed feed call is handed back (the app calls the feed again), never
			// answered with the 503 the retry stands in for.
			s.serve(w, unbatched(r, input), EndpointInfinite, ProcedureInfinite, off, fn)
			return
		}
	}
	// NodeTimeoutParity: one feed call with the client's whole timeout (the computation runs under
	// NodeParityBudget, so the request's budget never cuts it short), and a failed call the app answers
	// with its 503 is that 503 here, as serveFromFeed answers it: the app's procedure never calls the
	// feed a second time, so no retry is made here either, whole or short.
	if s.AnswerInfiniteFeedUnavailable && !s.NodeTimeoutParity {
		// The 503 answered here takes away the app's own feed call after a hand-back, so the second call
		// is made here instead (feed.WithFeedRetry). Off, the hand-back makes it: no retry here.
		ctx := feed.WithFeedRetry(r.Context(), s.countFeedRetry)
		if s.AnswerInfiniteFeedUnavailableNoTime {
			// Less than one whole call left: a short second call with the time left, then the
			// hand-back as before if it fails too (feed.WithShortRetry). Off, handed back at once.
			ctx = feed.WithShortRetry(ctx)
		}
		r = r.WithContext(ctx)
	}
	if s.OAuthAudit != nil && off == nil {
		// FEED_GO_INFINITE_OAUTH_AUDIT_WRITE: a pending audit row the viewer step fills for an admitted
		// OAuth client's key, written once the answer is (oauth_audit.go). Not on a batch of one above,
		// whose call keeps the hand-back.
		ctx, a := withOAuthAudit(r.Context())
		sw := &statusWriter{ResponseWriter: w}
		s.serve(sw, r.WithContext(ctx), EndpointInfinite, ProcedureInfinite, off, fn)
		s.writeOAuthAudit(ctx, a, sw, EndpointInfinite, ProcedureInfinite)
		return
	}
	s.serve(w, r, EndpointInfinite, ProcedureInfinite, off, fn)
}

// bearerOrigin is fn for a request whose Origin the app would refuse unless its API key resolves to a
// session: the key is resolved first (inside the serve slot and the budget), the answer kept on the
// context for fn's own Resolve, and anything but an API-key viewer is the `origin` fallback. A key that
// is not a full-scope personal key (`bearer-scoped-key`) still stands for a session, so the app admits
// the Origin (isBearerAuth); on image.getInfinite with infiniteCredentialPaths, on model.getAll with
// GetAllServeCredential and on image.getGenerationData with GenerationDataServeAPIKey (keyScopePaths),
// fn runs with that answer kept and keyScopeViewer decides it there, as on an allowed Origin; otherwise
// on image.getInfinite it is handed back naming this path (`origin`), and on every other endpoint it is
// handed back unchanged.
func (s *Server) bearerOrigin(endpoint string, fn func(context.Context, *http.Request) (*computed, error)) func(context.Context, *http.Request) (*computed, error) {
	return func(ctx context.Context, r *http.Request) (*computed, error) {
		user, err := s.keyResolve(ctx, r, endpoint)
		if s.signedOutUnknownKey(endpoint, err) {
			// No session (FEED_GO_GETALL_ANSWER_UNKNOWN_KEY, FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY): not
			// isBearerAuth, so the app refuses the Origin, as for a key that resolved to none below.
			fb := fallback.Safef("origin", "%s", "bearer-unknown-key")
			if originRefusedCertain(s.AllowedOrigins, r, false) {
				return nil, originMalformed(fb)
			}
			return nil, fb
		}
		if err != nil {
			if _, scoped := auth.ScopedKeyOf(err); scoped {
				switch {
				case s.keyScopePaths(endpoint):
					return fn(withRefusedOriginKey(auth.WithResolved(ctx, nil, err)), r)
				case endpoint == EndpointInfinite:
					return nil, fallback.Safef("bearer-scoped-key", "%s", "origin")
				}
			}
			return nil, err
		}
		if user == nil || !user.APIKey {
			// resolveBearer answers no session or an API-key one, so `!user.APIKey` is defensive. A key
			// that resolved to no session is not isBearerAuth: the app refuses the origin (401).
			fb := fallback.Safef("origin", "%s", "bearer-no-session")
			if originRefusedCertain(s.AllowedOrigins, r, false) {
				return nil, originMalformed(fb)
			}
			return nil, fb
		}
		return fn(auth.WithResolved(ctx, user, nil), r)
	}
}

// ServedByHeader is on every answer a public tRPC route writes or proxies, naming who produced it:
// ServedByGo when this service computed (or refused) it, ServedByNode when it was handed to the Node
// app. A client comparing this route with the Node route reads it, so a fallback answer (Node's own
// bytes) is never counted as Go matching Node.
const (
	ServedByHeader = "X-Feed-Go-Served"
	ServedByGo     = "go"
	ServedByNode   = "node"
)

// serve is a public route: off (non-nil) is the fallback answered before anything else; then the API
// request policy, the origin check, and fn inside a serve slot. An answer is written here; any
// fallback is proxied to the Node app. The serve slots (MaxInFlight) are shared by every public route.
func (s *Server) serve(w http.ResponseWriter, r *http.Request, endpoint, procedure string, off error, fn func(context.Context, *http.Request) (*computed, error)) {
	withProfileLabels(r.Context(), endpoint, "serve", func(ctx context.Context) {
		s.serveLabelled(w, r.WithContext(ctx), endpoint, procedure, off, fn)
	})
}

// serveLabelled is serve under the request's profile labels (withProfileLabels).
func (s *Server) serveLabelled(w http.ResponseWriter, r *http.Request, endpoint, procedure string, off error, fn func(context.Context, *http.Request) (*computed, error)) {
	start := time.Now()
	// The request's span (tracing on only): the compute, its store spans and the proxy hop are its
	// children, and the duration exemplar is its trace id.
	ctx, span := s.startSpan(r.Context(), r.Header, "serve", endpoint)
	defer span.End()
	if s.Tracer != nil {
		r = r.WithContext(ctx)
	}
	if s.WriteDevalue && trpc.CanDecodeDevalueResponse(r.Header) {
		// runWithResponseWriteFormat: the answer may be devalue (encode decides, after the cache policy).
		r = r.WithContext(trpc.WithDevalueWrite(r.Context()))
	}
	// The eval capture reads the viewer the compute resolves (nil with the capture off: r unchanged).
	var viewer *viewerObs
	if s.EvalCapture.on() {
		var vctx context.Context
		vctx, viewer = s.observeViewer(r.Context())
		r = r.WithContext(vctx)
	}
	var (
		c   *computed
		err error
	)
	if off != nil {
		err = off
	} else if r, err = s.trpcRequestPolicy(r); err == nil {
		c, err = s.decideAdmitted(r, endpoint, fn)
	}
	if err == nil {
		// An answer that loaded no row is `served_empty`, as in the shadow path, so the per-served-call
		// figures cover only answers that did the work.
		served := "served"
		if c.trivial {
			served = "served_empty"
		}
		w.Header().Set(ServedByHeader, ServedByGo)
		if batchOriginal(r.Context()) != nil {
			writeBatchOfOne(w, c.payload) // FEED_GO_INFINITE_SERVE_BATCH: the app's batch answer
		} else {
			trpc.WriteResult(w, c.payload, c.ttl)
		}
		s.noteWriteFormat(ctx, endpoint, c)
		// The serve-side parity sample (off by default) copies what it compares before the release;
		// its replay starts only after the answer is written and never touches w.
		replay := s.sampleParity(r, endpoint, c, viewer)
		c.release() // WriteResult has sent payload and keeps no reference
		setOutcome(span, served)
		s.Metrics.Requests.WithLabelValues(endpoint, "serve", served).Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "serve", served), time.Since(start).Seconds())
		s.startParity(replay)                          //nolint:contextcheck // the replay runs after the answer, on the server's background context (Close cancels it): it must outlive the request
		s.sampleServeCapture(r, endpoint, viewer, nil) //nolint:contextcheck // the capture finishes after the answer, on the server's background context
		return
	}
	// A batch (FEED_GO_INFINITE_SERVE_BATCH) gets no fixed answer (each is an unbatched envelope): it is
	// handed back as it came, under its own reason.
	if batchOriginal(r.Context()) == nil {
		if s.answerRegionBlocked(ctx, span, start, w, endpoint, err) {
			return
		}
		// r, not ctx, carries the devalue mark (set above, after the span).
		if s.answerFeedUnavailable(ctx, span, start, w, endpoint, procedure, trpc.DevalueWrite(r.Context(), nil), err) {
			return
		}
		if s.answerTRPCFixed(ctx, span, start, w, endpoint, procedure, trpc.DevalueWrite(r.Context(), nil), err) {
			return
		}
	}
	if !s.serveFallback(ctx, span, start, endpoint, err) {
		return
	}
	if s.Fallback == nil && !s.EvalMode {
		w.Header().Set(ServedByHeader, ServedByGo)
		trpc.WriteError(w, procedure, &trpc.Error{Code: "INTERNAL_SERVER_ERROR", HTTPStatus: 503, Message: "unavailable"})
		return
	}
	// The original request (and its context): the budget bounded only this service's own compute. A
	// batch is handed back as it came (asReceived).
	s.handBack(s.Fallback, w, asReceived(r), endpoint, err)
	s.sampleServeCapture(r, endpoint, viewer, err) //nolint:contextcheck // the capture finishes after the answer, on the server's background context
}

// decideServe is serve's decision for r, writing nothing: off (non-nil) is the fallback answered
// before anything else; then the API request policy, and decideAdmitted. A tRPC batch (trpc_batch.go)
// decides each of its calls with it, as that call's own route would (serveLabelled runs the same two
// steps itself, keeping the request the policy returns).
func (s *Server) decideServe(r *http.Request, endpoint string, off error, fn func(context.Context, *http.Request) (*computed, error)) (*computed, error) {
	if off != nil {
		return nil, off
	}
	r, err := s.trpcRequestPolicy(r)
	if err != nil {
		return nil, err
	}
	return s.decideAdmitted(r, endpoint, fn)
}

// decideAdmitted is serve's decision for r after the request policy: the origin check, and fn inside a
// serve slot. It returns the answer or the fallback (or compute error).
func (s *Server) decideAdmitted(r *http.Request, endpoint string, fn func(context.Context, *http.Request) (*computed, error)) (*computed, error) {
	switch {
	case AcceptableOrigin(r, s.AllowedOrigins, s.PreviewOriginSuffixes):
		return s.computeServe(r, endpoint, fn)
	case s.Resolver != nil && s.Resolver.APIKeys != nil && auth.CarriesBearer(r):
		// createContext accepts any origin for a request whose API key resolved to a session
		// (isBearerAuth); a key that resolves to none is held to the origin like a cookie caller.
		return s.computeServe(r, endpoint, s.bearerOrigin(endpoint, fn))
	default:
		// The app's answer differs by environment and credential (non-production and bearer callers
		// are accepted, a cookie caller in production is refused): decided here only for a request
		// carrying no credential, whose answer in production is the app's 401 (errOriginFor), written
		// with TRPCAnswerOrigin on.
		return nil, s.errOriginFor(r)
	}
}

// HandbackStatus and HandbackReasonHeader are eval mode's hand-back stub (EvalMode): a request a
// public route would proxy to the Node app is answered with HandbackStatus, an empty body, and the
// fallback reason in HandbackReasonHeader (fallback.Reason; HandbackReasonError for a compute error,
// which has none). 599 is outside every status the app or this service answers, so a replay can never
// mistake the stub for an answer.
const (
	HandbackStatus       = 599
	HandbackReasonHeader = "X-Feed-Go-Handback-Reason"
	HandbackReasonError  = "error"
)

// handBack hands a public request this service did not answer (err: the fallback, or the compute
// error) to upstream, the route's Node app. Every public route's hand-back goes through it, so eval
// mode's stub and the hand-back-off answer cover them all: with EvalMode the stub is written and
// upstream is never called (it may be nil); with the route's hand-back off, or the request carrying
// NoHandbackHeader (handBackOff), the explicit 503 is written instead and upstream is never called
// either (writeHandBackOff). Otherwise ServedByHeader says the Node app answered (set before the proxy
// copies the app's headers in, so it is on the proxy's own 502 too) and the request is proxied.
func (s *Server) handBack(upstream http.Handler, w http.ResponseWriter, r *http.Request, endpoint string, err error) {
	reason := fallback.Reason(err)
	if reason == "" {
		reason = HandbackReasonError
	}
	off := s.handBackOff(r, endpoint) && !nodeOwnedReason(r, endpoint, reason)
	// A call refused by the caller rate limit is answered here with the app's own refusal (caller_limit.go).
	if s.writeCallerLimited(w, r, off) {
		return
	}
	if s.EvalMode {
		w.Header().Set(ServedByHeader, ServedByNode)
		w.Header().Set(HandbackReasonHeader, reason)
		w.WriteHeader(HandbackStatus)
		return
	}
	if off {
		writeHandBackOff(w, r, endpoint, reason)
		return
	}
	w.Header().Set(ServedByHeader, ServedByNode)
	if privateHandBackEndpoints[endpoint] {
		w = &privateCacheWriter{ResponseWriter: w}
	}
	// The app answers it, and counts a failed API key itself (key_throttle.go).
	auth.MarkHandedBack(r.Context())
	// The app counts it against the caller rate limit itself: what this service counted is taken back.
	callerRequestOf(r.Context()).handedBack(r.Context())
	s.proxyVia(upstream, w, r, endpoint)
}

// serveFallback records a public request that was not answered here (err, a fallback or an error)
// and reports whether it is to be proxied: not when the client has gone (`canceled`), as nobody would
// read the answer and proxying would only make the Node app compute one. Every public route's
// fallback goes through it.
func (s *Server) serveFallback(ctx context.Context, span trace.Span, start time.Time, endpoint string, err error) bool {
	outcome := "fallback"
	reason := fallback.Reason(err)
	if reason == "" {
		outcome, reason = "error", "error"
		s.noteError(ctx, slog.LevelError, "feed compute failed; falling back", "serve", endpoint, err)
	} else {
		s.noteFallback(ctx, "serve", endpoint, err)
	}
	setOutcome(span, outcome)
	s.Metrics.Requests.WithLabelValues(endpoint, "serve", outcome).Inc()
	s.Metrics.Fallbacks.WithLabelValues(endpoint, "serve", reason).Inc()
	tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "serve", outcome), time.Since(start).Seconds())
	return reason != "canceled"
}

// ShadowRequest is what the Node app posts after it has answered a sampled request.
type ShadowRequest struct {
	// Input is the raw `input` query parameter Node received (tRPC), or the request's raw query string
	// without the `?` (REST).
	Input string `json:"input"`
	// Path is the REST request's path (nextPage is built from it); unused for tRPC.
	Path string `json:"path,omitempty"`
	// Headers are the request headers the answer depends on: cookie, host, cf-ipcountry,
	// cf-region-code, x-isuk, authorization (presence only matters), x-civitai-verified-bot.
	Headers map[string]string `json:"headers"`
	// Node is Node's response: the superjson envelope (`{json, meta}`) for tRPC, the JSON body for REST.
	Node json.RawMessage `json:"node"`
	// ResponseHeaders are Node's response headers of shadow.ComparedHeaders, lowercased, Set-Cookie as
	// `present` (nil = a sampler that predates them: not compared).
	ResponseHeaders map[string]string `json:"responseHeaders,omitempty"`
	// ResponseHeaderSet names the list ResponseHeaders was picked from: ResponseHeaderSetREST for a REST
	// sample (shadow.RESTComparedHeaders), "" for shadow.ComparedHeaders (a tRPC sample, or a REST one
	// from a sampler that predates the REST list).
	ResponseHeaderSet string `json:"responseHeaderSet,omitempty"`
	// Upstream is a site-search sample's search-backend response, as Node received it (its 200 body):
	// the shadow reshapes it rather than asking the backend again (DESIGN.md §18.4).
	Upstream json.RawMessage `json:"upstream,omitempty"`
	// SampleRate is the effective rate the Node sampler took this sample at: its configured rate times
	// the share of selected requests its per-second bucket and in-flight cap admitted for the endpoint
	// over a recent window (0: not sent, an older sampler). Read only for the eval capture's weight;
	// a value outside (0, 1] is ignored (sampleRateOr).
	SampleRate float64 `json:"sampleRate,omitempty"`
	// CorpusOnly marks a corpus-only sample (FEED_GO_SHADOW_CORPUS_ONLY_RATE, DESIGN.md §19.6 T4): a
	// credentialed request Node took the credential out of, sent for the eval capture only. It is never
	// computed or compared, carries no Node answer, and is refused if it still carries a credential
	// (captureCorpusOnly).
	CorpusOnly bool `json:"corpusOnly,omitempty"`
	// Credential is a corpus-only sample's credential class: evalcorpus.CredentialHeader or
	// evalcorpus.CredentialQuery, exactly (anything else is refused).
	Credential string `json:"credential,omitempty"`
	// Source is where the Node app took the sample: ShadowSourceSSR for a page prefetch its
	// getServerSideProps answered (counted in the feed_go_ssr_shadow_* families); anything else,
	// absent included, is the /api/trpc sampler's (the feed_go_shadow_* families, as before).
	Source string `json:"source,omitempty"`
}

// ShadowSourceSSR is ShadowRequest.Source for a page-prefetch sample.
const ShadowSourceSSR = "ssr"

// shadowSink is where a shadow sample's comparison is counted, by its Source (read only from the
// allow-list: ShadowSourceSSR, else the /api/trpc sampler's).
func (s *Server) shadowSink(req ShadowRequest) compareSink {
	if req.Source == ShadowSourceSSR {
		return compareSink{source: SourceSSRShadow, results: s.Metrics.SSRShadowResults, diffs: s.Metrics.SSRShadowDiffs,
			response: s.Metrics.SSRShadowResponse, viewer: s.Metrics.SSRShadowViewer}
	}
	return compareSink{source: SourceShadow, results: s.Metrics.ShadowResults, diffs: s.Metrics.ShadowDiffs,
		response: s.Metrics.ShadowResponse, viewer: s.Metrics.ShadowViewer}
}

// ResponseHeaderSetREST marks a sample whose ResponseHeaders are shadow.RESTComparedHeaders.
const ResponseHeaderSetREST = "rest"

// maxShadowBody bounds a shadow request body (a response page can be large).
const maxShadowBody = 32 << 20

// ShadowHandler is the internal compare endpoint for the tRPC procedure.
func (s *Server) ShadowHandler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointAsPosts) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// ShadowInfiniteHandler is the internal compare endpoint for the tRPC procedure `image.getInfinite`.
func (s *Server) ShadowInfiniteHandler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointInfinite) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// ShadowModelGetAllHandler is the internal compare endpoint for the tRPC procedure `model.getAll`.
func (s *Server) ShadowModelGetAllHandler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointModelGetAll) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// ShadowV1Handler is the internal compare endpoint for REST `GET /api/v1/images`.
func (s *Server) ShadowV1Handler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointV1Images) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// shadowHandler answers 202 at once and compares in the background; a full queue drops the sample.
// Every endpoint shares one queue, so the solo-phase CPU method (DESIGN.md §10.1) sees every sample.
func (s *Server) shadowHandler(w http.ResponseWriter, r *http.Request, endpoint string) {
	withProfileLabels(r.Context(), endpoint, "shadow", func(ctx context.Context) {
		s.shadowHandlerLabelled(w, r.WithContext(ctx), endpoint) //nolint:contextcheck // the background work runs on the server's background context after the 202 is written: it must outlive the request
	})
}

// shadowHandlerLabelled is shadowHandler under the sample's profile labels (withProfileLabels); its
// background goroutine runs the comparison under them too.
func (s *Server) shadowHandlerLabelled(w http.ResponseWriter, r *http.Request, endpoint string) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	// The sample's span: an independent root (the Node samplers send no traceparent; an inbound one is honoured). It ends
	// with the comparison (in the goroutine below), or here when the sample is not taken.
	spanCtx, span := s.startSpan(r.Context(), r.Header, "shadow", endpoint)
	spanHandedOff := false
	defer func() {
		if !spanHandedOff {
			span.End()
		}
	}()
	// Register with the shutdown wait first: once Close has begun, a sample is dropped, and every
	// sample Close does not see starting here cannot start at all.
	s.shadowMu.Lock()
	if s.closing {
		s.shadowMu.Unlock()
		setOutcome(span, "dropped")
		s.Metrics.ShadowDropped.WithLabelValues(endpoint).Inc()
		w.WriteHeader(http.StatusAccepted)
		return
	}
	s.shadows.Add(1)
	s.shadowMu.Unlock()
	started := false
	defer func() {
		if !started {
			s.shadows.Done()
		}
	}()
	// Take a queue slot BEFORE reading the body: a full queue drops the sample without buffering up to
	// maxShadowBody for it, so concurrent callers cannot hold more bodies than there are workers.
	select {
	case s.ShadowQueue <- struct{}{}:
	default:
		setOutcome(span, "dropped")
		s.Metrics.ShadowDropped.WithLabelValues(endpoint).Inc()
		w.WriteHeader(http.StatusAccepted)
		return
	}
	s.shadowStarts.Add(1)
	decode := s.startPhase()
	body, err := io.ReadAll(io.LimitReader(r.Body, maxShadowBody))
	if err != nil {
		s.endPhase(spanCtx, decode, endpoint, "decode", "bad_request")
		<-s.ShadowQueue
		setOutcome(span, "bad_request")
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	var req ShadowRequest
	err = json.Unmarshal(body, &req)
	if err == nil && req.CorpusOnly {
		// Capture-only: never computed or compared, so no shadow result is counted. Done here rather
		// than on a goroutine: the viewer is not resolved (a corpus-only request carries no cookie
		// and no credential, so it is signed out) and Record only strips, signs and queues, so it
		// costs no I/O. It holds the queue slot (released by defer) and the shutdown registration
		// (s.shadows, released by this handler's defer) until it returns; a panic is recovered and
		// counted as the sample goroutine's is, and answered 500.
		s.endPhase(spanCtx, decode, endpoint, "decode", "ok")
		code := http.StatusInternalServerError
		func() {
			defer func() { <-s.ShadowQueue }()
			defer func() {
				if p := recover(); p != nil {
					s.panicked("eval-capture", p, debug.Stack())
				}
			}()
			code = s.captureCorpusOnly(spanCtx, endpoint, req)
		}()
		setOutcome(span, "corpus_only")
		w.WriteHeader(code)
		return
	}
	if err != nil || len(req.Node) == 0 {
		s.endPhase(spanCtx, decode, endpoint, "decode", "bad_request")
		<-s.ShadowQueue
		setOutcome(span, "bad_request")
		s.Metrics.ShadowResults.WithLabelValues(endpoint, "bad_request").Inc()
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	s.endPhase(spanCtx, decode, endpoint, "decode", "ok")
	w.WriteHeader(http.StatusAccepted)
	started = true
	spanHandedOff = true
	go func() { //nolint:contextcheck // runs after the 202 on the server's background context (Close cancels it): it must outlive the request
		// Deferred in this order so they run in reverse: recover first (a panic in compare or
		// classify is counted, never fatal), then the queue slot is released, then shutdown is told,
		// and the span ends before all of them.
		defer s.shadows.Done()
		defer func() { <-s.ShadowQueue }()
		defer func() {
			if p := recover(); p != nil {
				s.panicked("shadow", p, debug.Stack())
			}
		}()
		defer span.End()
		// Marked as shadow: its feed-service calls carry the shadow headers (feedsvc.WithShadow).
		ctx, cancel := context.WithTimeout(feedsvc.WithShadow(s.background()), shadowSampleTimeout)
		defer cancel()
		if s.Tracer != nil {
			ctx = trace.ContextWithSpan(ctx, span)
		}
		withProfileLabels(ctx, endpoint, "shadow", func(ctx context.Context) { s.compare(ctx, endpoint, req) })
	}()
}

// SyntheticRequest rebuilds the public request a shadow sample describes.
func SyntheticRequest(ctx context.Context, req ShadowRequest) (*http.Request, error) {
	return syntheticTRPCRequest(ctx, req, Procedure)
}

// SyntheticInfiniteRequest rebuilds the `image.getInfinite` request an infinite sample describes.
func SyntheticInfiniteRequest(ctx context.Context, req ShadowRequest) (*http.Request, error) {
	return syntheticTRPCRequest(ctx, req, ProcedureInfinite)
}

// SyntheticModelGetAllRequest rebuilds the `model.getAll` request a model-getall sample describes.
func SyntheticModelGetAllRequest(ctx context.Context, req ShadowRequest) (*http.Request, error) {
	return syntheticTRPCRequest(ctx, req, ProcedureModelGetAll)
}

// The synthetic requests carry the sampler's credential placeholder, never a key: their context is
// marked so an API credential stays the `bearer-token` fallback (auth.WithRedactedCredentials). It is
// also marked as a sample (withSampled): its verified-crawler header is the app's own decision.
func syntheticTRPCRequest(ctx context.Context, req ShadowRequest, procedure string) (*http.Request, error) {
	u := &url.URL{Path: "/api/trpc/" + procedure, RawQuery: url.Values{"input": {req.Input}}.Encode()}
	r, err := http.NewRequestWithContext(withSampled(auth.WithRedactedCredentials(ctx)), http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	for k, v := range req.Headers {
		r.Header.Set(k, v)
	}
	if h := req.Headers["host"]; h != "" {
		r.Host = h
	}
	return r, nil
}

// SyntheticV1Request rebuilds the REST request a v1-images sample describes: its path and raw query
// string as Node received them, and the forwarded headers. It is marked as a sample (withSampled): its
// verified-crawler header is the app's own decision, which the response headers read
// (v1ImagesCompute), as on the model routes. A credential description (SampleCredentialHeader, the
// Node sampler's FEED_GO_SHADOW_V1_IMAGES_CREDENTIALS) goes on its context, not its headers, where
// only auth.Resolver.ImagesCredential reads it (V1ImagesBearerAuth).
func SyntheticV1Request(ctx context.Context, req ShadowRequest) (*http.Request, error) {
	ctx = withSampled(auth.WithRedactedCredentials(ctx))
	if v, ok := req.Headers[SampleCredentialHeader]; ok {
		ctx = auth.WithSampleCredential(ctx, v)
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, V1ImagesPath, nil)
	if err != nil {
		return nil, err
	}
	path := req.Path
	if path == "" {
		path = V1ImagesPath
	}
	r.URL = &url.URL{Path: path, RawQuery: req.Input}
	r.RequestURI = ""
	for k, v := range req.Headers {
		if k == SampleCredentialHeader {
			continue
		}
		r.Header.Set(k, v)
	}
	if h := req.Headers["host"]; h != "" {
		r.Host = h
	}
	return r, nil
}

func (s *Server) compare(ctx context.Context, endpoint string, req ShadowRequest) {
	build, computeFn := SyntheticRequest, s.compute
	if s.computeFn != nil {
		computeFn = s.computeFn
	}
	switch endpoint {
	case EndpointV1Images:
		// The public route's compute, with the headers it writes (v1ImagesCompute; computeV1Fn in tests).
		build, computeFn = SyntheticV1Request, s.v1ImagesCompute(false)
	case EndpointInfinite:
		build, computeFn = SyntheticInfiniteRequest, s.computeInfinite
		if s.computeInfiniteFn != nil {
			computeFn = s.computeInfiniteFn
		}
	case EndpointModelGetAll:
		build, computeFn = SyntheticModelGetAllRequest, s.computeModelGetAll
		if s.computeModelsFn != nil {
			computeFn = s.computeModelsFn
		}
	}
	if b, c, ok := s.v1ModelsRoute(endpoint); ok {
		build, computeFn = b, c
	}
	if b, c, ok := s.associatedRoute(endpoint); ok {
		build, computeFn = b, c
	}
	// How the two answers are compared: the one selection the parity replay and the eval harness make
	// too (CompareSelection).
	sel := CompareSelection(endpoint)
	span := trace.SpanFromContext(ctx)
	// The sample's credential is the sampler's placeholder, never a key: the compute's Resolve reads
	// the marker off this context (auth.WithRedactedCredentials).
	ctx = auth.WithRedactedCredentials(ctx)
	// The eval capture reads the viewer the compute resolves (nil observer with the capture off).
	ctx, viewer := s.observeViewer(ctx)
	sink := s.shadowSink(req)
	r, err := build(ctx, req)
	if err != nil {
		setOutcome(span, "bad_request")
		sink.results.WithLabelValues(endpoint, "bad_request").Inc()
		return
	}
	start := time.Now()
	phase := s.startPhase()
	c, err := s.computeWithin(ctx, r, "shadow", computeFn)
	if err != nil {
		if reason := fallback.Reason(err); reason != "" {
			s.endPhase(ctx, phase, endpoint, "compute", "fallback")
			s.Metrics.Requests.WithLabelValues(endpoint, "shadow", "fallback").Inc()
			s.Metrics.Fallbacks.WithLabelValues(endpoint, "shadow", reason).Inc()
			// A compute cut by the budget is its own result, not `unsupported`: the match-rate
			// denominator leaves both out, and this keeps the budget's share visible (DESIGN.md §10).
			result := "unsupported"
			if reason == "deadline" {
				result = "deadline"
			}
			s.noteFallback(ctx, "shadow", endpoint, err)
			setOutcome(span, "fallback")
			if span.IsRecording() {
				span.SetAttributes(attrShadowResult.String(result))
			}
			sink.results.WithLabelValues(endpoint, result).Inc()
			tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "shadow", "fallback"), time.Since(start).Seconds())
			s.captureShadow(ctx, endpoint, req, r, viewer, compareOutcome{result: result, reason: reason})
			return
		}
		s.endPhase(ctx, phase, endpoint, "compute", "error")
		setOutcome(span, "error")
		s.Metrics.Requests.WithLabelValues(endpoint, "shadow", "error").Inc()
		sink.results.WithLabelValues(endpoint, "go_error").Inc()
		s.noteError(ctx, slog.LevelWarn, "shadow compute failed", "shadow", endpoint, err)
		s.captureShadow(ctx, endpoint, req, r, viewer, compareOutcome{result: "go_error"})
		return
	}
	// Released once the comparison and its classification (the last readers of payload) are done.
	defer c.release()
	served := "served"
	switch {
	case c.trivial:
		served = "served_empty"
	case c.cached:
		served = "served_cached"
	}
	s.endPhase(ctx, phase, endpoint, "compute", served)
	setOutcome(span, served)
	s.Metrics.Requests.WithLabelValues(endpoint, "shadow", served).Inc()
	tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "shadow", served), time.Since(start).Seconds())
	phase = s.startPhase()
	// The phase ends once compared, before the result is counted (a reader of the result then sees
	// the phase).
	out := s.compareAnswer(ctx, sel, sink, c, req.Node, req.ResponseHeaders, req.ResponseHeaderSet,
		func(ok bool) {
			outcome := "ok"
			if !ok {
				outcome = "bad_request"
			}
			s.endPhase(ctx, phase, endpoint, "compare", outcome)
		})
	s.captureShadow(ctx, endpoint, req, r, viewer, out)
}

// compareOutcome is what one comparison found, for the eval capture: the body's result (a
// feed_go_shadow_compare_total result), the headers' (match | mismatch | uncompared), and the
// categories of every differing path (body and headers; no values). reason is a fallback's reason when
// there was no comparison.
type compareOutcome struct {
	result, header, reason string
	categories             []string
}

// compareSink is where one comparison is counted: the comparison families curried with its source
// (shadow: a Node sample; serve-parity: a replay of a served answer, serveparity.go), or the
// feed_go_ssr_shadow_* families (ssr-shadow: a page-prefetch sample). viewer is the per-viewer-class
// body family (nil: not counted per class, as for serve-parity).
type compareSink struct {
	source                   string
	results, diffs, response *prometheus.CounterVec
	viewer                   *prometheus.CounterVec
}

// compareAnswer compares Go's answer c with Node's (node; nodeHeaders, nil = not sent) by sel
// (CompareSelection of the endpoint) and counts the result, the differing categories and the header
// comparison into sink, and returns them. It is the one comparison both the shadow sample and the
// serve-side parity replay run. The two bodies that cannot be compared are result bad_request.
// compared (nil = none) runs once the comparison is done (ok false: bad_request), before the result
// is counted.
func (s *Server) compareAnswer(ctx context.Context, sel Selection, sink compareSink, c *computed, node []byte, nodeHeaders map[string]string, headerSet string,
	compared func(ok bool)) compareOutcome {
	endpoint := sel.Endpoint
	span := trace.SpanFromContext(ctx)
	report, err := sel.Compare(c.payload, node)
	if err != nil {
		if compared != nil {
			compared(false)
		}
		sink.results.WithLabelValues(endpoint, "bad_request").Inc()
		return compareOutcome{result: "bad_request"}
	}
	result := sel.Classify(report, c.payload, node)
	if c.trivial && result == "match" {
		// A trivial answer that differs is still counted as the diff it is (fields, membership, …).
		result = "match_empty"
	}
	if c.cached && result == "match" {
		result = "match_cached"
	}
	// The compared headers, a separate result from the body's: the body's match rate keeps its
	// meaning, and the response's is its own figure. The status is not compared (DESIGN.md §7).
	var respDiffs []shadow.Diff
	respResult := "uncompared"
	switch {
	case nodeHeaders == nil || (isRESTEndpoint(endpoint) && c.headers == nil):
		// A sampler that predates the field sends none; a model list sample with an `etag` query has
		// none computed (v1ModelsHeadersUnknown), nor an images sample whose body has no known
		// JSON.stringify text (v1ImagesCompute): nothing to compare.
		sink.response.WithLabelValues(endpoint, "uncompared").Inc()
	default:
		goHeaders := trpc.ResultHeaders(c.ttl)
		if sel.REST {
			// The REST routes: the headers the public route writes (v1models_serve.go, v1images_serve.go).
			goHeaders = v1models.HeaderMap(c.headers)
		}
		respDiffs = shadow.CompareResponseHeaders(goHeaders, nodeHeaders, sel.HeaderNames(headerSet))
		respResult = "match"
		if len(respDiffs) > 0 {
			respResult = "mismatch"
		}
		sink.response.WithLabelValues(endpoint, respResult).Inc()
		if c.viewerClass != "" && sink.source == SourceShadow && hasViewerResponseClass(endpoint) {
			// Who may cache the answer differs by viewer (signed out: the edge), so the headers'
			// result is read per class too.
			s.Metrics.ShadowResponseViewer.WithLabelValues(endpoint, c.viewerClass, respResult).Inc()
		}
	}
	if compared != nil {
		compared(true)
	}
	if span.IsRecording() {
		span.SetAttributes(attrShadowResult.String(result))
	}
	sink.results.WithLabelValues(endpoint, result).Inc()
	if c.viewerClass != "" && sink.viewer != nil {
		sink.viewer.WithLabelValues(endpoint, c.viewerClass, result).Inc()
	}
	diffs := make([]shadow.Diff, 0, len(report.Diffs)+len(respDiffs))
	diffs = append(diffs, report.Diffs...)
	diffs = append(diffs, respDiffs...)
	categories := make([]string, 0, len(diffs))
	for _, d := range diffs {
		sink.diffs.WithLabelValues(endpoint, d.Category, d.Kind).Inc()
		categories = append(categories, d.Category)
	}
	unexpected := 0
	for _, d := range respDiffs {
		if !expectedResponseDiff(d) {
			unexpected++
		}
	}
	if result != "match" || len(respDiffs) > 0 {
		// Paths only (no values): enough to find the field, and never user data in logs.
		paths := make([]string, 0, len(diffs))
		for _, d := range diffs {
			paths = append(paths, d.Kind+":"+d.Path)
		}
		// Info for a body difference or a header difference not yet explained; a known one is Debug,
		// so the log is not filled with differences already on the list (DESIGN.md §7).
		level := slog.LevelDebug
		if bodyDiffers(result) || unexpected > 0 {
			level = slog.LevelInfo
		}
		s.Log.Log(ctx, level, "shadow diff", traceAttrs(ctx, []any{"endpoint", endpoint, "source", sink.source, "result", result, "paths", paths,
			"truncated", report.Truncated})...)
	}
	return compareOutcome{result: result, header: respResult, categories: categories}
}

// isRESTEndpoint: the REST ports (v1-images, v1-models, v1-models-id, site-search).
func isRESTEndpoint(endpoint string) bool {
	switch endpoint {
	case EndpointV1Images, EndpointV1Models, EndpointV1ModelsID, EndpointV1ModelVersions, EndpointSearch:
		return true
	}
	return false
}

// bodyDiffers: the body's result is not one of the match results.
func bodyDiffers(result string) bool {
	switch result {
	case "match", "match_empty", "match_cached":
		return false
	}
	return true
}

// expectedResponseDiff reports whether a header difference is one DESIGN.md §7 lists: x-update-required
// only from Node (this service never tells a bundle to reload).
func expectedResponseDiff(d shadow.Diff) bool {
	return d.Category == "header:x-update-required" && d.Kind == "missing-in-go"
}
