package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// defaultsCase is the golden fixture `defaults` (a signed-in viewer, every default).
func defaultsCase(t *testing.T) placementSpaceFixture {
	t.Helper()
	for _, fx := range loadPlacementSpaceFixtures(t) {
		if fx.Name == "defaults" {
			return fx
		}
	}
	t.Fatal("no placement-space fixture defaults")
	return placementSpaceFixture{}
}

func sent(db *placementSpaceDB) int {
	n := 0
	for _, c := range db.used {
		n += c
	}
	return n
}

// Off (the default), every request is the `placement-space-off` fallback, proxied as it came with
// nothing read; on without either pool or the resolver, `placement-space-unconfigured`; with the
// read-cache flag not known off, `placement-space-read-cache`, also before anything is read.
func TestPlacementSpaceOffAndUnconfigured(t *testing.T) {
	fx := defaultsCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServePlacementSpace = false }, "placement-space-off"},
		{"no deps", func(s *Server) { s.PlacementSpace = nil }, "placement-space-unconfigured"},
		{"no primary", func(s *Server) { s.PlacementSpace.Primary = nil }, "placement-space-unconfigured"},
		{"no replica", func(s *Server) { s.PlacementSpace.Replica = nil }, "placement-space-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "placement-space-unconfigured"},
		{"read-cache flag unread", func(s *Server) { s.PlacementSpace.ReadCache = nil }, "placement-space-read-cache"},
		{"read-cache flag on", func(s *Server) { s.PlacementSpace.ReadCache = readCacheOff(false) }, "placement-space-read-cache"},
	} {
		reg := prometheus.NewRegistry()
		s, up, db := placementSpaceServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, placementSpaceRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil))
		if up.calls != 1 || sent(db) != 0 {
			t.Errorf("%s: proxied %d times, %d statements; want 1 and none", k.name, up.calls, sent(db))
		}
		l := map[string]string{"feed_endpoint": EndpointPlacementSpace, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before anything is read: a verified crawler, a banned
// session, an API key's user. Signed out and a moderator are served (TestPlacementSpaceGolden).
func TestPlacementSpaceViewerHandBacks(t *testing.T) {
	fx := defaultsCase(t)
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"verified crawler", nil, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7, Banned: true}, nil, "placement-space-banned"},
		{"API key", &auth.SessionUser{ID: 7, APIKey: true}, nil, "placement-space-api-key"},
	} {
		s, _, db := placementSpaceServer(t, prometheus.NewRegistry(), fx)
		r := placementSpaceRequest(fx.Request.Input, k.user, k.headers)
		_, err := s.computePlacementSpace(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if sent(db) != 0 {
			t.Errorf("%s: %d statements; want none", k.name, sent(db))
		}
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before anything is read;
// so is any method but GET.
func TestPlacementSpaceInputHandBacks(t *testing.T) {
	fx := defaultsCase(t)
	for in, reason := range map[string]string{
		`{"json":{}}`: "input-invalid",
		`{"json":{"surface":"sticker","targetType":"image","targetId":1,"x":1}}`:    "input-unknown-key",
		`{"json":{"surface":"sticker","targetType":"post","targetId":1}}`:           "input-invalid",
		`{"json":{"surface":"sticker","targetType":"image","targetId":0}}`:          "input-invalid",
		`{"json":{"surface":"sticker","targetType":"image","targetId":2147483648}}`: "input-invalid",
		`{"json":{"surface":"banner","targetType":"image","targetId":1}}`:           "input-invalid",
		`{"json":{"surface":"sticker","targetType":"model","targetId":1}}`:          "placement-space-target",
		`{"json":{"surface":"remixGallery","targetType":"image","targetId":1}}`:     "placement-space-surface",
		`{"json":{"surface":"storyline","targetType":"image","targetId":1}}`:        "placement-space-surface",
		`{"json":{"surface":"modelPromotion","targetType":"model","targetId":1}}`:   "placement-space-surface",
		`{"json":{"surface":"galleryPromotion","targetType":"model","targetId":1}}`: "placement-space-surface",
		`{"json":{"surface":"sticker","targetType":"image","targetId":"1"}}`:        "input-invalid",
		`{"json":{"surface":"sticker","targetType":"image","targetId":1.5}}`:        "input-invalid",
		`{"json":{"surface":"sticker","targetType":"image","targetId":-3}}`:         "input-invalid",
	} {
		s, _, db := placementSpaceServer(t, prometheus.NewRegistry(), fx)
		r := placementSpaceRequest(in, &auth.SessionUser{ID: 7}, nil)
		_, err := s.computePlacementSpace(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if sent(db) != 0 {
			t.Errorf("%s: %d statements; want none", in, sent(db))
		}
	}
	// The same id spelled otherwise is the fixture's answer.
	for _, in := range []string{
		`{"json":{"targetId":6100,"targetType":"image","surface":"sticker"}}`,
		`{"json":{"surface":"sticker","targetType":"image","targetId":6100.0}}`,
		`{"json":{"surface":"sticker","targetType":"image","targetId":61e2}}`,
	} {
		s, _, _ := placementSpaceServer(t, prometheus.NewRegistry(), fx)
		r := placementSpaceRequest(in, &auth.SessionUser{ID: 7}, nil)
		c, err := s.computePlacementSpace(r.Context(), r)
		if err != nil {
			t.Fatalf("%s: %v", in, err)
		}
		if got := `{"result":{"data":` + string(c.payload) + `}}`; got != fx.Expect.SuperjsonBody {
			t.Errorf("%s:\n got %s\nwant %s", in, got, fx.Expect.SuperjsonBody)
		}
	}
	s, _, _ := placementSpaceServer(t, prometheus.NewRegistry(), fx)
	r := placementSpaceRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil)
	r.Method = http.MethodPost
	if _, err := s.computePlacementSpace(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}
