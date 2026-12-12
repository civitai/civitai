package server

import (
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

func visibilityFixtureNamed(t *testing.T, name string) visibilityFixture {
	t.Helper()
	for _, fx := range loadVisibilityFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no remix-visibility fixture %q", name)
	return visibilityFixture{}
}

// Off (the default), every request is the `remix-gallery-visibility-off` fallback, proxied as it came,
// with nothing read; on without the reads (no RemixGallery, or no primary), `remix-gallery-unconfigured`.
func TestRemixVisibilityOffAndUnconfigured(t *testing.T) {
	fx := visibilityFixtureNamed(t, "signed-out-defaults")
	for _, c := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeRemixVisibility = false }, "remix-gallery-visibility-off"},
		{"no deps", func(s *Server) { s.RemixGallery = nil }, "remix-gallery-unconfigured"},
		{"no primary", func(s *Server) { s.RemixGallery.Primary = nil }, "remix-gallery-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, _, up, db := visibilityServer(t, reg, fx)
		c.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, visibilityRequest(fx.Request.Host, fx.Request.Input, nil, nil))
		if up.calls != 1 || len(db.used) != 0 {
			t.Errorf("%s: proxied %d times, statements %v; want 1 and none", c.name, up.calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointRemixVisibility, "mode": "serve", "reason": c.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", c.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before anything is read: a verified crawler, a banned
// session, an API key's user, a moderator.
func TestRemixVisibilityViewerHandBacks(t *testing.T) {
	fx := visibilityFixtureNamed(t, "signed-in-blue-configured")
	for _, c := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"verified crawler", nil, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 1, Banned: true}, nil, "remix-gallery-banned"},
		{"API key", &auth.SessionUser{ID: 1, APIKey: true}, nil, "remix-gallery-api-key"},
		{"moderator", &auth.SessionUser{ID: 1, IsModerator: true}, nil, "remix-gallery-moderator"},
	} {
		s, _, _, db := visibilityServer(t, prometheus.NewRegistry(), fx)
		r := visibilityRequest(fx.Request.Host, fx.Request.Input, nil, c.headers)
		if c.user != nil {
			r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		}
		_, err := s.computeRemixVisibility(r.Context(), r)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements %v sent, want none", c.name, db.used)
		}
	}
}

// The host's owner is handed back as soon as the host check reads the host; a viewer with a pending
// submission to this host once the pending read finds one; a host the primary does not hold, at the target
// read; an answer the owner's subscription tier would change, before the pending read, with the tier not
// read (FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER off, the default this test runs under).
func TestRemixVisibilityStateHandBacks(t *testing.T) {
	for _, c := range []struct {
		name    string
		viewer  int
		mutate  func(*visibilityFixture)
		reason  string
		pending int // how many times the pending read ran
	}{
		// signed-in-owner-viewer is signed-in-blue-configured asked by its owner (620).
		{"owner", 620, func(*visibilityFixture) {}, "remix-visibility-owner", 0},
		{"viewer pending", 1201, func(fx *visibilityFixture) {
			setRows(fx, "pending", []map[string]any{{"id": 1, "amount": 100, "free": false, "data": map[string]any{"imageId": 9}, "createdAt": "2026-12-01T00:00:00.000Z", "expiresAt": "2026-12-03T00:00:00.000Z"}})
		}, "remix-visibility-viewer-pending", 1},
		{"no image", 1201, func(fx *visibilityFixture) { setRows(fx, "target", nil) }, "remix-visibility-no-image", 0},
		// The owner holds a gold subscription; an image price of 900 is capped at 400 for a free owner and
		// 700 for a gold one: the answer turns on the tier, which is not read here.
		{"tier matters", 1201, func(fx *visibilityFixture) {
			setRows(fx, "spaces", []map[string]any{{"entityType": "image", "mode": "review", "price": 900, "freeSlots": nil, "settings": map[string]any{}}})
		}, "remix-visibility-tier", 0},
	} {
		fixture := "signed-in-blue-configured"
		if c.name == "owner" {
			fixture = "signed-in-owner-viewer"
		}
		fx := visibilityFixtureNamed(t, fixture)
		c.mutate(&fx)
		s, _, _, db := visibilityServer(t, prometheus.NewRegistry(), fx)
		s.RemixGallery.TierKey = ""
		// The owner's view off, the default this test's "owner" case describes.
		s.RemixGallery.ServeOwnerView = false
		r := visibilityRequest(fx.Request.Host, fx.Request.Input, &c.viewer, nil)
		_, err := s.computeRemixVisibility(r.Context(), r)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if db.used["pending"] != c.pending {
			t.Errorf("%s: the pending read ran %d times, want %d", c.name, db.used["pending"], c.pending)
		}
	}
}

// setRows replaces the rows of fx's statement name.
func setRows(fx *visibilityFixture, name string, rows []map[string]any) {
	sts := append([]visibilityStatement(nil), fx.Expect.Statements...)
	for i := range sts {
		if sts[i].Name == name {
			sts[i].Rows = rows
		}
	}
	fx.Expect.Statements = sts
}

// Inputs the schema refuses, or this port does not model, are handed back before anything is read.
func TestRemixVisibilityInputHandBacks(t *testing.T) {
	fx := visibilityFixtureNamed(t, "signed-out-defaults")
	for in, reason := range map[string]string{
		`{"json":{"imageId":0}}`:                      "input-invalid",
		`{"json":{"imageId":1.5}}`:                    "input-invalid",
		`{"json":{"imageId":2147483648}}`:             "input-invalid",
		`{"json":{"imageId":5,"browsingLevel":-1}}`:   "input-invalid",
		`{"json":{"imageId":5,"browsingLevel":1.5}}`:  "input-invalid",
		`{"json":{"imageId":5,"browsingLevel":"31"}}`: "input-invalid",
		`{"json":{"imageId":5,"x":1}}`:                "input-unknown-key",
		`{"json":{}}`:                                 "input-invalid",
	} {
		s, _, _, db := visibilityServer(t, prometheus.NewRegistry(), fx)
		r := visibilityRequest(fx.Request.Host, in, nil, nil)
		_, err := s.computeRemixVisibility(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements %v sent, want none", in, db.used)
		}
	}
}
