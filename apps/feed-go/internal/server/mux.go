package server

import (
	"net/http"
	"net/http/pprof"

	"github.com/civitai/civitai/apps/feed-go/internal/heapdump"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// PublicMux is the public listener's routes: the gallery procedure, `model.getAll` — computed only
// with ServeModelGetAll (FEED_GO_SERVE_MODEL_GETALL), else every request there is proxied to the Node
// app (ServeModelGetAllHTTP) — and `image.getInfinite`, the same behind ServeInfinite
// (FEED_GO_SERVE_INFINITE; ServeInfiniteHTTP), and `homeBlock.getHomeBlock`, the same behind
// ServeHomeBlock (FEED_GO_SERVE_HOME_BLOCK; ServeHomeBlockHTTP), `model.getResourceSelect`, the same
// behind ServeResourceSelect (FEED_GO_RESOURCE_SELECT_SERVE; ServeResourceSelectHTTP), and
// `placement.getRemixGalleryCardSummaries`, the same behind ServeRemixCards
// (FEED_GO_REMIX_GALLERY_SERVE_CARDS; ServeRemixCardsHTTP), and `commentv3.getSection`, the same behind
// ServeCommentSection (FEED_GO_SERVE_COMMENT_SECTION; ServeCommentSectionHTTP), and `user.getCreator`,
// the same behind ServeUserCreator (FEED_GO_SERVE_USER_CREATOR; ServeUserCreatorHTTP), and
// `model.getActiveSales`, the same behind ServeActiveSales (FEED_GO_SERVE_ACTIVE_SALES; ServeActiveSalesHTTP),
// and `storyline.getForPosts`, the same behind ServeStorylinePosts (FEED_GO_SERVE_STORYLINE_POSTS;
// ServeStorylinePostsHTTP), and `placement.getStickerPlacementsAndCounts`, the same behind
// ServeStickerPlacements (FEED_GO_SERVE_STICKER_PLACEMENTS; ServeStickerPlacementsHTTP), and
// `tag.getVotableTags`, the same behind ServeVotableTags (FEED_GO_SERVE_VOTABLE_TAGS; ServeVotableTagsHTTP), and
// `user.getEngagedModelsByIds`, the same behind ServeEngagedModels (FEED_GO_SERVE_ENGAGED_MODELS;
// ServeEngagedModelsHTTP), and `modelVersion.donationGoal`, the same behind ServeDonationGoal
// (FEED_GO_SERVE_DONATION_GOAL; ServeDonationGoalHTTP), and `placement.getSpace`, the same behind
// ServePlacementSpace (FEED_GO_SERVE_PLACEMENT_SPACE; ServePlacementSpaceHTTP), and `user.checkNotifications`, the same behind
// ServeCheckNotifications (FEED_GO_SERVE_CHECK_NOTIFICATIONS; ServeCheckNotificationsHTTP), and `image.getGenerationData`, the same behind ServeGenerationData
// (FEED_GO_SERVE_GENERATION_DATA; ServeGenerationDataHTTP), and `model.getAssociatedResourcesCardData`,
// the same behind ServeAssociated (FEED_GO_SERVE_ASSOCIATED; ServeAssociatedHTTP), and the page-chrome
// `system.getLiveNow` and `system.getSiteStatus`, the same behind ServeLiveNow (FEED_GO_SERVE_LIVE_NOW;
// ServeLiveNowHTTP) and ServeSiteStatus (FEED_GO_SERVE_SITE_STATUS; ServeSiteStatusHTTP), and `bug.getLatest`,
// the same behind ServeBugLatest (FEED_GO_SERVE_BUG_LATEST; ServeBugLatestHTTP), the signed-in
// `chat.getUnreadCount` and `announcement.getDismissedAnnouncements`, the same behind ServeChatUnreadCount
// (FEED_GO_SERVE_CHAT_UNREAD_COUNT; ServeChatUnreadCountHTTP) and ServeDismissedAnnouncements
// (FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS; ServeDismissedAnnouncementsHTTP), and `cosmetic.getSticker`,
// the same behind ServeStickerCosmetics (FEED_GO_SERVE_STICKER_COSMETICS; ServeStickerCosmeticsHTTP), and
// `placement.getFreeStanding` and `user.getSearchHydration`, the same behind ServeFreeStanding
// (FEED_GO_SERVE_FREE_STANDING; ServeFreeStandingHTTP) and ServeSearchHydration
// (FEED_GO_SERVE_SEARCH_HYDRATION; ServeSearchHydrationHTTP), and `entityCollaborator.get` and
// `auction.getAll`, the same behind ServeEntityCollaborators (FEED_GO_SERVE_ENTITY_COLLABORATORS;
// ServeEntityCollaboratorsHTTP) and ServeAuctions (FEED_GO_SERVE_AUCTIONS; ServeAuctionsHTTP), and
// `announcement.getFollowedAnnouncements` and `image.getContestCollectionDetails`, the same behind
// ServeFollowedAnnouncements (FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS; ServeFollowedAnnouncementsHTTP) and
// ServeContestDetails (FEED_GO_SERVE_CONTEST_DETAILS; ServeContestDetailsHTTP). With V1Fallback set (FEED_GO_V1_FALLBACK_URL), also
// `GET /api/v1/models` and everything under `/api/v1/models/`, computed only with ServeV1Models
// (FEED_GO_SERVE_V1_MODELS), else proxied to V1Fallback; without it those paths are not routed here.
// With V1ImagesFallback set (FEED_GO_V1_IMAGES_FALLBACK_URL; V1Fallback alone does not mount it),
// `GET /api/v1/images` (that path only), computed only with ServeV1Images (FEED_GO_SERVE_V1_IMAGES),
// else proxied to V1ImagesFallback. With SearchFallback set (FEED_GO_SEARCH_FALLBACK_URL), everything under
// `/api/search/`, computed only with ServeSearch (FEED_GO_SERVE_SEARCH), else proxied to SearchFallback
// (a path the port does not answer, `/api/search/token` among them, falls back: `search-path`). Nothing
// else. It never carries a debug route, whatever the pprof toggle says. Every answer it writes, a
// route's own, a hand-back's or the mux's 404, carries VersionHeader (withVersion). Every request
// passes the failed-API-key throttle first (withKeyThrottle).
func PublicMux(s *Server) http.Handler {
	mux := http.NewServeMux()
	for _, rt := range publicRoutes(s) {
		mux.Handle(rt.pattern, rt.handler)
	}
	return withVersion(s.withKeyThrottle(mux), s.Version)
}

// VersionHeader names the feed-go release that handled a public request (Server.Version), on every
// answer the public listener writes: computed here or handed back to the Node app. Any cache that
// stores the body stores this header with it, so a stale answer still names the binary that produced
// it. The name is a wire contract with the web client's shadow compare, so it is a literal.
const VersionHeader = "X-Feed-Go-Version"

// withVersion sets VersionHeader to version before h runs, so a handler's own headers and a proxied
// answer's (ReverseProxy adds the upstream's to these) are written alongside it. An empty version
// sets nothing.
func withVersion(h http.Handler, version string) http.Handler {
	if version == "" {
		return h
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(VersionHeader, version)
		h.ServeHTTP(w, r)
	})
}

// publicRoute is one pattern PublicMux mounts.
type publicRoute struct {
	pattern string
	handler http.Handler
}

// publicRoutes is every route PublicMux mounts for s, in PublicMux's order. Each one ends a request it
// does not answer at handBack, so eval mode's hand-back stub covers every public route (pinned by
// TestEvalModeStubsEveryPublicRoute, which reads this list).
func publicRoutes(s *Server) []publicRoute {
	routes := []publicRoute{
		{"/api/trpc/" + Procedure, s.countTRPCEntry(EndpointAsPosts, s)},
		{"/api/trpc/" + ProcedureModelGetAll, s.countTRPCEntry(EndpointModelGetAll, http.HandlerFunc(s.ServeModelGetAllHTTP))},
		{"/api/trpc/" + ProcedureInfinite, s.countTRPCEntry(EndpointInfinite, http.HandlerFunc(s.ServeInfiniteHTTP))},
		{"/api/trpc/" + ProcedureHomeBlock, s.countTRPCEntry(EndpointHomeBlock, http.HandlerFunc(s.ServeHomeBlockHTTP))},
		{"/api/trpc/" + ProcedureRemixCards, s.countTRPCEntry(EndpointRemixCards, http.HandlerFunc(s.ServeRemixCardsHTTP))},
		{"/api/trpc/" + ProcedureRemixVisibility, s.countTRPCEntry(EndpointRemixVisibility, http.HandlerFunc(s.ServeRemixVisibilityHTTP))},
		{"/api/trpc/" + ProcedureResourceSelect, s.countTRPCEntry(EndpointResourceSelect, http.HandlerFunc(s.ServeResourceSelectHTTP))},
		{"/api/trpc/" + ProcedureCommentSection, s.countTRPCEntry(EndpointCommentSection, http.HandlerFunc(s.ServeCommentSectionHTTP))},
		{"/api/trpc/" + ProcedureUserCreator, s.countTRPCEntry(EndpointUserCreator, http.HandlerFunc(s.ServeUserCreatorHTTP))},
		{"/api/trpc/" + ProcedureActiveSales, s.countTRPCEntry(EndpointActiveSales, http.HandlerFunc(s.ServeActiveSalesHTTP))},
		{"/api/trpc/" + ProcedureStorylinePosts, s.countTRPCEntry(EndpointStorylinePosts, http.HandlerFunc(s.ServeStorylinePostsHTTP))},
		{"/api/trpc/" + ProcedureStickerPlacements, s.countTRPCEntry(EndpointStickerPlacements, http.HandlerFunc(s.ServeStickerPlacementsHTTP))},
		{"/api/trpc/" + ProcedureVotableTags, s.countTRPCEntry(EndpointVotableTags, http.HandlerFunc(s.ServeVotableTagsHTTP))},
		{"/api/trpc/" + ProcedureEngagedModels, s.countTRPCEntry(EndpointEngagedModels, http.HandlerFunc(s.ServeEngagedModelsHTTP))},
		{"/api/trpc/" + ProcedureDonationGoal, s.countTRPCEntry(EndpointDonationGoal, http.HandlerFunc(s.ServeDonationGoalHTTP))},
		{"/api/trpc/" + ProcedurePlacementSpace, s.countTRPCEntry(EndpointPlacementSpace, http.HandlerFunc(s.ServePlacementSpaceHTTP))},
		{"/api/trpc/" + ProcedureCheckNotifications, s.countTRPCEntry(EndpointCheckNotifications, http.HandlerFunc(s.ServeCheckNotificationsHTTP))},
		{"/api/trpc/" + ProcedureLiveNow, s.countTRPCEntry(EndpointLiveNow, http.HandlerFunc(s.ServeLiveNowHTTP))},
		{"/api/trpc/" + ProcedureSiteStatus, s.countTRPCEntry(EndpointSiteStatus, http.HandlerFunc(s.ServeSiteStatusHTTP))},
		{"/api/trpc/" + ProcedureBugLatest, s.countTRPCEntry(EndpointBugLatest, http.HandlerFunc(s.ServeBugLatestHTTP))},
		{"/api/trpc/" + ProcedureChatUnreadCount, s.countTRPCEntry(EndpointChatUnreadCount, http.HandlerFunc(s.ServeChatUnreadCountHTTP))},
		{"/api/trpc/" + ProcedureDismissedAnnouncements, s.countTRPCEntry(EndpointDismissedAnnouncements, http.HandlerFunc(s.ServeDismissedAnnouncementsHTTP))},
		{"/api/trpc/" + ProcedureStickerCosmetics, s.countTRPCEntry(EndpointStickerCosmetics, http.HandlerFunc(s.ServeStickerCosmeticsHTTP))},
		{"/api/trpc/" + ProcedureFreeStanding, s.countTRPCEntry(EndpointFreeStanding, http.HandlerFunc(s.ServeFreeStandingHTTP))},
		{"/api/trpc/" + ProcedureSearchHydration, s.countTRPCEntry(EndpointSearchHydration, http.HandlerFunc(s.ServeSearchHydrationHTTP))},
		{"/api/trpc/" + ProcedureEntityCollaborators, s.countTRPCEntry(EndpointEntityCollaborators, http.HandlerFunc(s.ServeEntityCollaboratorsHTTP))},
		{"/api/trpc/" + ProcedureAuctions, s.countTRPCEntry(EndpointAuctions, http.HandlerFunc(s.ServeAuctionsHTTP))},
		{"/api/trpc/" + ProcedureFollowedAnnouncements, s.countTRPCEntry(EndpointFollowedAnnouncements, http.HandlerFunc(s.ServeFollowedAnnouncementsHTTP))},
		{"/api/trpc/" + ProcedureContestDetails, s.countTRPCEntry(EndpointContestDetails, http.HandlerFunc(s.ServeContestDetailsHTTP))},
		{"/api/trpc/" + ProcedureGenerationData, s.countTRPCEntry(EndpointGenerationData, http.HandlerFunc(s.ServeGenerationDataHTTP))},
		{"/api/trpc/" + ProcedureAssociated, s.countTRPCEntry(EndpointAssociated, http.HandlerFunc(s.ServeAssociatedHTTP))},
		// A tRPC batch of several procedures (`/api/trpc/<p1>,<p2>`, trpc_batch.go): every exact route
		// above outranks it, and a path that is not a list of them is the mux's 404, as before.
		{trpcBatchPattern, http.HandlerFunc(s.ServeTRPCBatchHTTP)},
	}
	// In eval mode every route is mounted, its upstream or not: the stub never dials one (handBack), and
	// an unmounted route would answer the mux's 404, which a harness could read as Node's own 404.
	if s.V1Fallback != nil || s.EvalMode {
		routes = append(routes,
			publicRoute{V1ModelsPath, http.HandlerFunc(s.ServeV1ModelsHTTP)},
			// The subtree: `{id}`, and any deeper path, which the compute falls back on (`v1-models-path`).
			publicRoute{V1ModelsPath + "/", http.HandlerFunc(s.ServeV1ModelsIDHTTP)},
			// `GET /api/v1/model-versions/{id}` (v1modelversions.go): the subtree, whose other pages
			// (by-hash, mini, gifts, …) the compute hands back (`v1-model-versions-path`).
			publicRoute{V1ModelVersionsPath + "/", http.HandlerFunc(s.ServeV1ModelVersionsHTTP)})
	}
	if s.V1ImagesFallback != nil || s.EvalMode {
		// The exact path: nothing under /api/v1/images/ is this route (Node's are other pages).
		routes = append(routes, publicRoute{V1ImagesPath, http.HandlerFunc(s.ServeV1ImagesHTTP)})
	}
	if s.SearchFallback != nil || s.EvalMode {
		routes = append(routes, publicRoute{SearchPath + "/", http.HandlerFunc(s.ServeSearchHTTP)})
	}
	return routes
}

// InternalMux is the internal listener's routes: metrics, liveness (/healthz), readiness (/readyz), the shadow endpoints (every
// mirrored route but image.getImagesAsPostsInfinite, model.getAll, site search, the two
// GET /api/v1/models routes and GET /api/v1/images), the Go-first
// probe endpoint (`/internal/probe/<procedure>`), the SSR serve endpoint
// (`/internal/serve/image.getInfinite`, `/internal/serve/user.getCreator`,
// `/internal/serve/hiddenPreferences.getHidden` and `/internal/serve/image.getGenerationData`,
// ssr_serve.go), the heap-threshold dump's
// `/debug/heapdump/latest[/goroutine]` when Server.HeapDump is set (FEED_GO_HEAP_DUMP), and — only when
// withPprof (FEED_GO_PPROF) — the net/http/pprof handlers under /debug/pprof/, so a CPU profile can be
// pulled through a port-forward (`/debug/pprof/profile?seconds=30`).
func InternalMux(s *Server, metrics http.Handler, withPprof bool) *http.ServeMux {
	mux := http.NewServeMux()
	mux.Handle("/metrics", metrics)
	// Liveness: 200 while the process serves, draining included. Readiness is /readyz, separate so a
	// shutdown can fail it without the liveness probe restarting the pod mid-drain.
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.Handle("/readyz", &s.Readiness)
	// The heap-threshold dump (FEED_GO_HEAP_DUMP, heapdump.Start): mounted only when the switch is on,
	// and only here, never on PublicMux.
	if s.HeapDump != nil {
		mux.Handle(heapdump.Path, s.HeapDump)
		mux.Handle(heapdump.GoroutinePath, s.HeapDump)
	}
	if s.EvalMode {
		// An eval pod is never sampled: neither the shadow comparisons nor the Go-first probes are
		// routed (config.LoadEval refuses the switches that would feed them).
		return withPprofRoutes(mux, withPprof)
	}
	// No shadow endpoint for image.getImagesAsPostsInfinite (Procedure): the Node app's implementation
	// is deleted, so it has no answer to post here.
	// No shadow endpoint for GET /api/v1/images (V1ImagesPath) either: the Node app's implementation is
	// deleted, so it has no answer to post here. ShadowV1Handler stays: the golden and port tests drive
	// it with Node's recorded answers.
	// No shadow endpoint for either public model route, the list (V1ModelsPath) or GET
	// /api/v1/models/[id] (V1ModelsPath + "/id"): the Node app's implementation of each is deleted, so
	// it has no answer to post here. ShadowV1ModelsHandler and ShadowV1ModelsIDHandler stay: the golden
	// and port tests drive them with Node's recorded answers.
	mux.HandleFunc("/internal/shadow/"+ProcedureInfinite, s.ShadowInfiniteHandler)
	// No shadow endpoint for model.getAll (ProcedureModelGetAll): the Node app's implementation is
	// deleted, so it has no answer to post here. ShadowModelGetAllHandler stays: the golden and port
	// tests drive it with Node's recorded answers.
	mux.HandleFunc("/internal/shadow/"+ProcedureAssociated, s.ShadowAssociatedHandler)
	// No shadow endpoint for site search (SearchPath): the Node app's implementation is deleted, so it
	// has no answer to post here. The golden tests drive the public route's compute (searchCompute)
	// with Node's recorded answers instead.
	mux.HandleFunc(ProbePathPrefix, s.ProbeHandler)
	// The SSR serve endpoint (ssr_serve.go). No switch of its own: nothing calls it unless the Node app
	// opts in, and the app's flag is the kill switch.
	mux.HandleFunc(SSRServePathPrefix+ProcedureInfinite, s.SSRServeInfiniteHandler)
	// user.getCreator's: behind its own switch (FEED_GO_USER_CREATOR_SERVE_SSR) as well as the app's flag.
	mux.HandleFunc(SSRServePathPrefix+ProcedureUserCreator, s.SSRServeUserCreatorHandler)
	// hiddenPreferences.getHidden's: behind FEED_GO_HIDDEN_PREFS_SERVE_SSR as well as the app's flag.
	mux.HandleFunc(SSRServePathPrefix+ProcedureHiddenPrefs, s.SSRServeHiddenPrefsHandler)
	// image.getGenerationData's: behind FEED_GO_GENERATION_DATA_SERVE_SSR as well as the app's flag.
	mux.HandleFunc(SSRServePathPrefix+ProcedureGenerationData, s.SSRServeGenerationDataHandler)
	return withPprofRoutes(mux, withPprof)
}

// withPprofRoutes is mux with the net/http/pprof handlers under /debug/pprof/ when withPprof.
func withPprofRoutes(mux *http.ServeMux, withPprof bool) *http.ServeMux {
	if withPprof {
		// Registered explicitly: importing net/http/pprof also registers these on http.DefaultServeMux,
		// which this service never serves.
		mux.HandleFunc("/debug/pprof/", pprof.Index) // also serves the named profiles (heap, goroutine, …)
		mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
		mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
		mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
		mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
	}
	return mux
}

// The TRPCEntry label values.
const (
	TRPCEntryTRPCGo        = "trpc-go"
	TRPCEntryNodePath      = "node-path"
	TRPCEntrySessionCookie = "cookie"
	TRPCEntrySessionNone   = "none"
)

// replacedPathHeader is the header the ingress router's path rewrite sets to the original path when it
// rewrites one (the /api/trpc-go/<procedure> routes rewrite to /api/trpc/<procedure>).
const replacedPathHeader = "X-Replaced-Path"

// TRPCEntryLabels are the entry and session labels of a public tRPC request (Metrics.TRPCEntry). A
// client can send X-Replaced-Path itself on the Node path; that only moves a count.
func TRPCEntryLabels(r *http.Request) (entry, session string) {
	entry = TRPCEntryNodePath
	if r.Header.Get(replacedPathHeader) != "" {
		entry = TRPCEntryTRPCGo
	}
	session = TRPCEntrySessionNone
	if v1models.HasSessionCookie(r.Header) {
		session = TRPCEntrySessionCookie
	}
	return entry, session
}

// countTRPCEntry counts r on Metrics.TRPCEntry, then runs h.
//
// Every public tRPC route is also under the caller rate limit (withCallerLimit), inside the count.
//
// With ServeTRPCBatch on, a batched request (any `batch` query key) on a route a batch serves
// (batchRoutes) is the batch route's instead (ServeTRPCBatchHTTP: a batch of that one procedure),
// which counts each call under the caller limit itself.
func (s *Server) countTRPCEntry(endpoint string, h http.Handler) http.Handler {
	h = s.withCallerLimit(endpoint, h)
	_, batchServed := batchRoutes[trpcProcedures[endpoint]]
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.Metrics != nil && s.Metrics.TRPCEntry != nil {
			entry, session := TRPCEntryLabels(r)
			s.Metrics.TRPCEntry.WithLabelValues(endpoint, entry, session).Inc()
		}
		if batchServed && s.ServeTRPCBatch && batched(r.URL) {
			s.serveBatchPath(w, r, false)
			return
		}
		h.ServeHTTP(w, r)
	})
}
