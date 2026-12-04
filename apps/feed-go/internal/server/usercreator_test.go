package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
)

// fullCase is the golden's `full` case (a served card from an entry).
func fullCase(t *testing.T) userCreatorCase {
	t.Helper()
	for _, c := range loadUserCreatorGolden(t) {
		if c.Name == "full" {
			return c
		}
	}
	t.Fatal("no user-creator case full")
	return userCreatorCase{}
}

// Off (the default), every request is the `user-creator-off` fallback, proxied as it came with nothing
// read; on without the cache, `user-creator-unconfigured`.
func TestUserCreatorOffAndUnconfigured(t *testing.T) {
	c := fullCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeUserCreator = false }, "user-creator-off"},
		{"no deps", func(s *Server) { s.UserCreator = nil }, "user-creator-unconfigured"},
		{"no cache", func(s *Server) { s.UserCreator.Cache = nil }, "user-creator-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up := userCreatorServer(t, reg, c)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, &auth.SessionUser{ID: 7}, nil))
		if up.calls != 1 || rdb.Calls != 0 {
			t.Errorf("%s: proxied %d times, %d cache reads; want 1 and none", k.name, up.calls, rdb.Calls)
		}
		l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before the cache is read: signed out, a verified
// crawler, a banned session, an API key's user, a moderator.
func TestUserCreatorViewerHandBacks(t *testing.T) {
	c := fullCase(t)
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"signed out", nil, nil, ReasonUserCreatorSignedOut},
		{"verified crawler", &auth.SessionUser{ID: 7}, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7, Banned: true}, nil, "user-creator-banned"},
		{"API key", &auth.SessionUser{ID: 7, APIKey: true}, nil, "user-creator-api-key"},
		{"moderator", &auth.SessionUser{ID: 7, IsModerator: true}, nil, ReasonUserCreatorModerator},
	} {
		s, rdb, _ := userCreatorServer(t, prometheus.NewRegistry(), c)
		r := userCreatorRequest(c.Input, k.user, k.headers)
		_, err := s.computeUserCreator(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if rdb.Calls != 0 {
			t.Errorf("%s: %d cache reads, want none", k.name, rdb.Calls)
		}
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before the cache is read;
// so is any method but GET.
func TestUserCreatorInputHandBacks(t *testing.T) {
	c := fullCase(t)
	for in, reason := range map[string]string{
		`{"json":{"username":"creator101"}}`: usercreator.ReasonUsername,
		`{"json":{}}`:                        usercreator.ReasonNoID,
		`{"json":{"id":0}}`:                  usercreator.ReasonID,
		`{"json":{"id":"101"}}`:              "input-invalid",
		`{"json":{"id":101,"x":1}}`:          "input-unknown-key",
	} {
		s, rdb, _ := userCreatorServer(t, prometheus.NewRegistry(), c)
		r := userCreatorRequest(in, &auth.SessionUser{ID: 7}, nil)
		_, err := s.computeUserCreator(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if rdb.Calls != 0 {
			t.Errorf("%s: %d cache reads, want none", in, rdb.Calls)
		}
	}
	s, _, _ := userCreatorServer(t, prometheus.NewRegistry(), c)
	r := userCreatorRequest(c.Input, &auth.SessionUser{ID: 7}, nil)
	r.Method = http.MethodPost
	if _, err := s.computeUserCreator(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// A served case whose entry is gone is the cache-miss hand-back through the public route, proxied.
func TestUserCreatorMissHandedBack(t *testing.T) {
	c := fullCase(t)
	c.Entry = nil
	reg := prometheus.NewRegistry()
	s, _, up := userCreatorServer(t, reg, c)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, &auth.SessionUser{ID: 7}, nil))
	if up.calls != 1 {
		t.Errorf("proxied %d times, want 1", up.calls)
	}
	l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": "serve", "reason": usercreator.ReasonCacheMiss}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("fallback%v = %v, want 1", l, v)
	}
}

// edgeCachedNode answers as Node's edgeCacheIt does for a signed-in user.getCreator: a public TTL, the
// purge tags, and a body.
type edgeCachedNode struct{ calls int }

func (n *edgeCachedNode) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	n.calls++
	w.Header().Set("Cache-Control", "public, max-age=60, s-maxage=180, stale-while-revalidate=30")
	w.Header().Set("Cache-Tag", "user-creator-101")
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"result":{"data":{"json":null}}}`)
}

// A hand-back is written with the private Cache-Control and no Cache-Tag, Node's body unchanged: the edge
// keeps it under the /api/trpc-go URL, which no purge reaches. The switch off is a hand-back too. Control:
// another route's hand-back keeps Node's headers.
func TestUserCreatorHandBackIsPrivate(t *testing.T) {
	c := fullCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
	}{
		{"cache miss", func(s *Server) { s.UserCreator.Cache = testkit.NewRedis() }},
		{"switch off", func(s *Server) { s.ServeUserCreator = false }},
	} {
		s, _, _ := userCreatorServer(t, prometheus.NewRegistry(), c)
		node := &edgeCachedNode{}
		s.Fallback = node
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, &auth.SessionUser{ID: 7}, nil))
		if node.calls != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
			t.Fatalf("%s: proxied %d times, served by %q; want 1 and node", k.name, node.calls, w.Header().Get(ServedByHeader))
		}
		if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
			t.Errorf("%s: Cache-Control %q, want the private %q", k.name, cc, apipolicy.PrivateCacheControl())
		}
		if tag := w.Header().Get("Cache-Tag"); tag != "" {
			t.Errorf("%s: Cache-Tag %q, want none", k.name, tag)
		}
		if body := w.Body.String(); body != `{"result":{"data":{"json":null}}}` {
			t.Errorf("%s: body %q, want Node's", k.name, body)
		}
	}
	// Control: the same Node answer handed back on another route keeps its headers.
	s := &Server{Metrics: NewMetrics(prometheus.NewRegistry()), Log: quietLog(), AllowedOrigins: allowed}
	node := &edgeCachedNode{}
	w := httptest.NewRecorder()
	s.handBack(node, w, userCreatorRequest(c.Input, nil, nil), EndpointCommentSection, fallback.New("x"))
	if node.calls != 1 || w.Header().Get("Cache-Tag") != "user-creator-101" ||
		w.Header().Get("Cache-Control") == apipolicy.PrivateCacheControl() {
		t.Errorf("another route's hand-back: calls %d, headers %v; want Node's", node.calls, w.Header())
	}
}
