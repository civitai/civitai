package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

func TestTRPCEntryLabels(t *testing.T) {
	cases := []struct {
		name          string
		headers       map[string]string
		entry, cookie string
	}{
		{"node path, no cookie (the edge route)", nil, "node-path", "none"},
		{"node path, session cookie (the cookie twin)", map[string]string{"Cookie": "a=1; __Secure-civ-token=t"}, "node-path", "cookie"},
		{"node path, legacy session cookie", map[string]string{"Cookie": "civitai-token=t"}, "node-path", "cookie"},
		{"node path, a look-alike cookie", map[string]string{"Cookie": "civ-token-other=t; cv_track_feedgo=x"}, "node-path", "none"},
		{"trpc-go rewrite, session cookie (520)", map[string]string{"X-Replaced-Path": "/api/trpc-go/model.getAll", "Cookie": "__Host-civ-token=t"}, "trpc-go", "cookie"},
		{"trpc-go rewrite, no cookie (525)", map[string]string{"X-Replaced-Path": "/api/trpc-go/model.getAll"}, "trpc-go", "none"},
	}
	for _, c := range cases {
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/model.getAll", nil)
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		entry, session := TRPCEntryLabels(r)
		if entry != c.entry || session != c.cookie {
			t.Errorf("%s: (%s, %s), want (%s, %s)", c.name, entry, session, c.entry, c.cookie)
		}
	}
}

// Each public tRPC route counts its request once, under its own endpoint, before the route runs; the
// other public routes do not count.
func TestPublicMuxCountsTRPCEntry(t *testing.T) {
	s := muxServer()
	reg := prometheus.NewRegistry()
	s.Metrics = NewMetrics(reg)
	s.Fallback = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	public := PublicMux(s)

	get := func(path string, headers map[string]string) {
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil)
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		public.ServeHTTP(httptest.NewRecorder(), r)
	}
	get("/api/trpc/model.getAll", map[string]string{"Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/model.getAll", map[string]string{"Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/model.getAll", map[string]string{"X-Replaced-Path": "/api/trpc-go/model.getAll"})
	get("/api/trpc/image.getInfinite", nil)
	get("/api/trpc/image.getImagesAsPostsInfinite", map[string]string{"X-Replaced-Path": "/api/trpc-go/image.getImagesAsPostsInfinite", "Cookie": "civ-token=t"})
	get("/api/trpc/placement.getRemixGalleryCardSummaries", map[string]string{"X-Replaced-Path": "/api/trpc-go/placement.getRemixGalleryCardSummaries", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/model.getResourceSelect", map[string]string{"X-Replaced-Path": "/api/trpc-go/model.getResourceSelect", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/commentv3.getSection", map[string]string{"X-Replaced-Path": "/api/trpc-go/commentv3.getSection", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/user.getCreator", map[string]string{"X-Replaced-Path": "/api/trpc-go/user.getCreator", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/model.getActiveSales", map[string]string{"X-Replaced-Path": "/api/trpc-go/model.getActiveSales", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/storyline.getForPosts", map[string]string{"X-Replaced-Path": "/api/trpc-go/storyline.getForPosts", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/placement.getStickerPlacementsAndCounts", map[string]string{"X-Replaced-Path": "/api/trpc-go/placement.getStickerPlacementsAndCounts", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/tag.getVotableTags", map[string]string{"X-Replaced-Path": "/api/trpc-go/tag.getVotableTags", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/user.getEngagedModelsByIds", map[string]string{"X-Replaced-Path": "/api/trpc-go/user.getEngagedModelsByIds", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/modelVersion.donationGoal", map[string]string{"X-Replaced-Path": "/api/trpc-go/modelVersion.donationGoal", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/placement.getSpace", map[string]string{"X-Replaced-Path": "/api/trpc-go/placement.getSpace", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/user.checkNotifications", map[string]string{"X-Replaced-Path": "/api/trpc-go/user.checkNotifications", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/image.getGenerationData", map[string]string{"X-Replaced-Path": "/api/trpc-go/image.getGenerationData", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/model.getAssociatedResourcesCardData", map[string]string{"X-Replaced-Path": "/api/trpc-go/model.getAssociatedResourcesCardData", "Cookie": "__Secure-civ-token=t"})
	get("/api/trpc/model.getById", nil) // unrouted: never counted

	want := []struct {
		endpoint, entry, session string
		n                        float64
	}{
		{EndpointModelGetAll, "node-path", "cookie", 2},
		{EndpointModelGetAll, "trpc-go", "none", 1},
		{EndpointModelGetAll, "node-path", "none", 0},
		{EndpointInfinite, "node-path", "none", 1},
		{EndpointAsPosts, "trpc-go", "cookie", 1},
		{EndpointRemixCards, "trpc-go", "cookie", 1},
		{EndpointResourceSelect, "trpc-go", "cookie", 1},
		{EndpointCommentSection, "trpc-go", "cookie", 1},
		{EndpointUserCreator, "trpc-go", "cookie", 1},
		{EndpointActiveSales, "trpc-go", "cookie", 1},
		{EndpointStorylinePosts, "trpc-go", "cookie", 1},
		{EndpointStickerPlacements, "trpc-go", "cookie", 1},
		{EndpointVotableTags, "trpc-go", "cookie", 1},
		{EndpointEngagedModels, "trpc-go", "cookie", 1},
		{EndpointDonationGoal, "trpc-go", "cookie", 1},
		{EndpointPlacementSpace, "trpc-go", "cookie", 1},
		{EndpointCheckNotifications, "trpc-go", "cookie", 1},
		{EndpointGenerationData, "trpc-go", "cookie", 1},
		{EndpointAssociated, "trpc-go", "cookie", 1},
	}
	for _, w := range want {
		v, ok := metricValue(t, reg, "feed_go_trpc_entry_total", map[string]string{"feed_endpoint": w.endpoint, "entry": w.entry, "session": w.session})
		if !ok || v != w.n {
			t.Errorf("feed_go_trpc_entry_total{%s,%s,%s} = %v (present %v), want %v", w.endpoint, w.entry, w.session, v, ok, w.n)
		}
	}
	// Every other series is seeded and still 0: the unrouted request counted nowhere.
	seen := map[string]bool{}
	for _, w := range want {
		seen[w.endpoint+"/"+w.entry+"/"+w.session] = true
	}
	total := 0.0
	for _, e := range []string{EndpointAsPosts, EndpointModelGetAll, EndpointInfinite, EndpointHomeBlock, EndpointResourceSelect, EndpointRemixCards, EndpointCommentSection, EndpointRemixVisibility, EndpointUserCreator, EndpointActiveSales, EndpointStorylinePosts, EndpointStickerPlacements, EndpointVotableTags, EndpointEngagedModels, EndpointDonationGoal, EndpointPlacementSpace, EndpointCheckNotifications, EndpointGenerationData, EndpointAssociated} {
		for _, entry := range []string{"trpc-go", "node-path"} {
			for _, sess := range []string{"cookie", "none"} {
				v, ok := metricValue(t, reg, "feed_go_trpc_entry_total", map[string]string{"feed_endpoint": e, "entry": entry, "session": sess})
				if !ok {
					t.Errorf("feed_go_trpc_entry_total{%s,%s,%s} is not seeded", e, entry, sess)
				}
				total += v
				if !seen[e+"/"+entry+"/"+sess] && v != 0 {
					t.Errorf("feed_go_trpc_entry_total{%s,%s,%s} = %v, want 0", e, entry, sess, v)
				}
			}
		}
	}
	if total != 19 {
		t.Errorf("feed_go_trpc_entry_total sums to %v over every series, want 19 (the nineteen routed requests)", total)
	}
}
