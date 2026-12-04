package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
)

func userCreatorCaseNamed(t *testing.T, name string) userCreatorCase {
	t.Helper()
	for _, c := range loadUserCreatorGolden(t) {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("no user-creator case %q", name)
	return userCreatorCase{}
}

// Off (the default), every request is the `user-creator-off` fallback, proxied as it came with nothing
// read; on without the cache, `user-creator-unconfigured`.
func TestUserCreatorOffAndUnconfigured(t *testing.T) {
	c := userCreatorCaseNamed(t, "full")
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
	c := userCreatorCaseNamed(t, "full")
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
	c := userCreatorCaseNamed(t, "full")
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
	c := userCreatorCaseNamed(t, "full")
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
