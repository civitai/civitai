package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/donationgoal"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// shownCase is the golden fixture `cached-goal-shown` (a cached goal, its timed gate live).
func shownCase(t *testing.T) donationGoalFixture {
	t.Helper()
	for _, fx := range loadDonationGoalFixtures(t) {
		if fx.Name == "cached-goal-shown" {
			return fx
		}
	}
	t.Fatal("no donation-goal fixture cached-goal-shown")
	return donationGoalFixture{}
}

// replicaCalls is how many statements the server's replica answered.
func replicaCalls(s *Server) int { return len(s.DonationGoal.Replica.(*testkit.DB).Calls) }

// Off (the default), every request is the `donation-goal-off` fallback, proxied as it came with nothing
// read; on without the cache, the replica or the resolver, `donation-goal-unconfigured`.
func TestDonationGoalOffAndUnconfigured(t *testing.T) {
	fx := shownCase(t)
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeDonationGoal = false }, "donation-goal-off"},
		{"no deps", func(s *Server) { s.DonationGoal = nil }, "donation-goal-unconfigured"},
		{"no cache", func(s *Server) { s.DonationGoal.Cache = nil }, "donation-goal-unconfigured"},
		{"no cache client", func(s *Server) { s.DonationGoal.Cache.Redis = nil }, "donation-goal-unconfigured"},
		{"no replica", func(s *Server) { s.DonationGoal.Replica = nil }, "donation-goal-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "donation-goal-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := donationGoalServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, donationGoalRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil))
		if up.calls != 1 || rdb.Calls != 0 || len(db.used) != 0 {
			t.Errorf("%s: proxied %d times, %d cache reads, lookups %v; want 1, none, none", k.name, up.calls, rdb.Calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointDonationGoal, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before anything is read: signed out, a verified
// crawler, a banned session, an API key's user, a moderator (Node answers a moderator every goal).
func TestDonationGoalViewerHandBacks(t *testing.T) {
	fx := shownCase(t)
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"signed out", nil, nil, ReasonDonationGoalSignedOut},
		{"verified crawler", &auth.SessionUser{ID: 7}, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7, Banned: true}, nil, "donation-goal-banned"},
		{"API key", &auth.SessionUser{ID: 7, APIKey: true}, nil, "donation-goal-api-key"},
		{"moderator", &auth.SessionUser{ID: 7, IsModerator: true}, nil, ReasonDonationGoalModerator},
	} {
		s, rdb, _, _ := donationGoalServer(t, prometheus.NewRegistry(), fx)
		r := donationGoalRequest(fx.Request.Input, k.user, k.headers)
		_, err := s.computeDonationGoal(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if rdb.Calls != 0 || replicaCalls(s) != 0 {
			t.Errorf("%s: %d cache reads, %d statements; want none", k.name, rdb.Calls, replicaCalls(s))
		}
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before anything is read;
// so is any method but GET.
func TestDonationGoalInputHandBacks(t *testing.T) {
	fx := shownCase(t)
	for in, reason := range map[string]string{
		`{"json":{}}`:                          "input-invalid",
		`{"json":{"id":"501"}}`:                "input-invalid",
		`{"json":{"id":null}}`:                 "input-invalid",
		`{"json":{"id":[501]}}`:                "input-invalid",
		`{"json":{"id":501,"x":1}}`:            "input-unknown-key",
		`{"json":{"id":0}}`:                    donationgoal.ReasonID,
		`{"json":{"id":-3}}`:                   donationgoal.ReasonID,
		`{"json":{"id":501.5}}`:                donationgoal.ReasonID,
		`{"json":{"id":2147483648}}`:           donationgoal.ReasonID,
		`{"json":{"id":0.5,"authed":true}}`:    donationgoal.ReasonID,
		`{"json":{"authed":true,"id":"x"}}`:    "input-invalid",
		`{"json":{"ids":[501],"authed":true}}`: "input-unknown-key",
	} {
		s, rdb, _, _ := donationGoalServer(t, prometheus.NewRegistry(), fx)
		r := donationGoalRequest(in, &auth.SessionUser{ID: 7}, nil)
		_, err := s.computeDonationGoal(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if rdb.Calls != 0 || replicaCalls(s) != 0 {
			t.Errorf("%s: %d cache reads, %d statements; want none", in, rdb.Calls, replicaCalls(s))
		}
	}
	s, _, _, _ := donationGoalServer(t, prometheus.NewRegistry(), fx)
	r := donationGoalRequest(fx.Request.Input, &auth.SessionUser{ID: 7}, nil)
	r.Method = http.MethodPost
	if _, err := s.computeDonationGoal(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// Through the public route, the shapes donationgoal.Serve hands back are proxied as they came, counted
// by name: the model's owner (Node answers them every goal), and a goal entry filed under another id.
func TestDonationGoalServeHandBacksProxied(t *testing.T) {
	defer clock.Reset()
	fx := shownCase(t)
	clock.Freeze(fixtureTime(t, fx.Now))
	for _, k := range []struct {
		name   string
		user   *auth.SessionUser
		mutate func(*testkit.Redis)
		reason string
	}{
		{"the owner", &auth.SessionUser{ID: fx.Rows.Visibility.Model.UserID}, func(*testkit.Redis) {}, donationgoal.ReasonOwner},
		{"an entry under another id", &auth.SessionUser{ID: fx.Viewer.ID}, func(rdb *testkit.Redis) {
			rdb.SetString(donationgoal.KeyGoals+":501", jspack.Pack(jspack.O("modelVersionId", 502.0, "goal", nil)))
		}, donationgoal.ReasonCacheID},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := donationGoalServer(t, reg, fx)
		k.mutate(rdb)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, donationGoalRequest(fx.Request.Input, k.user, nil))
		if up.calls != 1 || len(db.used) != 0 || w.Header().Get(ServedByHeader) != ServedByNode {
			t.Errorf("%s: proxied %d times (served by %q), lookups %v; want 1, node, none", k.name, up.calls, w.Header().Get(ServedByHeader), db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointDonationGoal, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}
