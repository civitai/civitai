package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

const searchIPWindow = "site-search:rate-limit:ip:192.0.2.7"

// refusalServer is searchServer with the three refusal switches as given.
func refusalServer(t *testing.T, invalid, rejection, limited bool) (*Server, *recordingUpstream, *fakeRate, *bodyRecorder, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, true)
	s.SearchAnswerInvalid, s.SearchAnswerUpstreamRejection, s.SearchAnswerRateLimited = invalid, rejection, limited
	return s, up, rate, node, reg
}

// wantSearchAnswer checks a written answer: the status, the literal body, the route's headers (the
// handler's Cache-Control, Next's ETag over the body), nothing proxied.
func wantSearchAnswer(t *testing.T, name string, w *httptest.ResponseRecorder, node *bodyRecorder, status int, body string) {
	t.Helper()
	if w.Code != status || w.Body.String() != body || node.calls != 0 {
		t.Errorf("%s: code %d body %s proxied %d; want %d %s, nothing proxied", name, w.Code, w.Body.String(), node.calls, status, body)
		return
	}
	for k, v := range map[string]string{
		"Cache-Control":                "private, no-store",
		"Vary":                         "Authorization",
		"Access-Control-Allow-Methods": "POST",
		"Content-Type":                 "application/json; charset=utf-8",
		"ETag":                         v1models.ETag([]byte(body)),
		ServedByHeader:                 ServedByGo,
	} {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s: %s %q, want %q", name, k, got, v)
		}
	}
}

func serveSearch(s *Server, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	return w
}

const (
	wantInvalidBody  = `{"message":"Invalid search request: the body does not match the search schema","code":"invalid_search_request","type":"invalid_request"}`
	wantNotFoundBody = `{"message":"Not found","code":"not_found","type":"invalid_request"}`
	wantIndexBody    = `{"message":"Index is not searchable","code":"index_not_accessible","type":"invalid_request"}`
	wantLimitedBody  = `{"message":"Too many searches. Try again in a moment.","code":"too_many_requests","type":"invalid_request"}`
)

// Each switch is off unless set, and off the requests are handed back under their reasons, as before.
func TestSearchRefusalSwitchesDefaultOff(t *testing.T) {
	sc := config.LoadSiteSearch()
	if sc.AnswerInvalid || sc.AnswerUpstreamRejection || sc.AnswerRateLimited {
		t.Fatalf("a refusal switch is on by default: %+v", sc)
	}
	s, up, rate, node, reg := refusalServer(t, false, false, false)
	up.res = &sitesearch.Response{Status: 400, Body: []byte(`{"message":"bad","code":"invalid_search_filter"}`)}
	for _, c := range []struct{ path, body, reason string }{
		{searchToolsPath, `{"q":"t","hitsPerPage":101}`, "search-input-invalid"},
		{"/api/search/indexes/tools_v2/other", `{"q":"t"}`, "search-path"},
		{"/api/search/indexes/secret_v1/search", `{"q":"t"}`, "search-index"},
		{searchToolsPath, `{"q":"t"}`, "search-upstream-status"},
	} {
		before := node.calls
		serveSearch(s, searchRequest(c.path, c.body, nil))
		if node.calls != before+1 || fallbackCount(t, reg, c.reason) != 1 {
			t.Errorf("%s %s: proxied %d, %s %v; want handed back once", c.path, c.body, node.calls-before, c.reason, fallbackCount(t, reg, c.reason))
		}
	}
	if rate.charged() != 0 {
		t.Errorf("charged %d, want every hand-back refunded", rate.charged())
	}
}

// FEED_GO_SEARCH_ANSWER_INVALID: a body the schema certainly refuses is Node's 400, after the rate
// limit counted it (the charge kept) and without a backend call; an index route, a multi-search and a
// facet search alike.
func TestServeSearchAnswersInvalidBody(t *testing.T) {
	long := strings.Repeat("a", 1001)
	for _, c := range []struct{ name, path, body string }{
		{"q past 1000", searchToolsPath, `{"q":"` + long + `"}`},
		{"hitsPerPage past 100", searchToolsPath, `{"q":"t","hitsPerPage":101}`},
		{"filter null", searchToolsPath, `{"q":"t","filter":null}`},
		{"limit a string", searchToolsPath, `{"limit":"5"}`},
		{"offset not an integer", searchToolsPath, `{"offset":1.5}`},
		{"matchingStrategy unknown", searchToolsPath, `{"matchingStrategy":"most"}`},
		{"a body that is a list", searchToolsPath, `[]`},
		{"no queries", "/api/search/multi-search", `{}`},
		{"21 queries", "/api/search/multi-search", `{"queries":[` + strings.TrimSuffix(strings.Repeat(`{"indexUid":"tools_v2"},`, 21), ",") + `]}`},
		{"a query without indexUid", "/api/search/multi-search", `{"queries":[{"q":"t"}]}`},
		{"facet without facetName", "/api/search/indexes/tools_v2/facet-search", `{"facetQuery":"a"}`},
		{"refused value beside an unknown index", "/api/search/indexes/secret_v1/search", `{"hitsPerPage":-1}`},
		{"refused value beside an unknown key", searchToolsPath, `{"vector":[1],"hitsPerPage":101}`},
	} {
		s, up, rate, node, reg := refusalServer(t, true, false, false)
		w := serveSearch(s, searchRequest(c.path, c.body, nil))
		wantSearchAnswer(t, c.name, w, node, http.StatusBadRequest, wantInvalidBody)
		if len(up.calls) != 0 || rate.count(searchIPWindow) != 1 || fixedCount(t, reg, EndpointSearch) != 1 {
			t.Errorf("%s: backend calls %d window %d fixed %v; want none, 1, 1", c.name, len(up.calls), rate.count(searchIPWindow), fixedCount(t, reg, EndpointSearch))
		}
	}
}

// What the 400 cannot prove stays handed back, refunded: a duplicate key (JSON.parse keeps the last),
// an invalid body Next's parser answers first, a bare unknown key (zod strips it: Node searches).
func TestServeSearchInvalidBodyHandedBack(t *testing.T) {
	for _, c := range []struct{ name, body, reason string }{
		{"duplicate key", `{"hitsPerPage":101,"hitsPerPage":5}`, "search-input-duplicate"},
		{"not JSON", `{"q":`, "search-input"},
		{"unknown key only", `{"vector":[1]}`, "input-unknown-key"},
	} {
		s, _, rate, node, reg := refusalServer(t, true, false, false)
		serveSearch(s, searchRequest(searchToolsPath, c.body, nil))
		if node.calls != 1 || fallbackCount(t, reg, c.reason) != 1 || rate.charged() != 0 {
			t.Errorf("%s: proxied %d %s %v charged %d; want handed back once, refunded", c.name, node.calls, c.reason, fallbackCount(t, reg, c.reason), rate.charged())
		}
	}
}

// Node checks the rate limit, then civitai.com's profanity (over the raw body's `q`s), then parses: a
// request past its window is the limit's answer, a profane one the 422, before the 400.
func TestServeSearchInvalidBodyAfterLimitAndProfanity(t *testing.T) {
	bad := `{"q":"t","hitsPerPage":101}`
	s, _, rate, node, reg := refusalServer(t, true, false, false)
	rate.counts[searchIPWindow] = searchRateIPMax
	serveSearch(s, searchRequest(searchToolsPath, bad, nil))
	if node.calls != 1 || fallbackCount(t, reg, "search-rate-limited") != 1 {
		t.Errorf("past the window: proxied %d rate-limited %v; want the limit's hand-back", node.calls, fallbackCount(t, reg, "search-rate-limited"))
	}

	reg = prometheus.NewRegistry()
	ps, up, prate, pnode, _ := profaneSearchServer(t, reg, true)
	ps.SearchAnswerInvalid = true
	for _, c := range []struct{ name, path, body string }{
		{"index route", searchToolsPath, `{"q":"ass","hitsPerPage":101}`},
		{"multi-search", "/api/search/multi-search", `{"queries":[{"indexUid":"tools_v2","q":"cat"},{"q":"ass"}]}`},
		{"unrouted path", "/api/search/indexes/tools_v2/other", `{"q":"ass"}`},
	} {
		r := searchRequest(c.path, c.body, nil)
		r.Host = "green.example.test"
		w := serveSearch(ps, r)
		if w.Code != http.StatusUnprocessableEntity || pnode.calls != 0 || len(up.calls) != 0 {
			t.Errorf("%s profane: code %d proxied %d backend %d; want the 422", c.name, w.Code, pnode.calls, len(up.calls))
		}
	}
	if prate.count(searchIPWindow) != 3 {
		t.Errorf("window %d, want 3 (each refusal counted)", prate.count(searchIPWindow))
	}
	// A clean text on the SFW site is checked and passes to the 400; one whose JSON.parse reading is not
	// reproduced (a surrogate escape) is handed back.
	r := searchRequest(searchToolsPath, `{"q":"cat","hitsPerPage":101}`, nil)
	r.Host = "green.example.test"
	if w := serveSearch(ps, r); w.Code != http.StatusBadRequest || w.Body.String() != wantInvalidBody {
		t.Errorf("clean on green: code %d body %s, want the 400", w.Code, w.Body.String())
	}
	r = searchRequest(searchToolsPath, `{"q":"\ud83d\ude00","hitsPerPage":101}`, nil)
	r.Host = "green.example.test"
	serveSearch(ps, r)
	if pnode.calls != 1 || fallbackCount(t, reg, "search-input-invalid") != 1 {
		t.Errorf("surrogate escape on green: proxied %d search-input-invalid %v, want handed back once", pnode.calls, fallbackCount(t, reg, "search-input-invalid"))
	}
}

// A path the catch-all receives but route() does not answer is its 404 (after the limit and the
// profanity check; the body is not parsed). Paths Next does not hand the catch-all as they came, and a
// body Next's parser refuses first, stay handed back.
func TestServeSearchAnswersUnroutedPath(t *testing.T) {
	// `a%20b` is decoded alike by Go and by the catch-all (decodeURIComponent): routed, then refused.
	for _, path := range []string{"/api/search/indexes/tools_v2/other", "/api/search/search", "/api/search/indexes/tools_v2", "/api/search/multi-search/x", "/api/search/indexes/a%20b/other"} {
		s, up, rate, node, _ := refusalServer(t, true, false, false)
		w := serveSearch(s, searchRequest(path, `{"hitsPerPage":101}`, nil))
		wantSearchAnswer(t, path, w, node, http.StatusNotFound, wantNotFoundBody)
		if len(up.calls) != 0 || rate.count(searchIPWindow) != 1 {
			t.Errorf("%s: backend %d window %d; want none and 1", path, len(up.calls), rate.count(searchIPWindow))
		}
	}
	for _, c := range []struct{ name, path, body, reason string }{
		{"the token route", "/api/search/token", `{}`, "search-path"},
		{"an escaped slash", "/api/search/indexes/a%2Fb/other", `{}`, "search-path"},
		{"unreadable body", "/api/search/indexes/tools_v2/other", `{`, "search-input"},
	} {
		s, _, rate, node, reg := refusalServer(t, true, false, false)
		serveSearch(s, searchRequest(c.path, c.body, nil))
		if node.calls != 1 || fallbackCount(t, reg, c.reason) != 1 || rate.charged() != 0 {
			t.Errorf("%s: proxied %d %s %v charged %d; want handed back once, refunded", c.name, node.calls, c.reason, fallbackCount(t, reg, c.reason), rate.charged())
		}
	}
}

// An index the route does not search is assertSiteSearchIndex's 403, after the body parsed, with no
// backend call; on the multi-search route too.
func TestServeSearchAnswersUnsearchableIndex(t *testing.T) {
	for _, c := range []struct{ path, body string }{
		{"/api/search/indexes/secret_v1/search", `{"q":"t"}`},
		{"/api/search/indexes/secret_v1/facet-search", `{"facetName":"type"}`},
		{"/api/search/multi-search", `{"queries":[{"indexUid":"tools_v2","q":"t"},{"indexUid":"secret_v1"}]}`},
	} {
		s, up, rate, node, _ := refusalServer(t, true, false, false)
		w := serveSearch(s, searchRequest(c.path, c.body, nil))
		wantSearchAnswer(t, c.path, w, node, http.StatusForbidden, wantIndexBody)
		if len(up.calls) != 0 || rate.count(searchIPWindow) != 1 {
			t.Errorf("%s: backend %d window %d; want none and 1", c.path, len(up.calls), rate.count(searchIPWindow))
		}
	}
}

// FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION: the backend's 4xx (but 401 and 403) is passed through at its
// status, its flat error object written again as JSON.stringify writes it, the charge kept. Any other
// non-200 stays handed back.
func TestServeSearchPassesUpstreamRejection(t *testing.T) {
	for _, c := range []struct {
		name, upstream, want string
		status               int
	}{
		{"filter rejected", `{"message":"Attribute ` + "`x`" + ` is not filterable.","code":"invalid_search_filter","type":"invalid_request","link":"https://docs.meilisearch.com/errors#invalid_search_filter"}`,
			`{"message":"Attribute ` + "`x`" + ` is not filterable.","code":"invalid_search_filter","type":"invalid_request","link":"https://docs.meilisearch.com/errors#invalid_search_filter"}`, 400},
		{"spaced, escapes respelled", "{ \"message\" : \"x\\/y \\u00e9\" ,\n \"retry\": false }", `{"message":"x/y é","retry":false}`, 404},
	} {
		s, up, rate, node, _ := refusalServer(t, false, true, false)
		up.res = &sitesearch.Response{Status: c.status, Body: []byte(c.upstream)}
		w := serveSearch(s, searchRequest(searchToolsPath, searchToolsBody, nil))
		wantSearchAnswer(t, c.name, w, node, c.status, c.want)
		if len(up.calls) != 1 || rate.count(searchIPWindow) != 1 {
			t.Errorf("%s: backend %d window %d; want 1 and 1", c.name, len(up.calls), rate.count(searchIPWindow))
		}
	}
	for _, c := range []struct {
		name, upstream string
		status         int
	}{
		{"401", `{"message":"x"}`, 401},
		{"403", `{"message":"x"}`, 403},
		{"500", `{"message":"x"}`, 500},
		{"not JSON", `oops`, 400},
		{"a list", `[1]`, 400},
		{"nested", `{"error":{"message":"x"}}`, 400},
		{"duplicate key", `{"message":"x","message":"y"}`, 400},
		{"an index key", `{"message":"x","0":"y"}`, 400},
		{"a number (JSON.stringify respells it)", `{"message":"x","n":1.50}`, 400},
	} {
		s, up, rate, node, reg := refusalServer(t, false, true, false)
		up.res = &sitesearch.Response{Status: c.status, Body: []byte(c.upstream)}
		serveSearch(s, searchRequest(searchToolsPath, searchToolsBody, nil))
		if node.calls != 1 || fallbackCount(t, reg, "search-upstream-status") != 1 || rate.charged() != 0 {
			t.Errorf("%s: proxied %d upstream-status %v charged %d; want handed back once, refunded", c.name, node.calls, fallbackCount(t, reg, "search-upstream-status"), rate.charged())
		}
	}
}

// FEED_GO_SEARCH_ANSWER_RATE_LIMITED: past the window, Node's 429 with Retry-After the window's remaining
// whole seconds (the window's length when the key has none left), the request counted, nothing proxied.
func TestServeSearchAnswersRateLimited(t *testing.T) {
	for _, c := range []struct {
		name   string
		ttl    time.Duration
		header string
	}{
		{"37 s left", 37 * time.Second, "37"},
		{"no expiry left (re-asserted)", -1, "60"},
	} {
		s, up, rate, node, reg := refusalServer(t, false, false, true)
		rate.counts[searchIPWindow] = searchRateIPMax
		if c.ttl > 0 {
			rate.expires[searchIPWindow] = c.ttl
		}
		w := serveSearch(s, searchRequest(searchToolsPath, searchToolsBody, nil))
		wantSearchAnswer(t, c.name, w, node, http.StatusTooManyRequests, wantLimitedBody)
		if w.Header().Get("Retry-After") != c.header || len(up.calls) != 0 || rate.count(searchIPWindow) != searchRateIPMax+1 || fixedCount(t, reg, EndpointSearch) != 1 {
			t.Errorf("%s: Retry-After %q backend %d window %d; want %s, none, %d", c.name, w.Header().Get("Retry-After"), len(up.calls), rate.count(searchIPWindow), c.header, searchRateIPMax+1)
		}
	}
	// A request within the window is served.
	s, _, rate, node, _ := refusalServer(t, false, false, true)
	rate.counts[searchIPWindow] = searchRateIPMax - 1
	if w := serveSearch(s, searchRequest(searchToolsPath, searchToolsBody, nil)); w.Code != http.StatusOK || node.calls != 0 {
		t.Errorf("within the window: code %d proxied %d, want served", w.Code, node.calls)
	}
}

// Next's body parser reads an empty JSON body as `{}`: on an unrouted path the 404, on a route whose
// schema requires a key the 400, on the index route a search with no parameters.
func TestServeSearchEmptyBodyIsAnEmptyObject(t *testing.T) {
	for _, c := range []struct {
		name, path, body string
		status           int
	}{
		{"unrouted", "/api/search/indexes/tools_v2/other", wantNotFoundBody, http.StatusNotFound},
		{"multi-search", "/api/search/multi-search", wantInvalidBody, http.StatusBadRequest},
		{"facet without facetName", "/api/search/indexes/tools_v2/facet-search", wantInvalidBody, http.StatusBadRequest},
	} {
		s, up, _, node, _ := refusalServer(t, true, false, false)
		w := serveSearch(s, searchRequest(c.path, "", nil))
		wantSearchAnswer(t, c.name, w, node, c.status, c.body)
		if len(up.calls) != 0 {
			t.Errorf("%s: backend %d, want none", c.name, len(up.calls))
		}
	}
	s, up, _, node, _ := refusalServer(t, true, false, false)
	if w := serveSearch(s, searchRequest(searchToolsPath, "", nil)); w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 {
		t.Errorf("index route: code %d proxied %d backend %d, want served", w.Code, node.calls, len(up.calls))
	}
	// Off, an empty body is the search-input hand-back, as before.
	s, _, _, node, reg := refusalServer(t, false, false, false)
	serveSearch(s, searchRequest(searchToolsPath, "", nil))
	if node.calls != 1 || fallbackCount(t, reg, "search-input") != 1 {
		t.Errorf("off: proxied %d search-input %v, want handed back", node.calls, fallbackCount(t, reg, "search-input"))
	}
}

// A body Next reads as a string (no Content-Type, text/plain, any type but JSON and form, UTF-8) on an
// unrouted path is the 404 (route() never reads it); on a routed path, a form body or another charset,
// it stays the search-content-type hand-back.
func TestServeSearchTextBodyOnUnroutedPath(t *testing.T) {
	const unrouted = "/api/search/indexes/tools_v2/other"
	for _, ct := range []string{"", "text/plain", "text/plain; charset=UTF-8", "multipart/form-data; boundary=x", "application/octet-stream"} {
		s, _, rate, node, _ := refusalServer(t, true, false, false)
		r := searchRequest(unrouted, "q=anything", nil)
		if ct == "" {
			r.Header.Del("Content-Type")
		} else {
			r.Header.Set("Content-Type", ct)
		}
		w := serveSearch(s, r)
		wantSearchAnswer(t, "type "+ct, w, node, http.StatusNotFound, wantNotFoundBody)
		if rate.count(searchIPWindow) != 1 {
			t.Errorf("type %q: window %d, want 1", ct, rate.count(searchIPWindow))
		}
	}
	for _, c := range []struct{ name, path, ct string }{
		{"routed path", searchToolsPath, "text/plain"},
		{"form", unrouted, "application/x-www-form-urlencoded"},
		{"latin1", unrouted, "text/plain; charset=latin1"},
		{"JSON in latin1", unrouted, "application/json; charset=latin1"},
	} {
		s, _, rate, node, reg := refusalServer(t, true, false, false)
		r := searchRequest(c.path, "q=anything", nil)
		r.Header.Set("Content-Type", c.ct)
		serveSearch(s, r)
		if node.calls != 1 || fallbackCount(t, reg, "search-content-type") != 1 || rate.charged() != 0 {
			t.Errorf("%s: proxied %d content-type %v charged %d; want handed back once, refunded", c.name, node.calls, fallbackCount(t, reg, "search-content-type"), rate.charged())
		}
	}
}
