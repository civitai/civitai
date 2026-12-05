package server

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// generationDataCase is the golden fixture `offsite-a1111-cached`: an image another user owns, its
// resources cached, the blocked-by list read, the faces read for a mature viewer on the blue domain.
func generationDataCase(t *testing.T, name string) generationDataFixture {
	t.Helper()
	for _, fx := range loadGenerationDataFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no generation-data fixture %s", name)
	return generationDataFixture{}
}

func generationDataViewer(fx generationDataFixture) *auth.SessionUser {
	return &auth.SessionUser{ID: fx.Viewer.ID, ShowNsfw: fx.Viewer.ShowNsfw, BrowsingLevel: fx.Viewer.BrowsingLevel}
}

// Off (the default), every request is the `generation-data-off` fallback, proxied as it came with
// nothing read; on without the cache, the replica, the blocked-by reader or the resolver,
// `generation-data-unconfigured`.
func TestGenerationDataOffAndUnconfigured(t *testing.T) {
	fx := generationDataCase(t, "offsite-a1111-cached")
	for _, k := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeGenerationData = false }, "generation-data-off"},
		{"no deps", func(s *Server) { s.GenerationDataRoute = nil }, "generation-data-unconfigured"},
		{"no cache", func(s *Server) { s.GenerationDataRoute.Cache = nil }, "generation-data-unconfigured"},
		{"no replica", func(s *Server) { s.GenerationDataRoute.Replica = nil }, "generation-data-unconfigured"},
		{"no prefs", func(s *Server) { s.GenerationDataRoute.Prefs = nil }, "generation-data-unconfigured"},
		{"no resolver", func(s *Server) { s.Resolver = nil }, "generation-data-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := generationDataServer(t, reg, fx)
		k.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, generationDataViewer(fx), nil))
		if up.calls != 1 || rdb.Calls != 0 || len(db.used) != 0 {
			t.Errorf("%s: proxied %d times, %d cache reads, statements %v; want 1, none, none", k.name, up.calls, rdb.Calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v, want 1", k.name, l, v)
		}
	}
}

// The viewers not answered here are handed back before anything is read: signed out, a verified
// crawler, a banned session, an API key's user, a moderator, and any viewer whose music flag cannot be
// read (no reader, or a failed read).
func TestGenerationDataViewerHandBacks(t *testing.T) {
	fx := generationDataCase(t, "offsite-a1111-cached")
	for _, k := range []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		mutate  func(*Server)
		reason  string
	}{
		{"signed out", nil, nil, nil, ReasonGenerationDataSignedOut},
		{"verified crawler", &auth.SessionUser{ID: 7101}, map[string]string{verifiedBotHeader: "googlebot"}, nil, "verified-bot"},
		{"banned", &auth.SessionUser{ID: 7101, Banned: true}, nil, nil, "generation-data-banned"},
		{"API key", &auth.SessionUser{ID: 7101, APIKey: true}, nil, nil, ReasonGenerationDataAPIKey},
		{"moderator", &auth.SessionUser{ID: 7101, IsModerator: true}, nil, nil, ReasonGenerationDataModerator},
		{"no music reader", &auth.SessionUser{ID: 7101}, nil, func(s *Server) { s.Music = nil }, ReasonGenerationDataMusicUnknown},
		{"music read fails", &auth.SessionUser{ID: 7101}, nil, func(s *Server) { s.Music = &stubUserFlag{err: errors.New("flipt down")} }, ReasonGenerationDataMusicUnknown},
	} {
		s, rdb, _, db := generationDataServer(t, prometheus.NewRegistry(), fx)
		if k.mutate != nil {
			k.mutate(s)
		}
		r := generationDataRequest(fx.Host, fx.Request.Input, k.user, k.headers)
		_, err := s.computeGenerationData(r.Context(), r)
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
func TestGenerationDataInputHandBacks(t *testing.T) {
	fx := generationDataCase(t, "offsite-a1111-cached")
	for in, reason := range map[string]string{
		`{"json":{}}`:                          "input-invalid",
		`{"json":{"id":"1"}}`:                  "input-invalid",
		`{"json":{"id":null}}`:                 "input-invalid",
		`{"json":{"id":1,"type":"image"}}`:     "input-unknown-key",
		`{"json":{"id":0}}`:                    generationdata.ReasonID,
		`{"json":{"id":-3}}`:                   generationdata.ReasonID,
		`{"json":{"id":1.5,"authed":true}}`:    generationdata.ReasonID,
		`{"json":{"id":2147483648}}`:           generationdata.ReasonID,
		`{"json":{"id":5310001,"authed":"x"}}`: "",
	} {
		s, rdb, _, db := generationDataServer(t, prometheus.NewRegistry(), fx)
		r := generationDataRequest(fx.Host, in, generationDataViewer(fx), nil)
		_, err := s.computeGenerationData(r.Context(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", in, got, err, reason)
		}
		if reason != "" && (rdb.Calls != 0 || len(db.used) != 0) {
			t.Errorf("%s: %d cache reads, statements %v; want none", in, rdb.Calls, db.used)
		}
	}
	s, _, _, _ := generationDataServer(t, prometheus.NewRegistry(), fx)
	r := generationDataRequest(fx.Host, fx.Request.Input, generationDataViewer(fx), nil)
	r.Method = http.MethodPost
	if _, err := s.computeGenerationData(r.Context(), r); fallback.Reason(err) != "method" {
		t.Errorf("POST: %v, want the method fallback", err)
	}
}

// On the red site a viewer not shown the SFW face reads no faces (getServedModelNames' early return)
// and is answered with the stored names: here Node's own answer for the fixture, whose faces renamed
// nothing.
func TestGenerationDataRedSiteMatureViewerReadsNoFaces(t *testing.T) {
	fx := generationDataCase(t, "offsite-a1111-cached")
	reg := prometheus.NewRegistry()
	s, _, up, db := generationDataServer(t, reg, fx)
	s.Hosts = browsing.HostColors{"red": {"red.example"}}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, generationDataRequest("red.example", fx.Request.Input, generationDataViewer(fx), nil))
	body, _ := io.ReadAll(w.Body)
	if w.Code != http.StatusOK || string(body) != fx.Expect.SuperjsonBody || up.calls != 0 {
		t.Fatalf("status %d, proxied %d (reasons %v), body\n%s\nwant\n%s", w.Code, up.calls,
			endpointFallbackReasons(t, reg, EndpointGenerationData), body, fx.Expect.SuperjsonBody)
	}
	if db.used["faces"] != 0 || db.used["fields"] != 1 {
		t.Errorf("statements %v; want the fields once and no faces", db.used)
	}
}

// A viewer whose saved browsing level is unreadable is handed back where the faces are read (a
// domain showing mature content, resources cached), after the fields statement; with no resource to
// name, the level is never asked for.
func TestGenerationDataLevelPrefsUnread(t *testing.T) {
	fx := generationDataCase(t, "offsite-a1111-cached")
	reg := prometheus.NewRegistry()
	s, _, up, db := generationDataServer(t, reg, fx)
	user := generationDataViewer(fx)
	user.BrowsingPrefsUnread = true
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, nil))
	l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": ReasonGenerationDataLevelUnread}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
		t.Errorf("fallback%v = %v, proxied %d; want 1 and 1 (reasons %v)", l, v, up.calls, endpointFallbackReasons(t, reg, EndpointGenerationData))
	}
	if db.used["faces"] != 0 {
		t.Errorf("statements %v; want no faces read", db.used)
	}

	// No resources (a notFound marker): served, the level never read.
	nf := generationDataCase(t, "hidden-meta-no-resources")
	reg = prometheus.NewRegistry()
	s, _, up, _ = generationDataServer(t, reg, nf)
	user = generationDataViewer(nf)
	user.BrowsingPrefsUnread = true
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, generationDataRequest(nf.Host, nf.Request.Input, user, nil))
	if body, _ := io.ReadAll(w.Body); w.Code != http.StatusOK || up.calls != 0 || string(body) != nf.Expect.SuperjsonBody {
		t.Errorf("no resources: status %d, proxied %d, body %s; want Node's answer", w.Code, up.calls, body)
	}
}

// A resources-cache miss (no key) is handed back after the visibility statement and counted as a
// miss, before the fields statement; an entry filed under another id is handed back as such.
func TestGenerationDataResourcesCacheHandBacks(t *testing.T) {
	fx := generationDataCase(t, "offsite-a1111-cached")
	const key = generationdata.ResourcesKey + ":5310001"
	if _, ok := fx.Redis.Packed[key]; !ok {
		t.Fatalf("the fixture holds no %s", key)
	}
	for _, k := range []struct {
		name   string
		value  []byte // nil: no key
		reason string
		miss   float64
	}{
		{"no key", nil, generationdata.ReasonResourcesMiss, 1},
		{"a debounce marker", jspack.Pack(jspack.O("imageId", 5310001.0, "debounce", true)), generationdata.ReasonResourcesMiss, 1},
		{"another id", jspack.Pack(jspack.O("imageId", 1.0, "notFound", true)), generationdata.ReasonCacheID, 0},
	} {
		f := fx
		f.Redis.Packed = nil
		reg := prometheus.NewRegistry()
		s, rdb, up, db := generationDataServer(t, reg, f)
		if k.value != nil {
			rdb.SetString(key, k.value)
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, generationDataViewer(fx), nil))
		l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": k.reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
			t.Errorf("%s: fallback%v = %v, proxied %d; want 1 and 1 (reasons %v)", k.name, l, v, up.calls, endpointFallbackReasons(t, reg, EndpointGenerationData))
		}
		if db.used["fields"] != 0 {
			t.Errorf("%s: statements %v; want no fields statement", k.name, db.used)
		}
		if c := generationDataCacheCounts(t, reg); c[generationdata.CacheMiss] != k.miss {
			t.Errorf("%s: cache outcomes %v, want miss %v", k.name, c, k.miss)
		}
	}
}
