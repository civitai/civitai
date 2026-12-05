package server

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/votabletags"
)

// votableCase is the golden fixture name: an image another user owns, cached, the blocked-by list read.
func votableCase(t *testing.T, name string) votableFixture {
	t.Helper()
	for _, fx := range loadVotableFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no votable-tags fixture %s", name)
	return votableFixture{}
}

// Off (the default), every request is the `votable-tags-off` fallback, proxied as it came with nothing
// read; on without the cache, the replica, the blocked-by reader or the resolver,
// `votable-tags-unconfigured`.
func TestVotableTagsOffAndUnconfigured(t *testing.T) {
	fx := votableCase(t, "cached-wd-filter")
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeVotableTags = false }, "votable-tags-off"},
		{"no deps", func(s *Server) { s.VotableTags = nil }, "votable-tags-unconfigured"},
		{"no cache", func(s *Server) { s.VotableTags.Cache = nil }, "votable-tags-unconfigured"},
		{"no replica", func(s *Server) { s.VotableTags.Replica = nil }, "votable-tags-unconfigured"},
		{"no prefs", func(s *Server) { s.VotableTags.Prefs = nil }, "votable-tags-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "votable-tags-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := votableServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, votableRequest(fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID}, nil))
		if up.calls != 1 || rdb.Calls != 0 || len(db.used) != 0 {
			t.Errorf("%s: proxied %d times, %d cache reads, statements %v; want 1, none, none", k.name, up.calls, rdb.Calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointVotableTags, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before anything is read: signed out, a verified
// crawler, a banned session, an API key's user, a moderator, and any viewer whose music flag cannot be
// read (no reader, or a failed read).
func TestVotableTagsViewerHandBacks(t *testing.T) {
	fx := votableCase(t, "cached-wd-filter")
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		mutate  func(*Server)
		reason  string
	}{
		{"signed out", nil, nil, nil, ReasonVotableTagsSignedOut},
		{"verified crawler", &auth.SessionUser{ID: 7001}, map[string]string{verifiedBotHeader: "googlebot"}, nil, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7001, Banned: true}, nil, nil, "votable-tags-banned"},
		{"API key", &auth.SessionUser{ID: 7001, APIKey: true}, nil, nil, "votable-tags-api-key"},
		{"moderator", &auth.SessionUser{ID: 7001, IsModerator: true}, nil, nil, "votable-tags-moderator"},
		{"no music reader", &auth.SessionUser{ID: 7001}, nil, func(s *Server) { s.Music = nil }, ReasonVotableTagsMusicUnknown},
		{"music read fails", &auth.SessionUser{ID: 7001}, nil, func(s *Server) { s.Music = &stubUserFlag{err: errors.New("flipt down")} }, ReasonVotableTagsMusicUnknown},
	} {
		s, rdb, _, db := votableServer(t, prometheus.NewRegistry(), fx)
		if k.mutate != nil {
			k.mutate(s)
		}
		r := votableRequest(fx.Request.Input, k.user, k.headers)
		_, err := s.computeVotableTags(r.Context(), r)
		if got := fallback.Reason(err); got != k.reason {
			t.Errorf("%s: reason %q (%v), want %q", k.name, got, err, k.reason)
		}
		if rdb.Calls != 0 || len(db.used) != 0 {
			t.Errorf("%s: %d cache reads, statements %v; want none", k.name, rdb.Calls, db.used)
		}
	}
}

// Inputs the schema refuses, or this port does not answer, are handed back before anything is read;
// so is any method but GET.
func TestVotableTagsInputHandBacks(t *testing.T) {
	fx := votableCase(t, "cached-wd-filter")
	for in, reason := range map[string]string{
		`{"json":{}}`:                                      "input-invalid",
		`{"json":{"id":1}}`:                                "input-invalid",
		`{"json":{"id":1,"type":"post"}}`:                  "input-invalid",
		`{"json":{"id":"1","type":"image"}}`:               "input-invalid",
		`{"json":{"id":1,"type":"image","take":"5"}}`:      "input-invalid",
		`{"json":{"id":1,"type":"model","take":null}}`:     "input-invalid",
		`{"json":{"id":1,"type":"image","x":1}}`:           "input-unknown-key",
		`{"json":{"id":1,"type":"model"}}`:                 votabletags.ReasonModel,
		`{"json":{"id":0,"type":"image"}}`:                 votabletags.ReasonID,
		`{"json":{"id":1.5,"type":"image","authed":true}}`: votabletags.ReasonID,
		`{"json":{"id":2147483648,"type":"image"}}`:        votabletags.ReasonID,
		`{"json":{"id":1,"type":"image","take":5}}`:        votabletags.ReasonTake,
	} {
		s, rdb, _, db := votableServer(t, prometheus.NewRegistry(), fx)
		r := votableRequest(in, &auth.SessionUser{ID: 7001}, nil)
		_, err := s.computeVotableTags(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if rdb.Calls != 0 || len(db.used) != 0 {
			t.Errorf("%s: %d cache reads, statements %v; want none", in, rdb.Calls, db.used)
		}
	}
	s, _, _, _ := votableServer(t, prometheus.NewRegistry(), fx)
	r := votableRequest(fx.Request.Input, &auth.SessionUser{ID: 7001}, nil)
	r.Method = http.MethodPost
	if _, err := s.computeVotableTags(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// Another user's image whose viewer's blocked-by list is not cached, or cannot be read, is handed back
// through the public route and proxied, before the lookup.
func TestVotableTagsPrefsHandBacks(t *testing.T) {
	defer clock.Reset()
	clock.Freeze(time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC))
	fx := votableCase(t, "cached-wd-filter")
	for _, k := range []struct {
		name   string
		mutate func(*votableFixture)
		reason string
	}{
		{"not cached", func(f *votableFixture) { f.Redis.HiddenPrefs.Fields = nil }, votabletags.ReasonPrefsMiss},
		{"unreadable", func(f *votableFixture) {
			f.Redis.HiddenPrefs.Fields = map[string]string{"blocked-by-users-2": "wQ=="} // a msgpack never-used byte
		}, votabletags.ReasonPrefsMiss},
	} {
		f := fx
		k.mutate(&f)
		reg := prometheus.NewRegistry()
		s, _, up, db := votableServer(t, reg, f)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, votableRequest(f.Request.Input, &auth.SessionUser{ID: f.Viewer.ID}, nil))
		if up.calls != 1 || db.used["lookup"] != 0 {
			t.Errorf("%s: proxied %d times, statements %v; want 1 and no lookup", k.name, up.calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointVotableTags, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1 (reasons %v)", k.name, l, v, endpointFallbackReasons(t, reg, EndpointVotableTags))
		}
	}
	// A read error on the hash (not a miss) is the unread reason.
	reg := prometheus.NewRegistry()
	s, rdb, up, _ := votableServer(t, reg, fx)
	rdb.KeyErr = func(key string) error {
		if key == fx.Redis.HiddenPrefs.Key {
			return errors.New("shard down")
		}
		return nil
	}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, votableRequest(fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID}, nil))
	l := map[string]string{"feed_endpoint": EndpointVotableTags, "mode": "serve", "reason": votabletags.ReasonPrefsUnread}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
		t.Errorf("fallback%v = %v, proxied %d; want 1 and 1 (reasons %v)", l, v, up.calls, endpointFallbackReasons(t, reg, EndpointVotableTags))
	}
}

// An entry filed under the image's id that names another image is handed back through the public
// route and proxied, before the lookup runs.
func TestVotableTagsEntryUnderAnotherIDHandedBack(t *testing.T) {
	defer clock.Reset()
	clock.Freeze(time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC))
	fx := votableCase(t, "cached-wd-filter")
	reg := prometheus.NewRegistry()
	s, rdb, up, db := votableServer(t, reg, fx)
	rdb.SetString(votabletags.Key+":4310001", jspack.Pack(jspack.O("imageId", 4310002.0, "notFound", true)))
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, votableRequest(fx.Request.Input, &auth.SessionUser{ID: fx.Viewer.ID}, nil))
	if up.calls != 1 || db.used["lookup"] != 0 {
		t.Errorf("proxied %d times, statements %v; want 1 and no lookup", up.calls, db.used)
	}
	l := map[string]string{"feed_endpoint": EndpointVotableTags, "mode": "serve", "reason": votabletags.ReasonCacheID}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
		t.Errorf("fallback%v = %v, want 1 (reasons %v)", l, v, endpointFallbackReasons(t, reg, EndpointVotableTags))
	}
}
