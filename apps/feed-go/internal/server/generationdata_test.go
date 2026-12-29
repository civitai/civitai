package server

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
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
// crawler, a banned session, an API key's user, and a moderator.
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

// generationDataMediaURL is the media reference generationDataRatedFixture puts in the meta: a source
// image entry, which Node's withoutMediaReferences withholds from a viewer who may not see the media.
const generationDataMediaURL = "https://media.example/init-5310001.png"

// generationDataRatedFixture is `offsite-a1111-cached` (an image user 9101 owns, viewed by 7101) with
// the image rated nsfwLevel and its meta carrying generationDataMediaURL.
func generationDataRatedFixture(t *testing.T, nsfwLevel int) generationDataFixture {
	t.Helper()
	fx := generationDataCase(t, "offsite-a1111-cached")
	var vis, fields bool
	for i, st := range fx.Statements {
		switch st.Name {
		case "visibility":
			if len(st.Rows) != 1 || st.Columns[2] != "nsfwLevel" || st.Rows[0][1] != float64(9101) || fx.Viewer.ID != 7101 {
				t.Fatalf("visibility rows %v (columns %v), viewer %d; want one row of user 9101's image, viewed by 7101", st.Rows, st.Columns, fx.Viewer.ID)
			}
			row := append([]any(nil), st.Rows[0]...)
			row[2] = float64(nsfwLevel)
			fx.Statements[i].Rows = [][]any{row}
			vis = true
		case "fields":
			meta, ok := st.Rows[0][2].(string)
			end := strings.LastIndex(meta, "}")
			if st.Columns[2] != "meta" || !ok || end < 0 || strings.Contains(meta, "media.example") {
				t.Fatalf("fields meta %T (columns %v); want a JSON object without the media reference", st.Rows[0][2], st.Columns)
			}
			row := append([]any(nil), st.Rows[0]...)
			row[2] = meta[:end] + `,"Init image":{"url":"` + generationDataMediaURL + `"}` + meta[end:]
			fx.Statements[i].Rows = [][]any{row}
			fields = true
		}
	}
	if !vis || !fields {
		t.Fatalf("the fixture holds visibility %v, fields %v; want both", vis, fields)
	}
	return fx
}

// The domain cap is the request's. With FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED off, another user's
// image rated above it is handed back as generation-data-media-capped (Node withholds the meta's media
// references there) before its fields are read, never served with them; on, it is served without the
// media reference after one collection-manager read (not a manager). On the green host (SFW cap
// PG|PG13) an X image is capped; with no Host the request is held to PG, so even a PG13 image the green
// host serves is capped; on the blue host (no cap) the X image is served with its media reference,
// nothing asked. Ratings 8 (X) and 2 (PG13) and caps 3 (green), 1 (no Host) and 0 (blue) are pairwise
// distinct, so each case decides on its own bound.
func TestGenerationDataMediaCappedByDomain(t *testing.T) {
	for _, on := range []bool{false, true} {
		for _, k := range []struct {
			name      string
			host      string
			nsfwLevel int
			capped    bool
		}{
			{"green host, X image", "green.example", 8, true},
			{"no Host, X image", "", 8, true},
			{"no Host, PG13 image", "", 2, true},
			{"green host, PG13 image (control for no Host)", "green.example", 2, false},
			{"blue host, X image (control)", "blue.example", 8, false},
		} {
			name := fmt.Sprintf("%s (switch on %v)", k.name, on)
			fx := generationDataRatedFixture(t, k.nsfwLevel)
			reg := prometheus.NewRegistry()
			s, _, up, db := generationDataServer(t, reg, fx)
			s.GenerationDataRoute.MediaCapped = on
			managerReads := 0
			s.GenerationDataRoute.Replica = &testkit.DB{Routes: []testkit.Route{
				{Match: `"CollectionContributor"`, Rows: func([]any) (*testkit.Rows, error) {
					managerReads++
					return testkit.NewRows([]string{"managed"}, []any{false}), nil
				}},
				db.route(),
			}}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, generationDataRequest(k.host, fx.Request.Input, generationDataViewer(fx), nil))
			body, _ := io.ReadAll(w.Body)
			l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": generationdata.ReasonMediaCapped}
			capped, _ := metricValue(t, reg, "feed_go_fallback_total", l)
			leaked := strings.Contains(string(body), generationDataMediaURL)
			switch {
			case k.capped && !on:
				if capped != 1 || up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo || leaked {
					t.Errorf("%s: fallback%v = %v, proxied %d, served by %q, media reference in body %v; want 1, 1, not go, false (reasons %v)",
						name, l, capped, up.calls, w.Header().Get(ServedByHeader), leaked, endpointFallbackReasons(t, reg, EndpointGenerationData))
				}
				if db.used["visibility"] != 1 || db.used["fields"] != 0 || db.used["faces"] != 0 || managerReads != 0 {
					t.Errorf("%s: statements %v, %d manager reads; want the visibility statement once and nothing else", name, db.used, managerReads)
				}
			case k.capped && on:
				if w.Code != http.StatusOK || capped != 0 || up.calls != 0 || w.Header().Get(ServedByHeader) != ServedByGo || leaked || managerReads != 1 ||
					!strings.Contains(string(body), `"prompt":"a lighthouse at dusk, oil painting"`) {
					t.Errorf("%s: status %d, fallback%v = %v, proxied %d, served by %q, media reference in body %v, %d manager reads; want 200, 0, 0, go, false, 1 (reasons %v)",
						name, w.Code, l, capped, up.calls, w.Header().Get(ServedByHeader), leaked, managerReads, endpointFallbackReasons(t, reg, EndpointGenerationData))
				}
			default:
				if w.Code != http.StatusOK || capped != 0 || up.calls != 0 || w.Header().Get(ServedByHeader) != ServedByGo || !leaked || managerReads != 0 {
					t.Errorf("%s: status %d, fallback%v = %v, proxied %d, served by %q, media reference in body %v, %d manager reads; want 200, 0, 0, go, true, 0 (reasons %v)",
						name, w.Code, l, capped, up.calls, w.Header().Get(ServedByHeader), leaked, managerReads, endpointFallbackReasons(t, reg, EndpointGenerationData))
				}
			}
		}
	}
}

// With the lookup off (FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP, the default), a resources-cache miss
// (no key) is handed back after the visibility statement and counted as a miss, before the fields
// statement; an entry filed under another id is handed back as such. With it on, a debounce marker (a
// miss Node would not write back) is still handed back, after the fields statement, with no lookup.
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
		s.GenerationDataRoute.Resources = nil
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

	f := fx
	f.Redis.Packed = nil
	reg := prometheus.NewRegistry()
	s, rdb, up, db := generationDataServer(t, reg, f)
	if s.GenerationDataRoute.Resources == nil {
		t.Fatal("the harness has no lookup")
	}
	rdb.SetString(key, jspack.Pack(jspack.O("imageId", 5310001.0, "debounce", true)))
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, generationDataViewer(fx), nil))
	l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": generationdata.ReasonResourcesMiss}
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
		t.Errorf("lookup on, a debounce marker: fallback%v = %v, proxied %d; want 1 and 1 (reasons %v)", l, v, up.calls, endpointFallbackReasons(t, reg, EndpointGenerationData))
	}
	if db.used["fields"] != 1 || db.used["resources"] != 0 {
		t.Errorf("lookup on, a debounce marker: statements %v; want the fields statement and no lookup", db.used)
	}
	if c := generationDataCacheCounts(t, reg); c[generationdata.CacheMiss] != 1 || c[generationdata.CacheLookup] != 0 {
		t.Errorf("lookup on, a debounce marker: cache outcomes %v, want one miss", c)
	}
}

// generationDataOnSiteCount is feed_go_generation_data_on_site_total{switch, outcome}, which must be
// exported (seeded).
func generationDataOnSiteCount(t *testing.T, reg *prometheus.Registry, sw, outcome string) float64 {
	t.Helper()
	v, found := metricValue(t, reg, "feed_go_generation_data_on_site_total",
		map[string]string{"feed_endpoint": EndpointGenerationData, "switch": sw, "outcome": outcome})
	if !found {
		t.Fatalf("feed_go_generation_data_on_site_total{switch=%q,outcome=%q} is not exported", sw, outcome)
	}
	return v
}

// FEED_GO_GENERATION_DATA_ON_SITE on the public route and the SSR serve endpoint. Off (the default), an
// on-site image is handed back generation-data-on-site and proxied, as before, and counted under
// switch="off" as what it would have come to (served: the fixture's resources are cached). On, it is
// served here (200, served by go, nothing proxied) with `onSite: true` and displayKeys undefined, which
// superjson writes as a JSON null annotated `["undefined"]` in meta.values (the client reads undefined
// and computes the keys; Node's explicit null for a meta the graph cannot resolve carries no
// annotation), and counted under switch="on" as served.
func TestGenerationDataOnSiteSwitch(t *testing.T) {
	fx := generationDataOnSite(t, generationDataCase(t, "offsite-a1111-cached"))
	for _, on := range []bool{false, true} {
		sw := generationdata.OnSiteSwitchOff
		if on {
			sw = generationdata.OnSiteSwitchOn
		}
		// The public route.
		reg := prometheus.NewRegistry()
		s, _, up, db := generationDataServer(t, reg, fx)
		s.GenerationDataRoute.OnSite = on
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, generationDataViewer(fx), nil))
		handedBack, _ := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": EndpointGenerationData,
			"mode": "serve", "reason": generationdata.ReasonOnSite})
		if on {
			body := w.Body.String()
			if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 || handedBack != 0 {
				t.Errorf("on: status %d served by %q, proxied %d, on-site hand-backs %v; want 200 go 0 0 (reasons %v)",
					w.Code, w.Header().Get(ServedByHeader), up.calls, handedBack, endpointFallbackReasons(t, reg, EndpointGenerationData))
			}
			if !strings.Contains(body, `"onSite":true`) || !strings.Contains(body, `"prompt":"on site"`) || !undefinedDisplayKeys(body) {
				t.Errorf("on: body %s; want onSite true, the on-site meta and displayKeys undefined", body)
			}
		} else if up.calls != 1 || handedBack != 1 || db.used["fields"] != 1 {
			t.Errorf("off: proxied %d, on-site hand-backs %v, statements %v; want 1, 1 and the fields read once", up.calls, handedBack, db.used)
		}
		if v := generationDataOnSiteCount(t, reg, sw, generationdata.OnSiteServed); v != 1 {
			t.Errorf("%s: on_site{%s,served} = %v, want 1", sw, sw, v)
		}
		other := generationdata.OnSiteSwitchOn
		if on {
			other = generationdata.OnSiteSwitchOff
		}
		if v := generationDataOnSiteCount(t, reg, other, generationdata.OnSiteServed); v != 0 {
			t.Errorf("%s: on_site{%s,served} = %v, want 0", sw, other, v)
		}

		// The SSR serve endpoint, from the same deps.
		reg = prometheus.NewRegistry()
		s, _, _, _ = generationDataServer(t, reg, fx)
		s.GenerationDataRoute.OnSite = on
		s.GenerationDataServeSSR = true
		w = postGenerationDataSSR(t, s, fx, goldenSSRViewer(fx), generationDataPageHeaders(fx))
		if on {
			if body := w.Body.String(); w.Code != http.StatusOK || !strings.Contains(body, `"onSite":true`) || !undefinedDisplayKeys(body) {
				t.Errorf("ssr on: %d %s; want 200 with onSite true and displayKeys undefined", w.Code, body)
			}
		} else if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != generationdata.ReasonOnSite {
			t.Errorf("ssr off: %d reason %q; want 204 %s", w.Code, w.Header().Get(HandbackReasonHeader), generationdata.ReasonOnSite)
		}
		if v := generationDataOnSiteCount(t, reg, sw, generationdata.OnSiteServed); v != 1 {
			t.Errorf("ssr %s: on_site{%s,served} = %v, want 1", sw, sw, v)
		}
	}
}

// undefinedDisplayKeys reports whether a superjson body carries displayKeys as undefined: a JSON null
// with the `undefined` annotation, once each.
func undefinedDisplayKeys(body string) bool {
	return strings.Count(body, `"displayKeys":null`) == 1 && strings.Count(body, `"displayKeys":["undefined"]`) == 1
}

// Every outcome is seeded at 0 on both switch states, the route's level reason with them; nothing else.
func TestGenerationDataOnSiteSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	want := []string{"served", "lookup-unread", "error", "generation-data-resources-miss",
		"generation-data-resources-lookup-failed", "generation-data-cache-value", "generation-data-meta-value",
		"generation-data-value", "generation-data-level-prefs-unread"}
	for _, sw := range []string{"off", "on"} {
		for _, o := range want {
			if v := generationDataOnSiteCount(t, reg, sw, o); v != 0 {
				t.Errorf("on_site{%s,%s} = %v, want a 0 series", sw, o, v)
			}
		}
	}
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() == "feed_go_generation_data_on_site_total" && len(mf.GetMetric()) != 2*len(want) {
			t.Errorf("%d series, want %d", len(mf.GetMetric()), 2*len(want))
		}
	}
}
