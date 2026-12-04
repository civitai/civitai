package server

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/storylineposts"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// storylinePostsCase is the golden fixture called name.
func storylinePostsCase(t *testing.T, name string) storylinePostsFixture {
	t.Helper()
	for _, fx := range loadStorylinePostsFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no storyline-posts fixture %s", name)
	return storylinePostsFixture{}
}

// Off (the default), every request is the `storyline-posts-off` fallback, proxied as it came with
// nothing read; on without the deps, the replica or the resolver, `storyline-posts-unconfigured`.
func TestStorylinePostsOffAndUnconfigured(t *testing.T) {
	fx := storylinePostsCase(t, "visible-ordered")
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeStorylinePosts = false }, "storyline-posts-off"},
		{"no deps", func(s *Server) { s.StorylinePosts = nil }, "storyline-posts-unconfigured"},
		{"no replica", func(s *Server) { s.StorylinePosts.Replica = nil }, "storyline-posts-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "storyline-posts-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := storylinePostsServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, storylinePostsRequest(fx.Request.Host, fx.Request.Input, fx.viewer(), nil))
		if up.calls != 1 || rdb.Calls != 0 || len(db.used) != 0 {
			t.Errorf("%s: proxied %d times, %d cache reads, statements %v; want 1, none, none", k.name, up.calls, rdb.Calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointStorylinePosts, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers and states not answered here are handed back before any statement or cache read: signed
// out, a verified crawler, a banned session, an API key's user, a moderator, the `storylines` flag off,
// unreadable or not wired, `kysely-hot-reads-8` not known to be on (or not wired), and no level sent
// where nothing caps it from a session whose saved level is unreadable. A level sent, or a capped
// domain, does not read the saved level.
func TestStorylinePostsViewerHandBacks(t *testing.T) {
	fx := storylinePostsCase(t, "visible-ordered")
	absent := `{"json":{"postIds":[612,611,613,699,611]}}`
	unread := &auth.SessionUser{ID: 7001, BrowsingPrefsUnread: true}
	for _, k := range []struct {
		name    string
		host    string
		input   string
		user    *auth.SessionUser
		headers map[string]string
		mutate  func(*Server)
		reason  string // "" = served
	}{
		{"signed out", "", "", nil, nil, nil, ReasonStorylinePostsSignedOut},
		{"verified crawler", "", "", fx.viewer(), map[string]string{verifiedBotHeader: "googlebot"}, nil, "verified-bot"},
		{"banned", "", "", &auth.SessionUser{ID: 7001, Banned: true}, nil, nil, "storyline-posts-banned"},
		{"API key", "", "", &auth.SessionUser{ID: 7001, APIKey: true}, nil, nil, "storyline-posts-api-key"},
		{"moderator", "", "", &auth.SessionUser{ID: 7001, IsModerator: true}, nil, nil, "storyline-posts-moderator"},
		{"flag off", "", "", fx.viewer(), nil, func(s *Server) { s.StorylinesReader = &stubUserFlag{on: false} }, ReasonStorylinePostsFlagOff},
		{"flag unreadable", "", "", fx.viewer(), nil, func(s *Server) { s.StorylinesReader = &stubUserFlag{err: errors.New("flipt down")} }, ReasonStorylinePostsFlagUnknown},
		{"flag not wired", "", "", fx.viewer(), nil, func(s *Server) { s.StorylinesReader = nil }, ReasonStorylinePostsFlagUnknown},
		{"kysely off", "", "", fx.viewer(), nil, func(s *Server) { s.StorylinePosts.Kysely = func() bool { return false } }, ReasonStorylinePostsKyselyOff},
		{"kysely not wired", "", "", fx.viewer(), nil, func(s *Server) { s.StorylinePosts.Kysely = nil }, ReasonStorylinePostsKyselyOff},
		{"saved level unreadable", "", absent, unread, nil, nil, ReasonStorylinePostsLevelPrefsUnread},
		{"saved level unreadable, level sent", "", "", unread, nil, nil, ""},
		{"saved level unreadable, capped domain", "green.example.test", absent, unread, nil, nil, ""},
	} {
		s, rdb, _, db := storylinePostsServer(t, prometheus.NewRegistry(), fx)
		if k.mutate != nil {
			k.mutate(s)
		}
		host, input := fx.Request.Host, fx.Request.Input
		if k.host != "" {
			host = k.host
		}
		if k.input != "" {
			input = k.input
		}
		r := storylinePostsRequest(host, input, k.user, k.headers)
		_, err := s.computeStorylinePosts(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason || (k.reason == "" && err != nil) {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if k.reason != "" && (rdb.Calls != 0 || len(db.used) != 0) {
			t.Errorf("%s: %d cache reads, statements %v; want none", k.name, rdb.Calls, db.used)
		}
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before anything is read;
// so is any method but GET.
func TestStorylinePostsInputHandBacks(t *testing.T) {
	fx := storylinePostsCase(t, "visible-ordered")
	for in, reason := range map[string]string{
		`{"json":{}}`:                                         "input-invalid",
		`{"json":{"postIds":"1"}}`:                            "input-invalid",
		`{"json":{"postIds":[0]}}`:                            "input-invalid",
		`{"json":{"postIds":[1.5]}}`:                          "input-invalid",
		`{"json":{"postIds":[9007199254740992]}}`:             "input-invalid",
		`{"json":{"postIds":[1],"browsingLevel":-1}}`:         "input-invalid",
		`{"json":{"postIds":[1],"browsingLevel":"31"}}`:       "input-invalid",
		`{"json":{"postIds":[1],"browsingLevel":null}}`:       "input-invalid",
		`{"json":{"postIds":[1],"browsingLevel":2147483648}}`: "input-invalid",
		`{"json":{"postIds":[1],"x":1}}`:                      "input-unknown-key",
		`{"json":{"postIds":[2147483648]}}`:                   storylineposts.ReasonID,
	} {
		s, rdb, _, db := storylinePostsServer(t, prometheus.NewRegistry(), fx)
		r := storylinePostsRequest(fx.Request.Host, in, fx.viewer(), nil)
		_, err := s.computeStorylinePosts(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if rdb.Calls != 0 || len(db.used) != 0 {
			t.Errorf("%s: %d cache reads, statements %v; want none", in, rdb.Calls, db.used)
		}
	}
	s, _, _, _ := storylinePostsServer(t, prometheus.NewRegistry(), fx)
	r := storylinePostsRequest(fx.Request.Host, fx.Request.Input, fx.viewer(), nil)
	r.Method = http.MethodPost
	if _, err := s.computeStorylinePosts(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// A viewer whose hidden-preferences hash is not cached is handed back through the public route,
// proxied, once the chapters say the answer depends on it; with no chapter it is never read.
func TestStorylinePostsHiddenPrefsMissHandedBack(t *testing.T) {
	for _, k := range []struct {
		fixture string
		reason  string
	}{
		{"visible-ordered", storylineposts.ReasonHiddenPrefsMiss},
		{"no-chapters", ""},
	} {
		fx := storylinePostsCase(t, k.fixture)
		fx.Redis.HiddenPrefs.Fields = map[string]string{}
		reg := prometheus.NewRegistry()
		s, rdb, up, _ := storylinePostsServer(t, reg, fx)
		rdb.SetHash(fx.Redis.HiddenPrefs.Key, nil)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, storylinePostsRequest(fx.Request.Host, fx.Request.Input, fx.viewer(), nil))
		if k.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 {
				t.Errorf("%s: status %d, proxied %d times; want served", k.fixture, w.Code, up.calls)
			}
			continue
		}
		if up.calls != 1 {
			t.Errorf("%s: proxied %d times, want 1", k.fixture, up.calls)
		}
		l := map[string]string{"feed_endpoint": EndpointStorylinePosts, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.fixture, l, v)
		}
	}
}

// A failed statement is an error, not an answer: the request is handed back as `error`.
func TestStorylinePostsStatementErrorHandsBack(t *testing.T) {
	fx := storylinePostsCase(t, "visible-ordered")
	reg := prometheus.NewRegistry()
	s, _, up, _ := storylinePostsServer(t, reg, fx)
	s.StorylinePosts.Replica = &testkit.DB{Routes: []testkit.Route{{Match: "", Rows: func([]any) (*testkit.Rows, error) {
		return nil, errors.New("replica down")
	}}}}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, storylinePostsRequest(fx.Request.Host, fx.Request.Input, fx.viewer(), nil))
	if up.calls != 1 {
		t.Errorf("proxied %d times, want 1", up.calls)
	}
	l := map[string]string{"feed_endpoint": EndpointStorylinePosts, "mode": "serve", "reason": "error"}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("fallback%v = %v, want 1", l, v)
	}
}
