package server

import (
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

func resourceSelectFixtureNamed(t *testing.T, name string) resourceSelectFixture {
	t.Helper()
	for _, fx := range loadResourceSelectFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no resource-select fixture %q", name)
	return resourceSelectFixture{}
}

// Off (the default) every request is `resource-select-off`, proxied as it came with no search; on with
// no dependencies, `resource-select-unconfigured`.
func TestResourceSelectOffAndUnconfigured(t *testing.T) {
	fx := resourceSelectFixtureNamed(t, "signed-out-all-page2")
	for _, c := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeResourceSelect = false }, "resource-select-off"},
		{"unconfigured", func(s *Server) { s.ResourceSelect = nil }, "resource-select-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, search, up := resourceSelectServer(reg, fx)
		c.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, resourceSelectRequest(fx.Request.Input, nil, nil))
		if up.calls != 1 || len(search.bodies) != 0 {
			t.Errorf("%s: proxied %d times, %d searches; want 1 and 0", c.name, up.calls, len(search.bodies))
		}
		l := map[string]string{"feed_endpoint": EndpointResourceSelect, "mode": "serve", "reason": c.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", c.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before the search: an API key's user, a banned
// session, a verified crawler.
func TestResourceSelectViewerHandBacks(t *testing.T) {
	fx := resourceSelectFixtureNamed(t, "signed-in-mine-query")
	for _, c := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"API key", &auth.SessionUser{ID: 1, APIKey: true}, nil, "resource-select-api-key"},
		{"banned", &auth.SessionUser{ID: 1, Banned: true}, nil, "resource-select-banned"},
		{"verified crawler", nil, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
	} {
		s, search, _ := resourceSelectServer(prometheus.NewRegistry(), fx)
		r := resourceSelectRequest(fx.Request.Input, nil, c.headers)
		if c.user != nil {
			r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		}
		_, err := s.computeResourceSelect(r.Context(), r)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if len(search.bodies) != 0 {
			t.Errorf("%s: %d searches, want none", c.name, len(search.bodies))
		}
	}
}
