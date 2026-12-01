package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// searchRefusalGolden is Node's profanity refusal, recorded from the real handler (held to it by
// src/server/__tests__/feed-go-site-search.golden.test.ts until Node's implementation of the route was
// deleted, DESIGN.md §20.3).
const searchRefusalGolden = "../../testdata/golden/site-search-refusal/refused.json"

type searchRefusalFixture struct {
	Request struct {
		Path string `json:"path"`
		Body string `json:"body"`
		Host string `json:"host"`
	} `json:"request"`
	Status       int    `json:"status"`
	CacheControl string `json:"cacheControl"`
	Body         string `json:"body"`
}

func loadSearchRefusal(t *testing.T) searchRefusalFixture {
	t.Helper()
	raw, err := os.ReadFile(searchRefusalGolden)
	if err != nil {
		t.Fatal(err)
	}
	var fx searchRefusalFixture
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	if fx.Status == 0 || fx.Body == "" || fx.Request.Body == "" {
		t.Fatalf("refusal fixture incomplete: %+v", fx)
	}
	return fx
}

// profaneSearchServer is searchServer with the shipped lists readable (no moderator rows, the flag
// known off), so the check answers clean or profane for ASCII text, and the refusal switch as given.
func profaneSearchServer(t *testing.T, reg *prometheus.Registry, serveProfanity bool) (*Server, *recordingUpstream, *fakeRate, *bodyRecorder, *prometheus.CounterVec) {
	t.Helper()
	data, err := profanity.Shipped()
	if err != nil {
		t.Fatal(err)
	}
	s, up, rate, node := searchServer(t, reg, true)
	counts := profanity.NewMetrics(reg)
	s.SearchProfanity = &profanity.Checker{
		Data:     data,
		Redis:    searchRows{profanity.KeyPrefix + profanity.TypeBenign: `{"type":"ProfanityBenignWord","data":[]}`},
		Flag:     searchFlag{off: true},
		Verdicts: counts,
	}
	s.SearchServeProfanity = serveProfanity
	return s, up, rate, node, counts
}

// With FEED_GO_SEARCH_SERVE_PROFANITY on, a search the check refuses on the SFW site is Node's 422,
// written here: the fixture's status and bytes, the route's headers (the 200's: next.config's, the
// wrapper's Vary and CORS, the handler's Cache-Control) with Next's ETag over the body, nothing
// proxied, no backend call. The rate limit counted it once, as Node counts a refused search (it
// checks the limit first), and it is a fixed_answer, not a search-profanity fallback.
func TestServeSearchProfanityAnswersTheRefusal(t *testing.T) {
	fx := loadSearchRefusal(t)
	if fx.Body != nodeanswer.SearchRefusedBody {
		t.Fatalf("nodeanswer.SearchRefusedBody %s, want the fixture's %s", nodeanswer.SearchRefusedBody, fx.Body)
	}
	reg := prometheus.NewRegistry()
	s, up, rate, node, counts := profaneSearchServer(t, reg, true)
	r := searchRequest(fx.Request.Path, fx.Request.Body, nil)
	r.Host = fx.Request.Host
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != fx.Status || w.Body.String() != fx.Body {
		t.Fatalf("code %d body %s, want %d %s", w.Code, w.Body.String(), fx.Status, fx.Body)
	}
	want := map[string]string{
		"X-Frame-Options":              "DENY",
		"Vary":                         "Authorization",
		"Access-Control-Allow-Origin":  "*",
		"Access-Control-Allow-Headers": "Authorization, Content-Type, *",
		"Access-Control-Allow-Methods": "POST",
		"Cache-Control":                fx.CacheControl,
		"Content-Type":                 "application/json; charset=utf-8",
		"Content-Length":               "90",
		"ETag":                         v1models.ETag([]byte(fx.Body)),
		ServedByHeader:                 ServedByGo,
	}
	for k, v := range want {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s: %q, want %q", k, got, v)
		}
	}
	if len(fx.Body) != 90 {
		t.Fatalf("fixture body is %d bytes, the Content-Length above says 90", len(fx.Body))
	}
	if node.calls != 0 || len(up.calls) != 0 {
		t.Errorf("node calls %d, backend calls %d, want none", node.calls, len(up.calls))
	}
	if got := rate.count("site-search:rate-limit:ip:192.0.2.7"); got != 1 {
		t.Errorf("rate window %d, want 1 (Node counts a refused search)", got)
	}
	if fixedCount(t, reg, EndpointSearch) != 1 || fallbackCount(t, reg, "search-profanity") != 0 {
		t.Errorf("fixed_answer %v, search-profanity %v, want 1 and 0", fixedCount(t, reg, EndpointSearch), fallbackCount(t, reg, "search-profanity"))
	}
	if got := testutil.ToFloat64(counts.WithLabelValues("serve", "profane", "")); got != 1 {
		t.Errorf("serve/profane = %v, want 1", got)
	}

	// A session cookie is the credentialed Vary; a signed-in viewer is counted in the user's bucket.
	user, err := auth.SessionUserFrom(7, map[string]any{"id": int64(7)})
	if err != nil {
		t.Fatal(err)
	}
	r = searchRequest(fx.Request.Path, fx.Request.Body, map[string]string{"Cookie": "__Secure-civ-token=x"})
	r.Host = fx.Request.Host
	r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != fx.Status || w.Header().Get("Vary") != "Authorization, Cookie" || rate.count("site-search:rate-limit:user:7") != 1 {
		t.Errorf("signed in: code %d Vary %q user window %d", w.Code, w.Header().Get("Vary"), rate.count("site-search:rate-limit:user:7"))
	}

	// Profane in one query of a multi-search is refused the same way.
	r = searchRequest("/api/search/multi-search", `{"queries":[{"indexUid":"tools_v2","q":"cat"},{"indexUid":"tools_v2","q":"ass"}]}`, nil)
	r.Host = fx.Request.Host
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != fx.Status || w.Body.String() != fx.Body || node.calls != 0 || len(up.calls) != 0 {
		t.Errorf("multi-search: code %d body %s node %d backend %d", w.Code, w.Body.String(), node.calls, len(up.calls))
	}
}

// Invariant guard: with the switch off (the default) a refused search is the `search-profanity`
// hand-back exactly as before: proxied with its body, nothing charged, no fixed answer.
func TestServeSearchProfanityOffHandsBack(t *testing.T) {
	if (&Server{}).SearchServeProfanity {
		t.Fatal("SearchServeProfanity is on by default")
	}
	fx := loadSearchRefusal(t)
	reg := prometheus.NewRegistry()
	s, up, rate, node, _ := profaneSearchServer(t, reg, false)
	r := searchRequest(fx.Request.Path, fx.Request.Body, nil)
	r.Host = fx.Request.Host
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusTeapot || node.calls != 1 || node.bodies[0] != fx.Request.Body || len(up.calls) != 0 {
		t.Fatalf("off: code %d node %d backend %d, want handed back with its body", w.Code, node.calls, len(up.calls))
	}
	if fallbackCount(t, reg, "search-profanity") != 1 || fixedCount(t, reg, EndpointSearch) != 0 || rate.charged() != 0 {
		t.Fatalf("off: search-profanity %v fixed %v charged %d, want 1, 0, 0", fallbackCount(t, reg, "search-profanity"), fixedCount(t, reg, EndpointSearch), rate.charged())
	}
}

// With the switch on, everything but a proven refusal under the rate limit is handed back as before:
// an unproven verdict (`search-profanity`), a spent window (Node answers its 429 first:
// `search-rate-limited`, the charge refunded), a client address the window cannot key
// (`search-rate-limit-ip`), and a conditional request whose headers v1models.Fresh does not decide as
// Next's fresh does (a repeated line). A clean query is served, and the mature site never runs the
// check.
func TestServeSearchProfanityOnHandsBackTheRest(t *testing.T) {
	fx := loadSearchRefusal(t)
	for _, c := range []struct {
		name, body, host, reason string // reason "": served 200
		headers                  map[string]string
		repeated                 string // a header sent on two lines
		spent                    bool
	}{
		{name: "unproven: non-ASCII", body: `{"q":"café"}`, host: fx.Request.Host, reason: "search-profanity"},
		{name: "profane, the window spent", body: fx.Request.Body, host: fx.Request.Host, reason: "search-rate-limited", spent: true},
		{name: "profane, no usable address", body: fx.Request.Body, host: fx.Request.Host, reason: "search-rate-limit-ip", headers: map[string]string{"Cf-Connecting-Ip": "fe80::1%eth0"}},
		{name: "profane, If-None-Match on two lines", body: fx.Request.Body, host: fx.Request.Host, reason: "search-profanity", repeated: "If-None-Match"},
		{name: "clean", body: `{"q":"cat"}`, host: fx.Request.Host},
		{name: "profane text on the mature site", body: fx.Request.Body, host: "red.example.test"},
	} {
		reg := prometheus.NewRegistry()
		s, up, rate, node, _ := profaneSearchServer(t, reg, true)
		key := "site-search:rate-limit:ip:192.0.2.7"
		if c.spent {
			rate.counts[key] = searchRateIPMax
		}
		r := searchRequest(fx.Request.Path, c.body, c.headers)
		r.Host = c.host
		if c.repeated != "" {
			r.Header.Add(c.repeated, `"a"`)
			r.Header.Add(c.repeated, `"b"`)
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if fixedCount(t, reg, EndpointSearch) != 0 {
			t.Errorf("%s: a fixed answer was written", c.name)
		}
		if c.reason == "" {
			if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 {
				t.Errorf("%s: code %d node %d backend %d, want served", c.name, w.Code, node.calls, len(up.calls))
			}
			continue
		}
		if w.Code != http.StatusTeapot || node.calls != 1 || node.bodies[0] != c.body || len(up.calls) != 0 {
			t.Errorf("%s: code %d node %d backend %d, want handed back with its body", c.name, w.Code, node.calls, len(up.calls))
		}
		if got := fallbackCount(t, reg, c.reason); got != 1 {
			t.Errorf("%s: %s = %v, want 1", c.name, c.reason, got)
		}
		wantCharged := int64(0)
		if c.spent {
			wantCharged = searchRateIPMax // the window as it was: the hand-back's charge refunded
		}
		if got := rate.charged(); got != wantCharged {
			t.Errorf("%s: charged %d, want %d", c.name, got, wantCharged)
		}
	}
}

// A conditional refused request is answered as Next answers it (sendEtagResponse after the handler's
// res.status(422).json): the refusal's ETag satisfied (If-None-Match naming it, weak or not, or `*`)
// is the 304 with no body and the route's headers; any other If-None-Match, an If-Modified-Since
// (Next passes no Last-Modified) or a no-cache request is the 422. Each counted once in its window
// and as a fixed answer.
func TestServeSearchProfanityConditional(t *testing.T) {
	fx := loadSearchRefusal(t)
	etag := v1models.ETag([]byte(fx.Body))
	for _, c := range []struct {
		name    string
		headers map[string]string
		code    int
	}{
		{name: "If-None-Match, the ETag", headers: map[string]string{"If-None-Match": etag}, code: http.StatusNotModified},
		{name: "If-None-Match, weak", headers: map[string]string{"If-None-Match": "W/" + etag}, code: http.StatusNotModified},
		{name: "If-None-Match, one of a list", headers: map[string]string{"If-None-Match": `"x", ` + etag}, code: http.StatusNotModified},
		{name: "If-None-Match *", headers: map[string]string{"If-None-Match": "*"}, code: http.StatusNotModified},
		{name: "If-None-Match, another", headers: map[string]string{"If-None-Match": `"x"`}, code: fx.Status},
		{name: "the ETag, no-cache", headers: map[string]string{"If-None-Match": etag, "Cache-Control": "no-cache"}, code: fx.Status},
		{name: "If-Modified-Since", headers: map[string]string{"If-Modified-Since": "Sat, 28 Nov 2026 00:00:00 GMT"}, code: fx.Status},
	} {
		reg := prometheus.NewRegistry()
		s, up, rate, node, _ := profaneSearchServer(t, reg, true)
		r := searchRequest(fx.Request.Path, fx.Request.Body, c.headers)
		r.Host = fx.Request.Host
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if w.Code != c.code || node.calls != 0 || len(up.calls) != 0 {
			t.Errorf("%s: code %d node %d backend %d, want %d answered here", c.name, w.Code, node.calls, len(up.calls), c.code)
		}
		wantBody := fx.Body
		if c.code == http.StatusNotModified {
			wantBody = ""
		}
		if w.Body.String() != wantBody || w.Header().Get("ETag") != etag || w.Header().Get("Cache-Control") != fx.CacheControl || w.Header().Get("Vary") != "Authorization" {
			t.Errorf("%s: body %q ETag %q Cache-Control %q Vary %q", c.name, w.Body.String(), w.Header().Get("ETag"), w.Header().Get("Cache-Control"), w.Header().Get("Vary"))
		}
		if fixedCount(t, reg, EndpointSearch) != 1 || rate.charged() != 1 {
			t.Errorf("%s: fixed %v charged %d, want 1 and 1", c.name, fixedCount(t, reg, EndpointSearch), rate.charged())
		}
	}
}

// The shadow is unchanged by the switch: Node samples a search only after its own check passed it, so
// a sample the port calls profane is computed and compared (and noted on the servable probe), never
// answered.
func TestSearchShadowIgnoresTheRefusalSwitch(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _, _, _ := profaneSearchServer(t, reg, true)
	up := &recordingUpstream{res: &sitesearch.Response{Status: 200, Body: []byte(searchToolsHits)}}
	body := []byte(`{"q":"ass"}`)
	ctx := context.WithValue(withSearchBody(context.Background(), body), searchRecordedKey{}, sitesearch.Upstream(up))
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, searchToolsPath, strings.NewReader(string(body)))
	r.Host = "green.example.test"
	r.Header.Set("Content-Type", "application/json")
	if _, err := s.searchCompute(false)(context.Background(), r); err != nil {
		t.Fatalf("shadow, profane sample: %v, want computed", err)
	}
}

// FEED_GO_SEARCH_PROFANITY_UNICODE: a non-ASCII search the check now refuses is the same 422 as an
// ASCII one when FEED_GO_SEARCH_SERVE_PROFANITY is on, and a non-ASCII one it proves clean is served.
// Off, both are the search-profanity hand-back, as before.
func TestServeSearchProfanityUnicode(t *testing.T) {
	fx := loadSearchRefusal(t)
	const fullwidth = `{"q":"ｐｏｒｎ"}` // full-width letters, as JSON escapes
	for _, unicode := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, up, _, node, _ := profaneSearchServer(t, reg, true)
		s.SearchProfanity.Unicode = unicode
		r := searchRequest(fx.Request.Path, fullwidth, nil)
		r.Host = fx.Request.Host
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if unicode {
			if w.Code != fx.Status || w.Body.String() != fx.Body || node.calls != 0 || len(up.calls) != 0 {
				t.Errorf("unicode on, refused: code %d body %s node %d backend %d, want the 422", w.Code, w.Body.String(), node.calls, len(up.calls))
			}
		} else if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "search-profanity") != 1 {
			t.Errorf("unicode off, refused: code %d node %d, want the search-profanity hand-back", w.Code, node.calls)
		}

		reg = prometheus.NewRegistry()
		s, up, _, node, _ = profaneSearchServer(t, reg, true)
		s.SearchProfanity.Unicode = unicode
		r = searchRequest(fx.Request.Path, `{"q":"café"}`, nil)
		r.Host = fx.Request.Host
		w = httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if unicode {
			if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 {
				t.Errorf("unicode on, clean: code %d node %d backend %d, want served", w.Code, node.calls, len(up.calls))
			}
		} else if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "search-profanity") != 1 {
			t.Errorf("unicode off, clean: code %d node %d, want the search-profanity hand-back", w.Code, node.calls)
		}
	}
}
