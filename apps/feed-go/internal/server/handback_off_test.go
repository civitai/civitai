package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// Hand-back off (handback_off.go): a route in FEED_GO_HANDBACK_OFF, or one request carrying
// NoHandbackHeader, answers a request it does not compute with an explicit 503 written here, never
// proxied, never a 404, while the fallback is counted exactly as before.

// countingUpstream is a fallback upstream that counts what it is handed and answers 418.
type countingUpstream struct{ n atomic.Int64 }

func (u *countingUpstream) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	u.n.Add(1)
	w.WriteHeader(http.StatusTeapot)
}

// handBackCase is one public route's request and the fallback it ends in on handBackServer (every
// serve switch off, no allowed origin): the route's `-off` reason, or `origin` for the gallery
// procedure, which has no switch.
type handBackCase struct {
	method, target, endpoint, reason string
	trpc                             bool
}

// handBackCases is every public route pattern's case. TestHandBackOffCoversEveryPublicRoute fails on a
// pattern missing here, so a new public route is covered by these tests or fails them.
var handBackCases = map[string]handBackCase{
	"/api/trpc/" + Procedure:                       {http.MethodGet, "/api/trpc/" + Procedure + "?input=%7B%22json%22%3A%7B%7D%7D", EndpointAsPosts, "origin", true},
	"/api/trpc/" + ProcedureModelGetAll:            {http.MethodGet, "/api/trpc/" + ProcedureModelGetAll + "?input=%7B%22json%22%3A%7B%7D%7D", EndpointModelGetAll, "model-getall-off", true},
	"/api/trpc/" + ProcedureInfinite:               {http.MethodGet, "/api/trpc/" + ProcedureInfinite + "?input=%7B%22json%22%3A%7B%7D%7D", EndpointInfinite, "infinite-off", true},
	V1ModelsPath:                                   {http.MethodGet, V1ModelsPath + "?limit=2", EndpointV1Models, "v1-models-off", false},
	V1ModelsPath + "/":                             {http.MethodGet, V1ModelsPath + "/42", EndpointV1ModelsID, "v1-models-off", false},
	V1ModelVersionsPath + "/":                      {http.MethodGet, V1ModelVersionsPath + "/42", EndpointV1ModelVersions, "v1-model-versions-off", false},
	V1ImagesPath:                                   {http.MethodGet, V1ImagesPath + "?limit=2", EndpointV1Images, "v1-images-off", false},
	SearchPath + "/":                               {http.MethodPost, SearchPath + "/indexes/tools_v2/search", EndpointSearch, "search-off", false},
	"/api/trpc/" + ProcedureHomeBlock:              {http.MethodGet, "/api/trpc/" + ProcedureHomeBlock + "?input=%7B%22json%22%3A%7B%22id%22%3A1%7D%7D", EndpointHomeBlock, "home-block-off", true},
	"/api/trpc/" + ProcedureRemixCards:             {http.MethodGet, "/api/trpc/" + ProcedureRemixCards + "?input=%7B%22json%22%3A%7B%22imageIds%22%3A%5B1%5D%7D%7D", EndpointRemixCards, "remix-gallery-cards-off", true},
	"/api/trpc/" + ProcedureResourceSelect:         {http.MethodGet, "/api/trpc/" + ProcedureResourceSelect + "?input=%7B%22json%22%3A%7B%22tab%22%3A%22all%22%2C%22selectSource%22%3A%22generation%22%7D%7D", EndpointResourceSelect, "resource-select-off", true},
	"/api/trpc/" + ProcedureCommentSection:         {http.MethodGet, "/api/trpc/" + ProcedureCommentSection + "?input=%7B%22json%22%3A%7B%22entityType%22%3A%22image%22%2C%22entityId%22%3A1%7D%7D", EndpointCommentSection, "comment-section-off", true},
	"/api/trpc/" + ProcedureRemixVisibility:        {http.MethodGet, "/api/trpc/" + ProcedureRemixVisibility + "?input=%7B%22json%22%3A%7B%22imageId%22%3A1%7D%7D", EndpointRemixVisibility, "remix-gallery-visibility-off", true},
	"/api/trpc/" + ProcedureUserCreator:            {http.MethodGet, "/api/trpc/" + ProcedureUserCreator + "?input=%7B%22json%22%3A%7B%22id%22%3A1%7D%7D", EndpointUserCreator, "user-creator-off", true},
	"/api/trpc/" + ProcedureActiveSales:            {http.MethodGet, "/api/trpc/" + ProcedureActiveSales + "?input=%7B%22json%22%3A%7B%22ids%22%3A%5B1%5D%7D%7D", EndpointActiveSales, "active-sales-off", true},
	"/api/trpc/" + ProcedureStorylinePosts:         {http.MethodGet, "/api/trpc/" + ProcedureStorylinePosts + "?input=%7B%22json%22%3A%7B%22postIds%22%3A%5B1%5D%7D%7D", EndpointStorylinePosts, "storyline-posts-off", true},
	"/api/trpc/" + ProcedureStickerPlacements:      {http.MethodGet, "/api/trpc/" + ProcedureStickerPlacements + "?input=%7B%22json%22%3A%7B%22imageIds%22%3A%5B1%5D%7D%7D", EndpointStickerPlacements, "sticker-placements-off", true},
	"/api/trpc/" + ProcedureVotableTags:            {http.MethodGet, "/api/trpc/" + ProcedureVotableTags + "?input=%7B%22json%22%3A%7B%22id%22%3A1%2C%22type%22%3A%22image%22%7D%7D", EndpointVotableTags, "votable-tags-off", true},
	"/api/trpc/" + ProcedureEngagedModels:          {http.MethodGet, "/api/trpc/" + ProcedureEngagedModels + "?input=%7B%22json%22%3A%7B%22modelIds%22%3A%5B1%5D%7D%7D", EndpointEngagedModels, "engaged-models-off", true},
	"/api/trpc/" + ProcedureDonationGoal:           {http.MethodGet, "/api/trpc/" + ProcedureDonationGoal + "?input=%7B%22json%22%3A%7B%22id%22%3A1%7D%7D", EndpointDonationGoal, "donation-goal-off", true},
	"/api/trpc/" + ProcedurePlacementSpace:         {http.MethodGet, "/api/trpc/" + ProcedurePlacementSpace + "?input=%7B%22json%22%3A%7B%22surface%22%3A%22sticker%22%2C%22targetType%22%3A%22image%22%2C%22targetId%22%3A1%7D%7D", EndpointPlacementSpace, "placement-space-off", true},
	"/api/trpc/" + ProcedureCheckNotifications:     {http.MethodGet, "/api/trpc/" + ProcedureCheckNotifications + "?input=%7B%22json%22%3A%7B%22authed%22%3Atrue%7D%7D", EndpointCheckNotifications, "check-notifications-off", true},
	"/api/trpc/" + ProcedureGenerationData:         {http.MethodGet, "/api/trpc/" + ProcedureGenerationData + "?input=%7B%22json%22%3A%7B%22id%22%3A1%7D%7D", EndpointGenerationData, "generation-data-off", true},
	"/api/trpc/" + ProcedureAssociated:             {http.MethodGet, "/api/trpc/" + ProcedureAssociated + "?input=%7B%22json%22%3A%7B%22fromId%22%3A1%2C%22type%22%3A%22Suggested%22%7D%7D", EndpointAssociated, "model-associated-off", true},
	"/api/trpc/" + ProcedureLiveNow:                {http.MethodGet, "/api/trpc/" + ProcedureLiveNow + "?input=%7B%22json%22%3A%7B%22authed%22%3Atrue%7D%7D", EndpointLiveNow, "live-now-off", true},
	"/api/trpc/" + ProcedureSiteStatus:             {http.MethodGet, "/api/trpc/" + ProcedureSiteStatus + "?input=%7B%22json%22%3A%7B%22authed%22%3Atrue%7D%7D", EndpointSiteStatus, "site-status-off", true},
	"/api/trpc/" + ProcedureBugLatest:              {http.MethodGet, "/api/trpc/" + ProcedureBugLatest + "?input=%7B%22json%22%3A%7B%22authed%22%3Atrue%7D%7D", EndpointBugLatest, "bug-latest-off", true},
	"/api/trpc/" + ProcedureChatUnreadCount:        {http.MethodGet, "/api/trpc/" + ProcedureChatUnreadCount + "?input=%7B%22json%22%3A%7B%22authed%22%3Atrue%7D%7D", EndpointChatUnreadCount, "chat-unread-count-off", true},
	"/api/trpc/" + ProcedureDismissedAnnouncements: {http.MethodGet, "/api/trpc/" + ProcedureDismissedAnnouncements + "?input=%7B%22json%22%3A%7B%22authed%22%3Atrue%7D%7D", EndpointDismissedAnnouncements, "dismissed-announcements-off", true},
	"/api/trpc/" + ProcedureStickerCosmetics:       {http.MethodGet, "/api/trpc/" + ProcedureStickerCosmetics + "?input=%7B%22json%22%3A%7B%22ids%22%3A%5B1%5D%7D%7D", EndpointStickerCosmetics, "sticker-cosmetics-off", true},
	"/api/trpc/" + ProcedureFreeStanding:           {http.MethodGet, "/api/trpc/" + ProcedureFreeStanding + "?input=%7B%22json%22%3A%7B%22surface%22%3A%22sticker%22%2C%22targetType%22%3A%22image%22%2C%22targetId%22%3A1%7D%7D", EndpointFreeStanding, "free-standing-off", true},
	"/api/trpc/" + ProcedureSearchHydration:        {http.MethodGet, "/api/trpc/" + ProcedureSearchHydration + "?input=%7B%22json%22%3A%7B%22ids%22%3A%5B1%5D%7D%7D", EndpointSearchHydration, "search-hydration-off", true},
	"/api/trpc/" + ProcedureEntityCollaborators:    {http.MethodGet, "/api/trpc/" + ProcedureEntityCollaborators + "?input=%7B%22json%22%3A%7B%22entityId%22%3A1%2C%22entityType%22%3A%22Post%22%7D%7D", EndpointEntityCollaborators, "entity-collaborators-off", true},
	"/api/trpc/" + ProcedureAuctions:               {http.MethodGet, "/api/trpc/" + ProcedureAuctions + "?input=%7B%22json%22%3A%7B%22authed%22%3Atrue%7D%7D", EndpointAuctions, "auctions-off", true},
	"/api/trpc/" + ProcedureFollowedAnnouncements:  {http.MethodGet, "/api/trpc/" + ProcedureFollowedAnnouncements + "?input=%7B%22json%22%3A%7B%22limit%22%3A20%2C%22authed%22%3Atrue%7D%7D", EndpointFollowedAnnouncements, "followed-announcements-off", true},
	"/api/trpc/" + ProcedureContestDetails:         {http.MethodGet, "/api/trpc/" + ProcedureContestDetails + "?input=%7B%22json%22%3A%7B%22id%22%3A1%7D%7D", EndpointContestDetails, "contest-details-off", true},
}

// handBackServer is a server with every public route mounted, each upstream one counting upstream,
// every serve switch off.
func handBackServer(reg *prometheus.Registry) (*Server, *countingUpstream) {
	up := &countingUpstream{}
	s := newPhaseServer(reg, 1, nil)
	s.Fallback, s.V1Fallback, s.V1ImagesFallback, s.SearchFallback = up, up, up, up
	return s, up
}

func handBackRequest(c handBackCase, headers map[string]string) *http.Request {
	var body *strings.Reader
	if c.method == http.MethodPost {
		body = strings.NewReader(`{"q":"t"}`)
	} else {
		body = strings.NewReader("")
	}
	r := httptest.NewRequestWithContext(context.Background(), c.method, c.target, body)
	r.Host = "site.example.test"
	if c.method == http.MethodPost {
		r.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	return r
}

// checkHandBackOff503 asserts w is the hand-back-off 503 of c: never proxied, X-Feed-Go-Served: go,
// the reason, and the body (the tRPC error envelope of SERVICE_UNAVAILABLE on the procedure's path, or
// the REST JSON body with no-store and Retry-After).
func checkHandBackOff503(t *testing.T, name string, c handBackCase, w *httptest.ResponseRecorder, proxied int64) {
	t.Helper()
	if proxied != 0 {
		t.Fatalf("%s: proxied %d requests to the Node app (code %d)", name, proxied, w.Code)
	}
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("%s: code %d, want 503", name, w.Code)
	}
	if got := w.Header().Get(ServedByHeader); got != ServedByGo {
		t.Fatalf("%s: %s = %q, want go", name, ServedByHeader, got)
	}
	if got := w.Header().Get(HandbackReasonHeader); got != c.reason {
		t.Fatalf("%s: reason %q, want %q", name, got, c.reason)
	}
	if got := w.Header().Get("X-Frame-Options"); got != "DENY" {
		t.Errorf("%s: X-Frame-Options %q, want the config's DENY", name, got)
	}
	if !c.trpc {
		if got := w.Body.String(); got != `{"error":"This service is temporarily unavailable — please retry."}` {
			t.Fatalf("%s: body %s", name, got)
		}
		for k, v := range map[string]string{"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "2", "Access-Control-Allow-Origin": "*"} {
			if got := w.Header().Get(k); got != v {
				t.Errorf("%s: %s = %q, want %q", name, k, got, v)
			}
		}
		return
	}
	var env struct {
		Error struct {
			JSON struct {
				Message string `json:"message"`
				Code    int    `json:"code"`
				Data    struct {
					Code       string `json:"code"`
					HTTPStatus int    `json:"httpStatus"`
					Path       string `json:"path"`
				} `json:"data"`
			} `json:"json"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("%s: body %s is not a tRPC error envelope: %v", name, w.Body.String(), err)
	}
	e := env.Error.JSON
	wantPath := strings.TrimPrefix(strings.SplitN(c.target, "?", 2)[0], "/api/trpc/")
	if e.Data.Code != "SERVICE_UNAVAILABLE" || e.Data.HTTPStatus != 503 || e.Code != -32603 || e.Data.Path != wantPath ||
		e.Message != "This service is temporarily unavailable — please retry." {
		t.Fatalf("%s: envelope %+v, want SERVICE_UNAVAILABLE 503 on %s", name, e, wantPath)
	}
	if got := w.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("%s: Content-Type %q", name, got)
	}
}

// The single hand-back point: every public route PublicMux mounts goes through handBack, so with
// every route in FEED_GO_HANDBACK_OFF each one answers its fallback with the 503 and the counting
// upstream behind all of them is never called. A route added to publicRoutes without a case here fails
// first; one whose hand-back bypassed handBack would reach the upstream.
func TestHandBackOffCoversEveryPublicRoute(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up := handBackServer(reg)
	routes := publicRoutes(s)
	if len(routes) != 37 {
		t.Fatalf("%d public routes, want 37 (update handBackCases)", len(routes))
	}
	s.HandBackOff = map[string]bool{}
	for _, e := range ServedEndpoints {
		s.HandBackOff[e] = true
	}
	mux := PublicMux(s)
	for _, rt := range routes {
		if rt.pattern == trpcBatchPattern {
			// The batch's hand-back-off answer is a batch (TestTRPCBatchHandBackOff): one 503 per call.
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodGet, publicRoutePath(rt.pattern), nil))
			if w.Code != http.StatusServiceUnavailable || up.n.Load() != 0 || w.Header().Get(HandbackReasonHeader) != ReasonTRPCBatchOff {
				t.Fatalf("%s: code %d proxied %d reason %q, want the 503 for trpc-batch-off", rt.pattern, w.Code, up.n.Load(), w.Header().Get(HandbackReasonHeader))
			}
			continue
		}
		c, ok := handBackCases[rt.pattern]
		if !ok {
			t.Fatalf("public route %s has no hand-back case", rt.pattern)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, handBackRequest(c, nil))
		checkHandBackOff503(t, rt.pattern, c, w, up.n.Load())
		// The fallback is counted as before: the deletion clock's hand-back share does not move.
		if n := nodeCount(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": c.endpoint, "mode": "serve", "reason": c.reason}); n < 1 {
			t.Fatalf("%s: fallback{serve, %s} = %v, want it counted", rt.pattern, c.reason, n)
		}
	}
}

func nodeCount(t *testing.T, reg *prometheus.Registry, name string, labels map[string]string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, name, labels)
	return v
}

// Off (the default, an empty FEED_GO_HANDBACK_OFF) every route hands back exactly as before: proxied,
// X-Feed-Go-Served: node. With one route switched off, only that route answers the 503.
func TestHandBackOffIsPerRouteAndOffByDefault(t *testing.T) {
	for _, off := range []string{"", EndpointModelGetAll, EndpointV1Images} {
		reg := prometheus.NewRegistry()
		s, up := handBackServer(reg)
		if off != "" {
			s.HandBackOff = map[string]bool{off: true}
		}
		mux := PublicMux(s)
		for pattern, c := range handBackCases {
			before := up.n.Load()
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, handBackRequest(c, nil))
			if c.endpoint == off {
				checkHandBackOff503(t, "off="+off+" "+pattern, c, w, up.n.Load()-before)
				continue
			}
			if w.Code != http.StatusTeapot || up.n.Load() != before+1 || w.Header().Get(ServedByHeader) != ServedByNode {
				t.Fatalf("off=%q %s: code %d proxied %d served=%q, want the hand-back unchanged",
					off, pattern, w.Code, up.n.Load()-before, w.Header().Get(ServedByHeader))
			}
		}
	}
}

// NoHandbackHeader turns one request's hand-back into the 503, whatever FEED_GO_HANDBACK_OFF says; the
// same request without it is handed back.
func TestNoHandbackHeaderIsPerRequest(t *testing.T) {
	for pattern, c := range handBackCases {
		reg := prometheus.NewRegistry()
		s, up := handBackServer(reg)
		mux := PublicMux(s)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, handBackRequest(c, map[string]string{NoHandbackHeader: "1"}))
		checkHandBackOff503(t, pattern+" with the header", c, w, up.n.Load())
		w = httptest.NewRecorder()
		mux.ServeHTTP(w, handBackRequest(c, nil))
		if w.Code != http.StatusTeapot || up.n.Load() != 1 {
			t.Fatalf("%s without the header: code %d proxied %d, want the hand-back", pattern, w.Code, up.n.Load())
		}
	}
}

// A request whose client has gone (`canceled`) is written nothing and proxied nowhere, hand-back off
// or not: nobody reads the answer. It is still counted as the `canceled` fallback.
func TestHandBackOffCanceledWritesNothing(t *testing.T) {
	for _, off := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, up := handBackServer(reg)
		s.ServeInfinite = true
		if off {
			s.HandBackOff = map[string]bool{EndpointInfinite: true}
		}
		ctx, cancel := context.WithCancel(context.Background())
		s.computeInfiniteFn = func(c context.Context, _ *http.Request) (*computed, error) {
			cancel()
			<-c.Done()
			return nil, c.Err()
		}
		s.AllowedOrigins = map[string]bool{"site.example.test": true}
		c := handBackCases["/api/trpc/"+ProcedureInfinite]
		r := handBackRequest(c, map[string]string{"Origin": "https://site.example.test"}).WithContext(ctx)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if up.n.Load() != 0 || w.Body.Len() != 0 || w.Header().Get(ServedByHeader) != "" {
			t.Fatalf("off=%v canceled: proxied %d body %q served=%q, want nothing written", off, up.n.Load(), w.Body.String(), w.Header().Get(ServedByHeader))
		}
		if n := nodeCount(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": "serve", "reason": "canceled"}); n != 1 {
			t.Fatalf("off=%v: fallback{canceled} = %v, want 1", off, n)
		}
	}
}

// Eval mode keeps its own stub (599, X-Feed-Go-Served: node) on a hand-back-off route.
func TestHandBackOffLeavesEvalModeAlone(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up := handBackServer(reg)
	s.EvalMode = true
	s.HandBackOff = map[string]bool{EndpointModelGetAll: true}
	c := handBackCases["/api/trpc/"+ProcedureModelGetAll]
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, handBackRequest(c, map[string]string{NoHandbackHeader: "1"}))
	if w.Code != HandbackStatus || w.Header().Get(ServedByHeader) != ServedByNode || up.n.Load() != 0 {
		t.Fatalf("eval: code %d served=%q proxied %d, want the 599 stub", w.Code, w.Header().Get(ServedByHeader), up.n.Load())
	}
}

// FEED_GO_HANDBACK_OFF fails startup on an unknown label (a procedure name, the old `search`), and on
// a listed route whose fallback URL is unset: the URL decides that the route is mounted, so without it
// the route would answer the mux's 404 or its own INTERNAL_SERVER_ERROR, never the hand-back-off 503.
func TestCheckHandBackOff(t *testing.T) {
	all := func(string) bool { return true }
	without := func(missing string) func(string) bool {
		return func(env string) bool { return env != missing }
	}
	cases := []struct {
		name     string
		labels   []string
		fallback func(string) bool
		wantErr  string // "" = accepted
	}{
		{"empty", nil, without("FEED_GO_FALLBACK_URL"), ""},
		{"every label, every URL", []string{"as-posts", "model-getall", "infinite", "v1-images", "v1-models", "v1-models-id", "site-search", "home-block", "resource-select", "remix-gallery-cards", "comment-section", "remix-gallery-visibility", "user-creator", "active-sales", "storyline-posts", "sticker-placements", "votable-tags", "engaged-models", "donation-goal", "placement-space", "check-notifications", "generation-data", "model-associated"}, all, ""},
		{"a procedure name", []string{"infinite", "image.getInfinite"}, all,
			"FEED_GO_HANDBACK_OFF names image.getInfinite, not among the public routes as-posts,model-getall,infinite,v1-models,v1-models-id,v1-model-versions,v1-images,site-search,home-block,resource-select,remix-gallery-cards,comment-section,remix-gallery-visibility,user-creator,active-sales,storyline-posts,sticker-placements,votable-tags,engaged-models,donation-goal,placement-space,check-notifications,generation-data,model-associated,live-now,site-status,bug-latest,sticker-cosmetics,chat-unread-count,dismissed-announcements,free-standing,search-hydration,entity-collaborators,auctions,followed-announcements,contest-details"},
		{"search is not a label", []string{"search"}, all,
			"FEED_GO_HANDBACK_OFF names search, not among the public routes as-posts,model-getall,infinite,v1-models,v1-models-id,v1-model-versions,v1-images,site-search,home-block,resource-select,remix-gallery-cards,comment-section,remix-gallery-visibility,user-creator,active-sales,storyline-posts,sticker-placements,votable-tags,engaged-models,donation-goal,placement-space,check-notifications,generation-data,model-associated,live-now,site-status,bug-latest,sticker-cosmetics,chat-unread-count,dismissed-announcements,free-standing,search-hydration,entity-collaborators,auctions,followed-announcements,contest-details"},
		{"hidden-prefs has no public route", []string{"hidden-prefs"}, all,
			"FEED_GO_HANDBACK_OFF names hidden-prefs, not among the public routes as-posts,model-getall,infinite,v1-models,v1-models-id,v1-model-versions,v1-images,site-search,home-block,resource-select,remix-gallery-cards,comment-section,remix-gallery-visibility,user-creator,active-sales,storyline-posts,sticker-placements,votable-tags,engaged-models,donation-goal,placement-space,check-notifications,generation-data,model-associated,live-now,site-status,bug-latest,sticker-cosmetics,chat-unread-count,dismissed-announcements,free-standing,search-hydration,entity-collaborators,auctions,followed-announcements,contest-details"},
		{"home-block without FEED_GO_FALLBACK_URL", []string{"home-block"}, without("FEED_GO_FALLBACK_URL"),
			"FEED_GO_HANDBACK_OFF: keep each listed route's fallback URL set (it decides the route is mounted, and the Node app's kept routes under it are still proxied there): home-block needs FEED_GO_FALLBACK_URL"},
		{"tRPC without FEED_GO_FALLBACK_URL", []string{"model-getall"}, without("FEED_GO_FALLBACK_URL"),
			"FEED_GO_HANDBACK_OFF: keep each listed route's fallback URL set (it decides the route is mounted, and the Node app's kept routes under it are still proxied there): model-getall needs FEED_GO_FALLBACK_URL"},
		{"v1-images without its URL", []string{"v1-images"}, without("FEED_GO_V1_IMAGES_FALLBACK_URL"),
			"FEED_GO_HANDBACK_OFF: keep each listed route's fallback URL set (it decides the route is mounted, and the Node app's kept routes under it are still proxied there): v1-images needs FEED_GO_V1_IMAGES_FALLBACK_URL"},
		{"v1-models and [id] without theirs", []string{"v1-models-id", "v1-models", "infinite"}, without("FEED_GO_V1_FALLBACK_URL"),
			"FEED_GO_HANDBACK_OFF: keep each listed route's fallback URL set (it decides the route is mounted, and the Node app's kept routes under it are still proxied there): v1-models needs FEED_GO_V1_FALLBACK_URL; v1-models-id needs FEED_GO_V1_FALLBACK_URL"},
		{"site-search without its URL", []string{"site-search"}, without("FEED_GO_SEARCH_FALLBACK_URL"),
			"FEED_GO_HANDBACK_OFF: keep each listed route's fallback URL set (it decides the route is mounted, and the Node app's kept routes under it are still proxied there): site-search needs FEED_GO_SEARCH_FALLBACK_URL"},
		{"another route's URL missing", []string{"v1-images"}, without("FEED_GO_SEARCH_FALLBACK_URL"), ""},
	}
	for _, c := range cases {
		set := map[string]bool{}
		for _, l := range c.labels {
			set[l] = true
		}
		err := CheckHandBackOff(set, c.fallback)
		got := ""
		if err != nil {
			got = err.Error()
		}
		if got != c.wantErr {
			t.Errorf("%s: error %q, want %q", c.name, got, c.wantErr)
		}
	}
}
