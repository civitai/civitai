package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/stickerplacements"
)

// keptOffCase is the golden fixture `kept-off` (cached, notFound and looked-up cosmetics, flagged
// stickers on rated, unrated and missing images).
func keptOffCase(t *testing.T) stickerPlacementsFixture {
	t.Helper()
	for _, fx := range loadStickerPlacementsFixtures(t) {
		if fx.Name == "kept-off" {
			return fx
		}
	}
	t.Fatal("no sticker-placements fixture kept-off")
	return stickerPlacementsFixture{}
}

// Off (the default), every request is the `sticker-placements-off` fallback, proxied as it came with
// nothing read; on without the cache, the replica or the resolver, `sticker-placements-unconfigured`.
func TestStickerPlacementsOffAndUnconfigured(t *testing.T) {
	fx := keptOffCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeStickerPlacements = false }, "sticker-placements-off"},
		{"no deps", func(s *Server) { s.StickerPlacements = nil }, "sticker-placements-unconfigured"},
		{"no cache", func(s *Server) { s.StickerPlacements.Cache = nil }, "sticker-placements-unconfigured"},
		{"no replica", func(s *Server) { s.StickerPlacements.Replica = nil }, "sticker-placements-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "sticker-placements-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := stickerPlacementsServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, stickerPlacementsRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil))
		if up.calls != 1 || rdb.Calls != 0 || db.listings+db.cosmeticReads+db.imageReads != 0 {
			t.Errorf("%s: proxied %d times, %d cache reads, %d statements; want 1, none, none", k.name, up.calls, rdb.Calls,
				db.listings+db.cosmeticReads+db.imageReads)
		}
		l := map[string]string{"feed_endpoint": EndpointStickerPlacements, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before anything is read: signed out, a verified
// crawler, a banned session, an API key's user, a moderator.
func TestStickerPlacementsViewerHandBacks(t *testing.T) {
	fx := keptOffCase(t)
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"signed out", nil, nil, ReasonStickerPlacementsSignedOut},
		{"verified crawler", &auth.SessionUser{ID: 7}, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7, Banned: true}, nil, "sticker-placements-banned"},
		{"API key", &auth.SessionUser{ID: 7, APIKey: true}, nil, "sticker-placements-api-key"},
		{"moderator", &auth.SessionUser{ID: 7, IsModerator: true}, nil, ReasonStickerPlacementsModerator},
	} {
		s, rdb, _, db := stickerPlacementsServer(t, prometheus.NewRegistry(), fx)
		r := stickerPlacementsRequest(fx.Request.Input, k.user, k.headers)
		_, err := s.computeStickerPlacements(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if rdb.Calls != 0 || db.listings+db.cosmeticReads+db.imageReads != 0 {
			t.Errorf("%s: %d cache reads, %d statements; want none", k.name, rdb.Calls, db.listings+db.cosmeticReads+db.imageReads)
		}
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before anything is read;
// so is any method but GET.
func TestStickerPlacementsInputHandBacks(t *testing.T) {
	fx := keptOffCase(t)
	for in, reason := range map[string]string{
		`{"json":{}}`:                                        "input-invalid",
		`{"json":{"imageIds":[]}}`:                           "input-invalid",
		`{"json":{"imageIds":"1"}}`:                          "input-invalid",
		`{"json":{"imageIds":["1"]}}`:                        "input-invalid",
		`{"json":{"imageIds":[0]}}`:                          "input-invalid",
		`{"json":{"imageIds":[1.5]}}`:                        "input-invalid",
		`{"json":{"imageIds":[1],"x":1}}`:                    "input-unknown-key",
		`{"json":{"imageIds":[2147483648]}}`:                 stickerplacements.ReasonID,
		`{"json":{"imageIds":[3,2147483648],"authed":true}}`: stickerplacements.ReasonID,
	} {
		s, rdb, _, db := stickerPlacementsServer(t, prometheus.NewRegistry(), fx)
		r := stickerPlacementsRequest(in, &auth.SessionUser{ID: 7}, nil)
		_, err := s.computeStickerPlacements(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if rdb.Calls != 0 || db.listings+db.cosmeticReads+db.imageReads != 0 {
			t.Errorf("%s: %d cache reads, %d statements; want none", in, rdb.Calls, db.listings+db.cosmeticReads+db.imageReads)
		}
	}
	s, _, _, _ := stickerPlacementsServer(t, prometheus.NewRegistry(), fx)
	r := stickerPlacementsRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil)
	r.Method = http.MethodPost
	if _, err := s.computeStickerPlacements(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// A cosmetic entry filed under one id that names another is handed back through the public route,
// proxied, before the image lookup runs.
func TestStickerPlacementsEntryUnderAnotherIDHandedBack(t *testing.T) {
	fx := keptOffCase(t)
	reg := prometheus.NewRegistry()
	s, rdb, up, db := stickerPlacementsServer(t, reg, fx)
	rdb.SetString(s.StickerPlacements.Cache.Prefix+hydrate.KeyCosmetics+":601", jspack.Pack(jspack.O("id", 600.0, "flags", 1.0)))
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, stickerPlacementsRequest(fx.Request.Input, &auth.SessionUser{ID: fx.Request.ViewerID}, nil))
	if up.calls != 1 || db.imageReads != 0 {
		t.Errorf("proxied %d times, %d image lookups; want 1 and none", up.calls, db.imageReads)
	}
	l := map[string]string{"feed_endpoint": EndpointStickerPlacements, "mode": "serve", "reason": stickerplacements.ReasonCosmeticCacheID}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("fallback%v = %v, want 1", l, v)
	}
}
