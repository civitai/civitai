package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
)

// fakeRate is an in-memory RateCounter: counts and expiries per key.
type fakeRate struct {
	mu       sync.Mutex
	counts   map[string]int64
	expires  map[string]time.Duration
	failIncr bool
}

func newFakeRate() *fakeRate {
	return &fakeRate{counts: map[string]int64{}, expires: map[string]time.Duration{}}
}

func (f *fakeRate) Incr(ctx context.Context, key string) *redis.IntCmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	cmd := redis.NewIntCmd(ctx, "incr", key)
	if f.failIncr {
		cmd.SetErr(errors.New("down"))
		return cmd
	}
	f.counts[key]++
	cmd.SetVal(f.counts[key])
	return cmd
}

func (f *fakeRate) Decr(ctx context.Context, key string) *redis.IntCmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.counts[key]--
	cmd := redis.NewIntCmd(ctx, "decr", key)
	cmd.SetVal(f.counts[key])
	return cmd
}

// charged is the sum over every window: what this route has counted and not refunded.
func (f *fakeRate) charged() int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	var n int64
	for _, c := range f.counts {
		n += c
	}
	return n
}

func (f *fakeRate) TTL(ctx context.Context, key string) *redis.DurationCmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	cmd := redis.NewDurationCmd(ctx, time.Second, "ttl", key)
	if d, ok := f.expires[key]; ok {
		cmd.SetVal(d)
	} else {
		cmd.SetVal(-1)
	}
	return cmd
}

func (f *fakeRate) Expire(ctx context.Context, key string, d time.Duration) *redis.BoolCmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.expires[key] = d
	cmd := redis.NewBoolCmd(ctx, "expire", key)
	cmd.SetVal(true)
	return cmd
}

func (f *fakeRate) count(key string) int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.counts[key]
}

// bodyRecorder is the Node app behind SearchFallback: it records the body it is handed and answers 418.
type bodyRecorder struct {
	mu     sync.Mutex
	calls  int
	bodies []string
}

func (b *bodyRecorder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	b.mu.Lock()
	b.calls++
	b.bodies = append(b.bodies, string(body))
	b.mu.Unlock()
	w.WriteHeader(http.StatusTeapot)
}

const (
	searchToolsPath = "/api/search/indexes/tools_v2/search"
	searchToolsBody = `{"q":"t"}`
	searchToolsHits = `{"hits":[{"id":1,"name":"Tool"}],"query":"t","processingTimeMs":0,"limit":20,"offset":0,"estimatedTotalHits":1}`
)

// searchServer is a Server with the public search route mounted: on per the argument, a backend
// that answers searchToolsHits, a rate store, and a Node upstream that records what it is handed.
func searchServer(t *testing.T, reg *prometheus.Registry, on bool) (*Server, *recordingUpstream, *fakeRate, *bodyRecorder) {
	t.Helper()
	up := &recordingUpstream{res: &sitesearch.Response{Status: 200, Body: []byte(searchToolsHits)}}
	rate, node := newFakeRate(), &bodyRecorder{}
	s := &Server{
		Metrics:        NewMetrics(reg),
		Log:            quietLog(),
		Resolver:       &auth.Resolver{},
		Hosts:          siteSearchGoldenHosts,
		ServeSearch:    on,
		Search:         &SearchDeps{Upstream: up, Rate: rate},
		SearchFallback: node,
		Fallback: http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			t.Error("the search route fell back to the tRPC upstream")
		}),
	}
	return s, up, rate, node
}

func searchRequest(path, body string, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader(body))
	r.Host = "red.example.test"
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Cf-Connecting-Ip", "192.0.2.7")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	return r
}

// Off (the default), every request is handed to the search upstream as it came, body included:
// nothing read, nothing computed, no backend call, no count.
func TestServeSearchOffProxiesWithoutComputing(t *testing.T) {
	if (&Server{}).ServeSearch || config.LoadSiteSearch().Serve {
		t.Fatal("FEED_GO_SERVE_SEARCH is on by default")
	}
	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, false)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
	if w.Code != http.StatusTeapot || node.calls != 1 || node.bodies[0] != searchToolsBody {
		t.Fatalf("off: code %d, node calls %d bodies %q, want 418, 1 and the body as sent", w.Code, node.calls, node.bodies)
	}
	if len(up.calls) != 0 || len(rate.counts) != 0 {
		t.Fatalf("off: %d backend calls, %d counted windows, want none", len(up.calls), len(rate.counts))
	}
	if w.Header().Get(ServedByHeader) != ServedByNode || fallbackCount(t, reg, "search-off") != 1 {
		t.Fatalf("off: served-by %q, search-off %v", w.Header().Get(ServedByHeader), fallbackCount(t, reg, "search-off"))
	}
}

// On, a request the port answers is written here with Node's headers, counted once in its window
// (the signed-out address's bucket), and its backend call carries the viewer's clauses.
func TestServeSearchOnAnswers(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, true)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
	if w.Code != http.StatusOK || node.calls != 0 {
		t.Fatalf("on: code %d, node calls %d", w.Code, node.calls)
	}
	if got := w.Body.String(); got != searchToolsHits {
		t.Errorf("body %s, want the backend's", got)
	}
	want := map[string]string{
		"X-Frame-Options":              "DENY",
		"Vary":                         "Authorization",
		"Access-Control-Allow-Origin":  "*",
		"Access-Control-Allow-Headers": "Authorization, Content-Type, *",
		"Access-Control-Allow-Methods": "POST",
		"Cache-Control":                "private, no-store",
		"Content-Type":                 "application/json; charset=utf-8",
		ServedByHeader:                 ServedByGo,
	}
	for k, v := range want {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s: %q, want %q", k, got, v)
		}
	}
	if len(up.calls) != 1 || up.calls[0].Path != "/indexes/tools_v2/search" {
		t.Fatalf("backend calls %+v", up.calls)
	}
	key := "site-search:rate-limit:ip:192.0.2.7"
	if rate.count(key) != 1 || rate.expires[key] != 60*time.Second {
		t.Errorf("window %q: count %d expiry %v, want 1 and 60s", key, rate.count(key), rate.expires[key])
	}
	// A session cookie (valid or not) is the credentialed Vary.
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, map[string]string{"Cookie": "__Secure-civ-token=x"}))
	if got := w.Header().Get("Vary"); w.Code != http.StatusOK || got != "Authorization, Cookie" {
		t.Errorf("with a session cookie: code %d Vary %q", w.Code, got)
	}
}

// A signed-in viewer is counted in the user's bucket; a request past the ceiling is handed back (Node
// answers the 429 and counts it) without a backend call, and its charge refunded. The count is INCR
// first, as Node's: each request reads its own count, so concurrent requests cannot all pass.
func TestServeSearchRateLimit(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, true)
	user, err := auth.SessionUserFrom(7, map[string]any{"id": int64(7)})
	if err != nil {
		t.Fatal(err)
	}
	r := searchRequest(searchToolsPath, searchToolsBody, nil)
	r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusOK || rate.count("site-search:rate-limit:user:7") != 1 {
		t.Fatalf("signed in: code %d, user window %d", w.Code, rate.count("site-search:rate-limit:user:7"))
	}

	rate.counts["site-search:rate-limit:ip:192.0.2.7"] = searchRateIPMax
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
	if w.Code != http.StatusTeapot || node.calls != 1 || node.bodies[0] != searchToolsBody || len(up.calls) != 1 {
		t.Fatalf("spent window: code %d node %d backend %d", w.Code, node.calls, len(up.calls))
	}
	if fallbackCount(t, reg, "search-rate-limited") != 1 || rate.count("site-search:rate-limit:ip:192.0.2.7") != searchRateIPMax {
		t.Fatalf("a handed-back request left a charge: window %d, want %d (Node counts it)", rate.count("site-search:rate-limit:ip:192.0.2.7"), searchRateIPMax)
	}

	// One under the ceiling is answered; a store that cannot be read fails open.
	rate.counts["site-search:rate-limit:ip:192.0.2.7"] = searchRateIPMax - 1
	// The last slot is answered (INCR reads exactly the ceiling).
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("one under the ceiling: %d", w.Code)
	}
	rate.failIncr = true
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("store down: %d, want answered (fail open)", w.Code)
	}

	// No usable edge address: Node keys the window by another derivation.
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, map[string]string{"Cf-Connecting-Ip": "fe80::1%eth0"}))
	if w.Code != http.StatusTeapot || fallbackCount(t, reg, "search-rate-limit-ip") != 1 {
		t.Fatalf("scoped address: %d", w.Code)
	}
}

func TestEdgeClientIP(t *testing.T) {
	for v, want := range map[string]bool{
		"192.0.2.7": true, " 192.0.2.7 ": true, "2001:db8::1": true, "::ffff:192.0.2.7": true,
		"": false, "unknown": false, "192.0.2.7, 198.51.100.1": false, "fe80::1%eth0": false,
		"01.2.3.4": false, "192.0.2.7 ": false, strings.Repeat("1", 46): false,
	} {
		h := http.Header{}
		if v != "" {
			h.Set("Cf-Connecting-Ip", v)
		}
		if _, ok := edgeClientIP(h); ok != want {
			t.Errorf("%q: %v, want %v", v, ok, want)
		}
	}
}

// Every request the port does not answer exactly is handed to Node with its body intact, under its
// reason: before anything is computed where the request alone decides.
func TestServeSearchFallbacks(t *testing.T) {
	banned, _ := auth.SessionUserFrom(8, map[string]any{"id": int64(8), "bannedAt": "2026-01-01"})
	oddPrefs, _ := auth.SessionUserFrom(9, map[string]any{"id": int64(9), "browsingLevel": "31"})
	for _, c := range []struct {
		name, path, body, reason string
		headers                  map[string]string
		user                     *auth.SessionUser
		host                     string
	}{
		{name: "the SFW host with text", path: searchToolsPath, body: `{"q":"cat"}`, reason: "search-profanity", host: "green.example.test"},
		{name: "the SFW host, any query's text", path: "/api/search/multi-search", body: `{"queries":[{"indexUid":"tools_v2","q":" "},{"indexUid":"tools_v2","q":"cat"}]}`, reason: "search-profanity", host: "green.example.test"},
		{name: "an API key", path: searchToolsPath, body: searchToolsBody, reason: "bearer-token", headers: map[string]string{"Authorization": "Bearer k"}},
		{name: "a query token", path: searchToolsPath + "?token=k", body: searchToolsBody, reason: "bearer-token"},
		{name: "an etag query", path: searchToolsPath + "?etag=1", body: searchToolsBody, reason: "search-etag"},
		{name: "not JSON", path: searchToolsPath, body: searchToolsBody, reason: "search-content-type", headers: map[string]string{"Content-Type": "text/plain"}},
		{name: "another charset", path: searchToolsPath, body: searchToolsBody, reason: "search-content-type", headers: map[string]string{"Content-Type": "application/json; charset=latin1"}},
		{name: "the token route", path: "/api/search/token", body: `{}`, reason: "search-path"},
		{name: "an escaped segment", path: "/api/search/indexes/tools%5Fv2/search", body: searchToolsBody, reason: "search-path"},
		{name: "a banned session", path: searchToolsPath, body: searchToolsBody, reason: "search-banned", user: banned},
		{name: "unread preferences", path: searchToolsPath, body: searchToolsBody, reason: "search-session-shape", user: oddPrefs},
		{name: "a retired index", path: "/api/search/indexes/images_v6/search", body: searchToolsBody, reason: "search-index"},
	} {
		reg := prometheus.NewRegistry()
		s, up, rate, node := searchServer(t, reg, true)
		r := searchRequest(c.path, c.body, c.headers)
		if c.host != "" {
			r.Host = c.host
		}
		if c.user != nil {
			r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if w.Code != http.StatusTeapot || node.calls != 1 || node.bodies[0] != c.body {
			t.Errorf("%s: code %d node %d bodies %q, want handed back with its body", c.name, w.Code, node.calls, node.bodies)
		}
		if got := fallbackCount(t, reg, c.reason); got != 1 {
			t.Errorf("%s: %s = %v, want 1", c.name, c.reason, got)
		}
		if len(up.calls) != 0 || rate.charged() != 0 {
			t.Errorf("%s: backend %d, charged %d, want none (a charge taken is refunded)", c.name, len(up.calls), rate.charged())
		}
	}
}

// On the SFW site, text the profanity check cannot prove (here: no checker configured) is the
// search-profanity hand-back; the same text on the other site is served (the control).
func TestSearchProfanityHandsBackUnprovenTextOnTheSFWSite(t *testing.T) {
	up := &recordingUpstream{res: &sitesearch.Response{Status: 200, Body: []byte(searchToolsHits)}}
	s := &Server{Resolver: &auth.Resolver{}, Hosts: siteSearchGoldenHosts, Search: &SearchDeps{Upstream: up, Rate: newFakeRate()}}
	for _, c := range []struct{ host, reason string }{{"green.example.test", "search-profanity"}, {"red.example.test", ""}} {
		r := searchRequest(searchToolsPath, `{"q":"cat"}`, nil)
		r = r.WithContext(withSearchBody(r.Context(), []byte(`{"q":"cat"}`)))
		r.Host = c.host
		_, err := s.searchCompute()(context.Background(), r)
		if got := fallback.Reason(err); got != c.reason || (c.reason == "" && err != nil) {
			t.Fatalf("%s, text: %v, want %q", c.host, err, c.reason)
		}
	}
}

type searchFlag struct{ on, off bool }

func (f searchFlag) On() bool  { return f.on }
func (f searchFlag) Off() bool { return f.off }

type searchRows map[string]string

func (c searchRows) Get(_ context.Context, key string) *redis.StringCmd {
	if v, ok := c[key]; ok {
		return redis.NewStringResult(v, nil)
	}
	return redis.NewStringResult("", redis.Nil)
}

// The public route on the SFW site serves a query the profanity check proves clean, and hands back
// one it refuses or cannot prove (non-ASCII text; the list unread): each counted under its verdict.
// A query of whitespace only is no text, as Node trims it, so it is served even with no checker.
func TestServeSearchProfanityCheck(t *testing.T) {
	data, err := profanity.Shipped()
	if err != nil {
		t.Fatal(err)
	}
	noRow := searchRows{profanity.KeyPrefix + profanity.TypeBenign: `{"type":"ProfanityBenignWord","data":[]}`}
	for _, c := range []struct {
		name, body, reason string // reason "": served
		rows               searchRows
		flag               searchFlag
		nilChecker         bool
		unicode            bool // FEED_GO_SEARCH_PROFANITY_UNICODE
		verdict, why       string
	}{
		{name: "clean", body: `{"q":"cat"}`, rows: noRow, flag: searchFlag{off: true}, verdict: "clean"},
		{name: "clean, multi-search", body: `{"queries":[{"indexUid":"tools_v2","q":"cat"},{"indexUid":"tools_v2","q":"dog"}]}`, rows: noRow, flag: searchFlag{off: true}, verdict: "clean"},
		{name: "profane", body: `{"q":"ass"}`, reason: "search-profanity", rows: noRow, flag: searchFlag{off: true}, verdict: "profane"},
		{name: "profane in one query of two", body: `{"queries":[{"indexUid":"tools_v2","q":"cat"},{"indexUid":"tools_v2","q":"ass"}]}`, reason: "search-profanity", rows: noRow, flag: searchFlag{off: true}, verdict: "profane"},
		{name: "non-ASCII", body: `{"q":"café"}`, reason: "search-profanity", rows: noRow, flag: searchFlag{off: true}, verdict: "unproven", why: profanity.ReasonText},
		{name: "non-ASCII, unicode: clean", body: `{"q":"café"}`, rows: noRow, flag: searchFlag{off: true}, unicode: true, verdict: "clean"},
		{name: "full-width, unicode: profane", body: `{"q":"\uff50\uff4f\uff52\uff4e"}`, reason: "search-profanity", rows: noRow, flag: searchFlag{off: true}, unicode: true, verdict: "profane"},
		{name: "Unicode spaces only, unicode: no text", body: `{"q":"\u3000\u00a0"}`, rows: noRow, flag: searchFlag{off: true}, unicode: true, verdict: "clean"},
		{name: "U+FFFD, unicode: unproven", body: `{"q":"p\ufffdrn"}`, reason: "search-profanity", rows: noRow, flag: searchFlag{off: true}, unicode: true, verdict: "unproven", why: profanity.ReasonTextInvalid},
		{name: "lone surrogate escape, unicode: unproven", body: `{"q":"p\ud800rn"}`, reason: "search-profanity", rows: noRow, flag: searchFlag{off: true}, unicode: true, verdict: "unproven", why: profanity.ReasonTextInvalid},
		{name: "list not cached", body: `{"q":"cat"}`, reason: "search-profanity", rows: searchRows{}, flag: searchFlag{off: true}, verdict: "unproven", why: profanity.ReasonListMiss},
		{name: "flag unknown", body: `{"q":"cat"}`, reason: "search-profanity", rows: noRow, verdict: "unproven", why: profanity.ReasonFlag},
		{name: "whitespace only, no checker", body: `{"q":" \t"}`, nilChecker: true, verdict: "clean"},
		{name: "text, no checker", body: `{"q":"cat"}`, reason: "search-profanity", nilChecker: true, verdict: "unproven", why: profanity.ReasonUnconfigured},
	} {
		reg := prometheus.NewRegistry()
		s, up, _, node := searchServer(t, reg, true)
		counts := profanity.NewMetrics(reg)
		if c.nilChecker {
			s.SearchProfanity = nil
		} else {
			s.SearchProfanity = &profanity.Checker{Data: data, Redis: c.rows, Flag: c.flag, Verdicts: counts, Unicode: c.unicode}
		}
		r := searchRequest(searchToolsPath, c.body, nil)
		if strings.Contains(c.body, "queries") {
			r = searchRequest("/api/search/multi-search", c.body, nil)
		}
		r.Host = "green.example.test"
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 {
				t.Errorf("%s: code %d node %d backend %d, want served", c.name, w.Code, node.calls, len(up.calls))
			}
		} else if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, c.reason) != 1 || len(up.calls) != 0 {
			t.Errorf("%s: code %d node %d backend %d, want handed back under %s", c.name, w.Code, node.calls, len(up.calls), c.reason)
		}
		if !c.nilChecker {
			if got := testutil.ToFloat64(counts.WithLabelValues("serve", c.verdict, c.why)); got != 1 {
				t.Errorf("%s: serve/%s/%s = %v, want 1", c.name, c.verdict, c.why, got)
			}
		}
	}
}

// On a red-host request the check does not run: nothing is read and nothing counted.
func TestSearchProfanityOnlyOnTheSFWSite(t *testing.T) {
	counts := profanity.NewMetrics(nil)
	s := &Server{SearchProfanity: &profanity.Checker{Verdicts: counts}}
	req, err := sitesearch.ParseBody(sitesearch.RouteSearch, "tools_v2", []byte(`{"q":"ass"}`))
	if err != nil {
		t.Fatal(err)
	}
	if v := s.searchProfanityVerdict(context.Background(), "red", req.QueryTexts()); v != profanity.Clean {
		t.Fatalf("red host: %s, want clean (the check does not run)", v)
	}
	if v := s.searchProfanityVerdict(context.Background(), "green", req.QueryTexts()); v != profanity.Unproven {
		t.Fatalf("green host, no lists: %s, want unproven", v)
	}
	if got := testutil.ToFloat64(counts.WithLabelValues("serve", "unproven", profanity.ReasonUnconfigured)); got != 1 {
		t.Fatalf("counted %v, want only the green check", got)
	}
}

// A GET (or a preflight) is Node's 405 or CORS answer: handed back. So is a body past Next's limit,
// replayed whole.
func TestServeSearchMethodAndBodySize(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _, node := searchServer(t, reg, true)
	r := httptest.NewRequestWithContext(context.Background(), http.MethodOptions, searchToolsPath, nil)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusTeapot || fallbackCount(t, reg, "method") != 1 {
		t.Fatalf("OPTIONS: %d", w.Code)
	}
	big := `{"q":"` + strings.Repeat("a", maxSearchBody) + `"}`
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, big, nil))
	if w.Code != http.StatusTeapot || fallbackCount(t, reg, "search-body-size") != 1 || node.bodies[len(node.bodies)-1] != big {
		t.Fatalf("oversized body: code %d, replayed %d bytes of %d", w.Code, len(node.bodies[len(node.bodies)-1]), len(big))
	}
}

// A blocked region is always handed back, even with FEED_GO_ANSWER_REGION_BLOCKED on: Node's 451 on
// this route carries MixedAuthEndpoint's headers, which writeRegionBlocked does not.
func TestSearchHandsBlockedRegionBack(t *testing.T) {
	rules, err := config.RegionBlockRules("")
	if err != nil {
		t.Fatal(err)
	}
	reg := prometheus.NewRegistry()
	s, up, _, node := searchServer(t, reg, true)
	s.RegionBlockRules, s.AnswerRegionBlocked = rules, true
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, map[string]string{"cf-ipcountry": "GB"}))
	if w.Code != http.StatusTeapot || node.calls != 1 || len(up.calls) != 0 {
		t.Fatalf("blocked region: code %d node %d backend %d, want handed back", w.Code, node.calls, len(up.calls))
	}
	if fallbackCount(t, reg, "region-blocked") != 1 {
		t.Fatal("not counted as region-blocked")
	}
}

// The route is mounted only with its upstream, under /api/search/ only.
func TestPublicMuxMountsSearchWithItsUpstream(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _, node := searchServer(t, reg, false)
	if code := statusOf(PublicMux(s), searchToolsPath); code != http.StatusTeapot || node.calls != 1 {
		t.Fatalf("mounted: %d", code)
	}
	s.SearchFallback = nil
	if code := statusOf(PublicMux(s), searchToolsPath); code != http.StatusNotFound {
		t.Fatalf("no upstream: %d, want 404 (not mounted)", code)
	}
	// The shadow endpoint is on neither listener: the Node app's implementation is deleted
	// (sitesearch_node_deleted_test.go), and it was never on the public one.
	if code := statusOf(InternalMux(s, http.NotFoundHandler(), false), "/internal/shadow"+SearchPath); code != http.StatusNotFound {
		t.Fatalf("the shadow endpoint is on the internal listener: %d", code)
	}
	if code := statusOf(PublicMux(s), "/internal/shadow"+SearchPath); code != http.StatusNotFound {
		t.Fatalf("the shadow endpoint is on the public listener: %d", code)
	}
}

func TestSiteSearchConfig(t *testing.T) {
	// SEARCH_TOKEN_API_KEY unset for the first reads (restored after).
	t.Setenv("SEARCH_TOKEN_API_KEY", "")
	if err := os.Unsetenv("SEARCH_TOKEN_API_KEY"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FEED_GO_SERVE_SEARCH", "true")
	t.Setenv("NEXT_PUBLIC_SEARCH_HOST", "")
	t.Setenv("FEED_GO_SEARCH_FALLBACK_URL", "")
	if err := config.LoadSiteSearch().Validate(); err == nil {
		t.Fatal("serving without an upstream validated")
	}
	t.Setenv("FEED_GO_SEARCH_FALLBACK_URL", "http://node.example.test")
	if err := config.LoadSiteSearch().Validate(); err == nil {
		t.Fatal("serving without a search host validated")
	}
	t.Setenv("NEXT_PUBLIC_SEARCH_HOST", "https://search.example.test")
	t.Setenv("SEARCH_API_KEY", "fallback-key")
	c := config.LoadSiteSearch()
	if err := c.Validate(); err != nil || !c.Serve || c.APIKey != "fallback-key" {
		t.Fatalf("%+v %v", c, err)
	}
	// SEARCH_TOKEN_API_KEY wins when set, even empty (`??`).
	t.Setenv("SEARCH_TOKEN_API_KEY", "")
	if got := config.LoadSiteSearch().APIKey; got != "" {
		t.Fatalf("key %q, want the empty SEARCH_TOKEN_API_KEY", got)
	}
}

// The compute ends in a fallback (never an answer) when nothing could answer it.
func TestSearchComputeUnconfigured(t *testing.T) {
	s := &Server{Resolver: &auth.Resolver{}, Hosts: siteSearchGoldenHosts}
	r := searchRequest(searchToolsPath, searchToolsBody, nil)
	r = r.WithContext(withSearchBody(r.Context(), []byte(searchToolsBody)))
	if _, err := s.searchCompute()(context.Background(), r); fallback.Reason(err) != "search-unconfigured" {
		t.Fatalf("serving without a backend: %v", err)
	}
}

// A restricted region holds a signed-in viewer on the mature site to the SFW levels (canViewNsfw is
// off there for a non-moderator), so the call carries the SFW clause and images above it are dropped;
// a moderator skips the region rule. Read from REGION_RESTRICTION_CONFIG's rules, not the block list.
func TestSearchRegionRestrictionCapsTheViewer(t *testing.T) {
	const hits = `{"hits":[{"id":1,"images":[{"id":2,"nsfwLevel":1},{"id":3,"nsfwLevel":8}]}]}`
	for _, c := range []struct {
		name, country string
		moderator     bool
		capped        bool
	}{
		{"restricted", "GB", false, true},
		{"not restricted", "US", false, false},
		{"restricted moderator", "GB", true, false},
	} {
		up := &recordingUpstream{res: &sitesearch.Response{Status: 200, Body: []byte(hits)}}
		s := &Server{Resolver: &auth.Resolver{}, Hosts: siteSearchGoldenHosts,
			RegionRules: []browsing.RegionRule{{Region: "GB", Effective: time.Unix(0, 0)}},
			Search:      &SearchDeps{Upstream: up, Rate: newFakeRate()}}
		user, err := auth.SessionUserFrom(7, map[string]any{"id": int64(7), "isModerator": c.moderator, "browsingLevel": int64(31), "showNsfw": true})
		if err != nil {
			t.Fatal(err)
		}
		rctx := withSearchBody(context.Background(), []byte(`{"q":"x"}`))
		r := httptest.NewRequestWithContext(rctx, http.MethodPost, "/api/search/indexes/models_v9/search", strings.NewReader(`{"q":"x"}`))
		r.Host = "red.example.test"
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("cf-ipcountry", c.country)
		comp, err := s.searchCompute()(auth.WithResolved(context.Background(), user, nil), r)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		call := string(up.calls[0].Body)
		hasCap := strings.Contains(call, `"nsfwLevel=1 OR nsfwLevel=2"`)
		keptMature := strings.Contains(string(comp.payload), `"nsfwLevel":8`)
		if hasCap != c.capped || keptMature == c.capped {
			t.Errorf("%s: SFW clause %v, mature image kept %v; want capped=%v\ncall %s", c.name, hasCap, keptMature, c.capped, call)
		}
	}
}
