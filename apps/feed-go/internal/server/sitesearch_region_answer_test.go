package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
)

// Node's 451 on `/api/search/*` (src/pages/api/search/[...path].ts): MixedAuthEndpoint sets the Vary,
// the CORS headers and, for a request with no credential and no verified crawler, the public
// Cache-Control (addPublicCacheHeaders at its default max-age), then the handler's first statement,
// applyApiRequestPolicy, ends the response with the policy's status, Content-Type and body. Node keeps
// that answer after its implementation of the route was deleted (it answers a blocked region before
// forwarding), pinned on the Node side by site-search.route.test.ts ("a blocked region is the request
// policy's 451 with the wrapper's headers").
const searchRegionBlockedBody = `{"error":"Access to this service is not available in your region due to legal restrictions.","code":"REGION_BLOCKED"}`

var searchRegionBlockedHeaders = searchCORS(map[string]string{
	"cache-control": "public, s-maxage=300, stale-while-revalidate=150",
	"content-type":  "application/json",
})

func TestServeSearchAnswerRegionBlocked(t *testing.T) {
	if config.LoadSiteSearch().AnswerRegionBlocked || (&Server{}).SearchAnswerRegionBlocked {
		t.Fatal("FEED_GO_SEARCH_ANSWER_REGION_BLOCKED is on by default")
	}
	gb := map[string]string{"cf-ipcountry": "GB"}

	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, true)
	s.RegionBlockRules, s.SearchAnswerRegionBlocked = blockRules(t), true
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, gb))
	checkAnswer(t, "blocked region POST", w, http.StatusUnavailableForLegalReasons, searchRegionBlockedHeaders, searchRegionBlockedBody)
	if node.calls != 0 || len(up.calls) != 0 || rate.count("site-search:rate-limit:ip:192.0.2.7") != 0 || fallbackCount(t, reg, "region-blocked") != 0 {
		t.Fatalf("proxied %d, backend calls %d, rate window %d, region-blocked %v; want none",
			node.calls, len(up.calls), rate.count("site-search:rate-limit:ip:192.0.2.7"), fallbackCount(t, reg, "region-blocked"))
	}

	// Off, the same request is the region-blocked hand-back, as before.
	reg = prometheus.NewRegistry()
	s, _, _, node = searchServer(t, reg, true)
	s.RegionBlockRules = blockRules(t)
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, gb))
	if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "region-blocked") != 1 {
		t.Fatalf("off: code=%d proxied=%d region-blocked=%v, want 418, 1, 1", w.Code, node.calls, fallbackCount(t, reg, "region-blocked"))
	}
}

// What the wrapper can change before the handler is not decided here: each is still the
// region-blocked hand-back, as it came.
func TestServeSearchRegionBlockedHandsBackWhatTheWrapperDecides(t *testing.T) {
	for _, c := range []struct {
		name, target, body, contentType string
		headers                         map[string]string
		why                             string
	}{
		{"a session cookie", searchToolsPath, searchToolsBody, "application/json", map[string]string{"Cookie": "__Secure-civ-token=x"}, "credential"},
		{"a bearer", searchToolsPath, searchToolsBody, "application/json", map[string]string{"Authorization": "Bearer k"}, "credential"},
		{"a token query", searchToolsPath + "?token=t", searchToolsBody, "application/json", nil, "credential"},
		{"a verified-crawler header", searchToolsPath, searchToolsBody, "application/json", map[string]string{verifiedBotHeader: "googlebot"}, "crawler"},
		{"an etag query", searchToolsPath + "?etag=1", searchToolsBody, "application/json", nil, "etag"},
		{"a malformed JSON body", searchToolsPath, `{"q":`, "application/json", nil, "body"},
		{"an empty body", searchToolsPath, "", "application/json", nil, "body"},
		{"a text body", searchToolsPath, searchToolsBody, "text/plain", nil, "content-type"},
	} {
		reg := prometheus.NewRegistry()
		s, _, _, node := searchServer(t, reg, true)
		s.RegionBlockRules, s.SearchAnswerRegionBlocked = blockRules(t), true
		headers := map[string]string{"cf-ipcountry": "GB", "Content-Type": c.contentType}
		for k, v := range c.headers {
			headers[k] = v
		}
		r := searchRequest(c.target, c.body, headers)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if w.Code == http.StatusUnavailableForLegalReasons || node.calls != 1 || fallbackCount(t, reg, "region-blocked") != 1 {
			t.Errorf("%s: code=%d proxied=%d region-blocked=%v, want handed back once as region-blocked", c.name, w.Code, node.calls,
				fallbackCount(t, reg, "region-blocked"))
		}
	}
}

// The undecided reason is named in the hand-back's safe detail (a fixed string per branch).
func TestSearchRegionUndecided(t *testing.T) {
	for _, c := range []struct {
		name, method, target, contentType string
		headers                           map[string]string
		body                              string
		want                              string
	}{
		{"decided", http.MethodPost, searchToolsPath, "application/json", nil, `{"q":"t"}`, ""},
		{"a GET", http.MethodGet, searchToolsPath, "application/json", nil, `{"q":"t"}`, "method"},
		{"the token route", http.MethodPost, "/api/search/token", "application/json", nil, `{"q":"t"}`, "path"},
		{"a cookie before a crawler", http.MethodPost, searchToolsPath, "application/json",
			map[string]string{"Cookie": "__Secure-civ-token=x", verifiedBotHeader: "googlebot"}, `{"q":"t"}`, "credential"},
		{"a crawler before an etag", http.MethodPost, searchToolsPath + "?etag=1", "application/json",
			map[string]string{verifiedBotHeader: "googlebot"}, `{"q":"t"}`, "crawler"},
		{"an etag before the content type", http.MethodPost, searchToolsPath + "?etag=1", "text/plain", nil, `{"q":"t"}`, "etag"},
		{"an etag with a malformed escape", http.MethodPost, searchToolsPath + "?etag=%zz", "application/json", nil, `{"q":"t"}`, "etag"},
		{"a malformed escape on another key", http.MethodPost, searchToolsPath + "?x=1%", "application/json", nil, `{"q":"t"}`, "etag"},
		{"an empty etag", http.MethodPost, searchToolsPath + "?etag=", "application/json", nil, `{"q":"t"}`, "etag"},
		{"the content type before the body", http.MethodPost, searchToolsPath, "text/plain", nil, `{"q":`, "content-type"},
		{"a malformed body", http.MethodPost, searchToolsPath, "application/json", nil, `{"q":`, "body"},
	} {
		r := searchRequest(c.target, c.body, map[string]string{"Content-Type": c.contentType})
		r.Method = c.method
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		r = r.WithContext(withSearchBody(r.Context(), []byte(c.body)))
		if got := searchRegionUndecided(r); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}
