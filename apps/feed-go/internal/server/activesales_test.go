package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/activesales"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// missesCase is the golden fixture `misses-looked-up` (a cache hit, a debounce marker, two absent ids).
func missesCase(t *testing.T) activeSalesFixture {
	t.Helper()
	for _, fx := range loadActiveSalesFixtures(t) {
		if fx.Name == "misses-looked-up" {
			return fx
		}
	}
	t.Fatal("no active-sales fixture misses-looked-up")
	return activeSalesFixture{}
}

// Off (the default), every request is the `active-sales-off` fallback, proxied as it came with nothing
// read; on without the cache, the replica or the resolver, `active-sales-unconfigured`.
func TestActiveSalesOffAndUnconfigured(t *testing.T) {
	fx := missesCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeActiveSales = false }, "active-sales-off"},
		{"no deps", func(s *Server) { s.ActiveSales = nil }, "active-sales-unconfigured"},
		{"no cache", func(s *Server) { s.ActiveSales.Cache = nil }, "active-sales-unconfigured"},
		{"no replica", func(s *Server) { s.ActiveSales.Replica = nil }, "active-sales-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "active-sales-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := activeSalesServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, activeSalesRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil))
		if up.calls != 1 || rdb.Calls != 0 || db.used != 0 {
			t.Errorf("%s: proxied %d times, %d cache reads, %d lookups; want 1, none, none", k.name, up.calls, rdb.Calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointActiveSales, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before anything is read: signed out, a verified
// crawler, a banned session, an API key's user. A moderator is served (TestActiveSalesGolden).
func TestActiveSalesViewerHandBacks(t *testing.T) {
	fx := missesCase(t)
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"signed out", nil, nil, ReasonActiveSalesSignedOut},
		{"verified crawler", &auth.SessionUser{ID: 7}, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7, Banned: true}, nil, "active-sales-banned"},
		{"API key", &auth.SessionUser{ID: 7, APIKey: true}, nil, "active-sales-api-key"},
	} {
		s, rdb, _, db := activeSalesServer(t, prometheus.NewRegistry(), fx)
		r := activeSalesRequest(fx.Request.Input, k.user, k.headers)
		_, err := s.computeActiveSales(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if rdb.Calls != 0 || db.used != 0 {
			t.Errorf("%s: %d cache reads, %d lookups; want none", k.name, rdb.Calls, db.used)
		}
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before anything is read;
// so is any method but GET.
func TestActiveSalesInputHandBacks(t *testing.T) {
	fx := missesCase(t)
	for in, reason := range map[string]string{
		`{"json":{}}`:                           "input-invalid",
		`{"json":{"ids":"1"}}`:                  "input-invalid",
		`{"json":{"ids":["1"]}}`:                "input-invalid",
		`{"json":{"ids":[1],"x":1}}`:            "input-unknown-key",
		`{"json":{"ids":[0]}}`:                  activesales.ReasonID,
		`{"json":{"ids":[1.5]}}`:                activesales.ReasonID,
		`{"json":{"ids":[2147483648]}}`:         activesales.ReasonID,
		`{"json":{"ids":[3,-4],"authed":true}}`: activesales.ReasonID,
	} {
		s, rdb, _, db := activeSalesServer(t, prometheus.NewRegistry(), fx)
		r := activeSalesRequest(in, &auth.SessionUser{ID: 7}, nil)
		_, err := s.computeActiveSales(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if rdb.Calls != 0 || db.used != 0 {
			t.Errorf("%s: %d cache reads, %d lookups; want none", in, rdb.Calls, db.used)
		}
	}
	s, _, _, _ := activeSalesServer(t, prometheus.NewRegistry(), fx)
	r := activeSalesRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil)
	r.Method = http.MethodPost
	if _, err := s.computeActiveSales(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// An entry filed under one id that names another is handed back through the public route, proxied,
// before the lookup runs.
func TestActiveSalesEntryUnderAnotherIDHandedBack(t *testing.T) {
	defer clock.Reset()
	clock.Freeze(time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC))
	fx := missesCase(t)
	reg := prometheus.NewRegistry()
	s, rdb, up, db := activeSalesServer(t, reg, fx)
	rdb.SetString(s.ActiveSales.Cache.Prefix+activesales.Key+":40", jspack.Pack(jspack.O("modelId", 41.0, "notFound", true)))
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, activeSalesRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil))
	if up.calls != 1 || db.used != 0 {
		t.Errorf("proxied %d times, %d lookups; want 1 and none", up.calls, db.used)
	}
	l := map[string]string{"feed_endpoint": EndpointActiveSales, "mode": "serve", "reason": activesales.ReasonCacheID}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("fallback%v = %v, want 1", l, v)
	}
}
