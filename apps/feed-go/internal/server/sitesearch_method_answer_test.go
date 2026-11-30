package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
)

// FEED_GO_SEARCH_ANSWER_METHOD: `/api/search/[...path]` is MixedAuthEndpoint(handler, ['POST'])
// (src/pages/api/search/[...path].ts, src/server/utils/endpoint-helpers.ts). The wrapper sets the Vary,
// then addCorsHeaders' CORS headers (Allow-Methods `POST`), answers OPTIONS with the preflight's
// `res.status(200).end()` (Access-Control-Max-Age 7200, no body, so no ETag), and any other method with
// `res.status(405).json({ error: 'Method not allowed' })` (res.json: Next's ETag and JSON
// Content-Type). Both come before the wrapper's Cache-Control write and before the handler, so neither
// carries a Cache-Control (the route is outside the proxy matcher: no API-policy default either) and a
// blocked region gets them too (the handler applies the API policy). The only next.config header on the
// path is X-Frame-Options (configheaders.json). Observed on the live route 2026-11-29 (GET, HEAD and
// OPTIONS on `/api/search/<name>.mp4`): exactly these headers, the same ETag, no app Cache-Control.
// Red before the change: every one of these was proxied as `method`.

// searchCORS are the headers every search fixed answer carries, plus extra.
func searchCORS(extra map[string]string) map[string]string {
	h := map[string]string{
		"x-frame-options":              "DENY",
		"vary":                         "Authorization",
		"access-control-allow-origin":  "*",
		"access-control-allow-headers": "Authorization, Content-Type, *",
		"access-control-allow-methods": "POST",
	}
	for k, v := range extra {
		h[k] = v
	}
	return h
}

var (
	searchNotAllowed = searchCORS(map[string]string{"etag": methodNotAllowedETag, "content-type": "application/json; charset=utf-8"})
	searchPreflight  = searchCORS(map[string]string{"access-control-max-age": "7200"})
)

// searchMethodRequest is a bodyless request to the public search route, from an address the rate
// limit could key (so a hand-back is never for the want of one).
func searchMethodRequest(method, target string, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), method, target, nil)
	r.Host = "red.example.test"
	r.Header.Set("Cf-Connecting-Ip", "192.0.2.7")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	return r
}

func TestServeSearchAnswerMethod(t *testing.T) {
	if config.LoadSiteSearch().AnswerMethod || (&Server{}).SearchAnswerMethod {
		t.Fatal("FEED_GO_SEARCH_ANSWER_METHOD is on by default")
	}
	cases := []struct {
		name, method, target string
		headers              map[string]string
		status               int
		want                 map[string]string
		body                 string
	}{
		// The production shape: a client GETs a media file name under the route.
		{"GET .mp4", http.MethodGet, "/api/search/clip_00029.mp4", nil, 405, searchNotAllowed, methodNotAllowedBody},
		{"GET .webm with a query", http.MethodGet, "/api/search/a-1.webm?x=1", nil, 405, searchNotAllowed, methodNotAllowedBody},
		{"GET multi-search", http.MethodGet, "/api/search/multi-search", nil, 405, searchNotAllowed, methodNotAllowedBody},
		{"GET an index search, session cookie", http.MethodGet, "/api/search/indexes/models_v9/search",
			map[string]string{"Cookie": "__Secure-civ-token=x"}, 405,
			searchCORS(map[string]string{"vary": "Authorization, Cookie", "etag": methodNotAllowedETag, "content-type": "application/json; charset=utf-8"}),
			methodNotAllowedBody},
		{"DELETE with a bearer", http.MethodDelete, "/api/search/multi-search",
			map[string]string{"Authorization": "Bearer k"}, 405,
			searchCORS(map[string]string{"vary": "Authorization, Cookie", "etag": methodNotAllowedETag, "content-type": "application/json; charset=utf-8"}),
			methodNotAllowedBody},
		{"PATCH", http.MethodPatch, "/api/search/multi-search", nil, 405, searchNotAllowed, methodNotAllowedBody},
		{"PUT with a token query", http.MethodPut, "/api/search/multi-search?token=t", nil, 405,
			searchCORS(map[string]string{"vary": "Authorization, Cookie", "etag": methodNotAllowedETag, "content-type": "application/json; charset=utf-8"}),
			methodNotAllowedBody},
		{"OPTIONS", http.MethodOptions, "/api/search/multi-search", nil, 200, searchPreflight, ""},
		{"OPTIONS with a cookie", http.MethodOptions, "/api/search/indexes/models_v9/search",
			map[string]string{"Cookie": "__Secure-civ-token=x"}, 200,
			searchCORS(map[string]string{"vary": "Authorization, Cookie", "access-control-max-age": "7200"}), ""},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, up, rate, node := searchServer(t, reg, true)
		s.SearchAnswerMethod = true
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchMethodRequest(c.method, c.target, c.headers))
		checkAnswer(t, c.name, w, c.status, c.want, c.body)
		if node.calls != 0 || len(up.calls) != 0 || rate.count("site-search:rate-limit:ip:192.0.2.7") != 0 {
			t.Errorf("%s: proxied %d, backend calls %d, rate window %d, want none", c.name, node.calls, len(up.calls),
				rate.count("site-search:rate-limit:ip:192.0.2.7"))
		}
		if n := fixedCount(t, reg, EndpointSearch); n != 1 {
			t.Errorf("%s: fixed_answer = %v, want 1", c.name, n)
		}
		if n := fallbackCount(t, reg, "method"); n != 0 {
			t.Errorf("%s: method fallbacks = %v, want 0", c.name, n)
		}
		// The 405's body is 30 bytes (methodNotAllowedBody); a preflight's `end()` writes none.
		wantLen := "0"
		if c.body != "" {
			wantLen = "30"
		}
		if got := w.Header().Get("Content-Length"); got != wantLen {
			t.Errorf("%s: Content-Length %q, want %s", c.name, got, wantLen)
		}

		// Off: the `method` fallback, proxied as it came, nothing computed.
		reg = prometheus.NewRegistry()
		s, up, _, node = searchServer(t, reg, true)
		w = httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchMethodRequest(c.method, c.target, c.headers))
		if w.Code != http.StatusTeapot || node.calls != 1 || len(up.calls) != 0 || fallbackCount(t, reg, "method") != 1 ||
			fixedCount(t, reg, EndpointSearch) != 0 {
			t.Errorf("%s off: code=%d proxied=%d backend=%d, want 418, 1, 0 and one method fallback", c.name, w.Code, node.calls, len(up.calls))
		}
	}
}

// The 405 carries Next's ETag, so a conditional request it satisfies is Next's 304 (sendEtagResponse,
// whatever the status set); a HEAD's 405 is the same answer (net/http writes no body for HEAD on the
// wire; Node keeps the Content-Length). A blocked region gets the wrapper's answer too: the API policy
// runs inside the handler, after it.
func TestServeSearchAnswerMethodConditionalHeadAndRegion(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _, node := searchServer(t, reg, true)
	s.SearchAnswerMethod = true
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchMethodRequest(http.MethodGet, "/api/search/x.mp4", map[string]string{"If-None-Match": methodNotAllowedETag}))
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 || w.Header().Get("ETag") != methodNotAllowedETag {
		t.Fatalf("conditional 405: code=%d body=%q etag=%q, want 304, empty, %s", w.Code, w.Body.String(), w.Header().Get("ETag"), methodNotAllowedETag)
	}
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchMethodRequest(http.MethodGet, "/api/search/x.mp4", map[string]string{"If-None-Match": `"other"`}))
	if w.Code != http.StatusMethodNotAllowed || w.Body.String() != methodNotAllowedBody {
		t.Fatalf("conditional, another ETag: code=%d body=%q, want the 405", w.Code, w.Body.String())
	}
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchMethodRequest(http.MethodHead, "/api/search/x.mp4", nil))
	if w.Code != http.StatusMethodNotAllowed || w.Header().Get("ETag") != methodNotAllowedETag || w.Header().Get("Content-Length") != "30" {
		t.Fatalf("HEAD: code=%d etag=%q length=%q, want 405, %s, 30", w.Code, w.Header().Get("ETag"), w.Header().Get("Content-Length"), methodNotAllowedETag)
	}
	s.RegionBlockRules, s.AnswerRegionBlocked = blockRules(t), true
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchMethodRequest(http.MethodGet, "/api/search/x.mp4", map[string]string{"cf-ipcountry": "GB"}))
	if w.Code != http.StatusMethodNotAllowed || w.Body.String() != methodNotAllowedBody {
		t.Fatalf("blocked region GET: code=%d body=%q, want the wrapper's 405", w.Code, w.Body.String())
	}
	if node.calls != 0 || fixedCount(t, reg, EndpointSearch) != 4 || fallbackCount(t, reg, "region-blocked") != 0 {
		t.Fatalf("proxied %d, fixed_answer %v, region-blocked %v, want 0, 4, 0", node.calls, fixedCount(t, reg, EndpointSearch),
			fallbackCount(t, reg, "region-blocked"))
	}
	// A POST from the blocked region is still the region-blocked hand-back.
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, map[string]string{"cf-ipcountry": "GB"}))
	if w.Code != http.StatusTeapot || fallbackCount(t, reg, "region-blocked") != 1 {
		t.Fatalf("blocked region POST: code=%d, want handed back as region-blocked", w.Code)
	}
}

// With the switch on, a non-POST request Next could answer otherwise is handed back, as it came, under
// a reason naming why: a method outside the answered set (Node's parser refuses a lowercase or unknown
// token before the app: search-method-method), a body Next's parser reads before the wrapper runs (a 400 or 413 first:
// search-method-body), a path Next does not route to this handler (the sibling `token` route, an empty
// or trailing-slash path Next redirects, an escaped segment: search-method-path), and a conditional
// request whose headers Next's fresh reads differently (search-method-conditional). A POST is computed
// as before.
func TestServeSearchAnswerMethodHandsBack(t *testing.T) {
	type req struct {
		name, method, target, body string
		headers                    map[string]string
		reason                     string
	}
	cases := []req{
		// Node's HTTP parser answers these itself (a 400, or a closed socket for CONNECT).
		{"lowercase get", "get", "/api/search/x.mp4", "", nil, "search-method-method"},
		{"an unknown token", "FOO", "/api/search/x.mp4", "", nil, "search-method-method"},
		{"CONNECT", http.MethodConnect, "/api/search/x.mp4", "", nil, "search-method-method"},
		// Reaches the wrapper in Node, but outside the answered set: handed back, not decided here.
		{"TRACE", http.MethodTrace, "/api/search/x.mp4", "", nil, "search-method-method"},
		{"GET with a body", http.MethodGet, "/api/search/x.mp4", `{"q":"a"}`, nil, "search-method-body"},
		{"OPTIONS with a body", http.MethodOptions, "/api/search/multi-search", `{}`, nil, "search-method-body"},
		{"GET, another charset", http.MethodGet, "/api/search/x.mp4", "", map[string]string{"Content-Type": "application/json; charset=utf-16"}, "search-method-body"},
		{"GET the token route", http.MethodGet, "/api/search/token", "", nil, "search-method-path"},
		{"OPTIONS the token route", http.MethodOptions, "/api/search/token", "", nil, "search-method-path"},
		{"GET the token route, other case", http.MethodGet, "/api/search/Token", "", nil, "search-method-path"},
		{"GET the bare prefix", http.MethodGet, "/api/search/", "", nil, "search-method-path"},
		{"GET a trailing slash", http.MethodGet, "/api/search/multi-search/", "", nil, "search-method-path"},
		{"GET an escaped slash", http.MethodGet, "/api/search/a%2Fb.mp4", "", nil, "search-method-path"},
		{"GET an empty segment", http.MethodGet, "/api/search/a//b.mp4", "", nil, "search-method-path"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, up, _, node := searchServer(t, reg, true)
		s.SearchAnswerMethod = true
		var r *http.Request
		if c.body != "" {
			r = httptest.NewRequestWithContext(context.Background(), c.method, c.target, strings.NewReader(c.body))
			r.Host = "red.example.test"
		} else {
			r = searchMethodRequest(c.method, c.target, c.headers)
		}
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		// The handler itself: ServeMux would redirect an unclean path before the route sees it.
		s.ServeSearchHTTP(w, r)
		if w.Code != http.StatusTeapot || node.calls != 1 || len(up.calls) != 0 {
			t.Errorf("%s: code=%d proxied=%d backend=%d, want handed back", c.name, w.Code, node.calls, len(up.calls))
		}
		if c.body != "" && (len(node.bodies) != 1 || node.bodies[0] != c.body) {
			t.Errorf("%s: proxied body %q, want %q", c.name, node.bodies, c.body)
		}
		if fallbackCount(t, reg, c.reason) != 1 || fallbackCount(t, reg, "method") != 0 || fixedCount(t, reg, EndpointSearch) != 0 {
			t.Errorf("%s: %s=%v method=%v fixed=%v, want 1, 0, 0", c.name, c.reason, fallbackCount(t, reg, c.reason),
				fallbackCount(t, reg, "method"), fixedCount(t, reg, EndpointSearch))
		}
	}

	// Two If-None-Match lines: Node joins them, Fresh would not read them as Next does.
	reg := prometheus.NewRegistry()
	s, _, _, node := searchServer(t, reg, true)
	s.SearchAnswerMethod = true
	r := searchMethodRequest(http.MethodGet, "/api/search/x.mp4", nil)
	r.Header.Add("If-None-Match", `"a"`)
	r.Header.Add("If-None-Match", methodNotAllowedETag)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "search-method-conditional") != 1 {
		t.Errorf("two If-None-Match lines: code=%d proxied=%d, want handed back as search-method-conditional", w.Code, node.calls)
	}
	// A preflight is not a conditional answer (no ETag): the same lines do not hand it back.
	r = searchMethodRequest(http.MethodOptions, "/api/search/x.mp4", nil)
	r.Header.Add("If-None-Match", `"a"`)
	r.Header.Add("If-None-Match", `"b"`)
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusOK || w.Header().Get("Access-Control-Max-Age") != "7200" {
		t.Errorf("conditional preflight: code=%d, want the 200", w.Code)
	}

	// A POST is untouched by the switch: computed and served.
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
	if w.Code != http.StatusOK || w.Body.String() != searchToolsHits {
		t.Errorf("POST with the switch on: code=%d body=%s, want the 200", w.Code, w.Body.String())
	}
}
