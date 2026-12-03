package server

import (
	"context"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// remixFixtureNamed is the golden fixture called name.
func remixFixtureNamed(t *testing.T, name string) remixFixture {
	t.Helper()
	for _, fx := range loadRemixFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no remix-gallery fixture %q", name)
	return remixFixture{}
}

// Off (the default), every request is the `remix-gallery-cards-off` fallback, proxied as it came, with
// nothing read; on with no dependencies, `remix-gallery-unconfigured`.
func TestRemixCardsOffAndUnconfigured(t *testing.T) {
	fx := remixFixtureNamed(t, "signed-out-mixed-cache")
	for _, c := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeRemixCards = false }, "remix-gallery-cards-off"},
		{"unconfigured", func(s *Server) { s.RemixGallery = nil }, "remix-gallery-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, _, up, db := remixServer(t, reg, fx)
		c.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, remixRequest(fx.Request.Host, fx.Request.Input, nil, nil))
		if up.calls != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
			t.Errorf("%s: proxied %d times, served by %q; want handed back once", c.name, up.calls, w.Header().Get(ServedByHeader))
		}
		if got := remixFallbackReasons(t, reg); len(got) != 1 || got[0] != c.reason {
			t.Errorf("%s: reasons %v, want [%s]", c.name, got, c.reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements sent %v, want none", c.name, db.used)
		}
	}
}

// The viewers this port does not answer are handed back before anything is read: a moderator, an API
// key's user, a banned session, and a verified crawler (header or decision).
func TestRemixCardsViewerHandBacks(t *testing.T) {
	fx := remixFixtureNamed(t, "signed-out-mixed-cache")
	cases := []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"moderator", &auth.SessionUser{ID: 1, IsModerator: true}, nil, "remix-gallery-moderator"},
		{"API key", &auth.SessionUser{ID: 1, APIKey: true}, nil, "remix-gallery-api-key"},
		{"banned", &auth.SessionUser{ID: 1, Banned: true}, nil, "remix-gallery-banned"},
		{"verified crawler header", nil, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, _, _, db := remixServer(t, reg, fx)
		r := remixRequest(fx.Request.Host, fx.Request.Input, nil, c.headers)
		if c.user != nil {
			r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		}
		_, err := s.computeRemixCards(r.Context(), r)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements sent %v, want none", c.name, db.used)
		}
	}
	// A verified crawler decided by the request policy (FEED_GO_SERVE_CRAWLERS on).
	s, _, _, _ := remixServer(t, prometheus.NewRegistry(), fx)
	r := remixRequest(fx.Request.Host, fx.Request.Input, nil, nil)
	r = r.WithContext(withCrawlerDecision(r.Context(), "googlebot"))
	if _, err := s.computeRemixCards(r.Context(), r); fallback.Reason(err) != "verified-bot" {
		t.Errorf("crawler decision: %v, want verified-bot", err)
	}
}

// The input's own refusals are handed back with their reason, and nothing is read.
func TestRemixCardsInputHandBacks(t *testing.T) {
	fx := remixFixtureNamed(t, "signed-out-mixed-cache")
	for input, reason := range map[string]string{
		`{"json":{"imageIds":[1],"cursor":2}}`: "input-unknown-key",
		`{"json":{"imageIds":[]}}`:             "input-invalid",
		`{"imageIds":[1]}`:                     "input-envelope",
	} {
		s, _, _, db := remixServer(t, prometheus.NewRegistry(), fx)
		r := remixRequest(fx.Request.Host, input, nil, nil)
		_, err := s.computeRemixCards(context.Background(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", input, got, err, reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements sent %v", input, db.used)
		}
	}
}
