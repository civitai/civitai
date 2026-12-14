package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY (Server.SearchAnswerUnknownKey): an API key the primary has no
// ApiKey row for, on `POST /api/search/[...path]`. Node's route is MixedAuthEndpoint(handler, ['POST'])
// (src/pages/api/search/[...path].ts; src/server/utils/endpoint-helpers.ts MixedAuthEndpoint): the
// wrapper picks `Vary: Authorization, Cookie` from requestCarriesCallerCredentials (a header read), then
// getApiAuthSession -> getServerAuthSession -> resolveSession, which for a bearer returns
// getSessionFromBearerToken's answer and reads no cookie; for a key with no row that answer is null
// (bearer-token.ts: `if (!apiKey) return null`). The handler then searches as a signed-out visitor and
// writes its own `Cache-Control: private, no-store`. `k-unknown` is a fake key: no principal-cache entry,
// and the primary (noKeyRows) has no row for it. Every "on" row answered here was the
// `bearer-key-unknown` hand-back before the switch existed.

// searchUnknownKeyDir holds the golden that src/server/__tests__/feed-go-site-search.golden.test.ts
// held to the real Node route until the route's Node implementation was deleted (DESIGN.md §20.3): it
// is now a frozen record of Node's answers, never to be re-derived from feed-go's.
const searchUnknownKeyDir = "../../testdata/golden/site-search-unknown-key"

// searchUnknownKeyResolver is searchKeyResolver with the principal-cache miss fill on over a primary
// with no ApiKey row at all; reads counts the primary reads.
func searchUnknownKeyResolver(t *testing.T) (*auth.Resolver, *atomic.Int32) {
	t.Helper()
	r, _ := searchKeyResolver(t)
	reads := &atomic.Int32{}
	r.APIKeys.Primary = noKeyRows(reads)
	return r, reads
}

// putPrincipal writes v as the principal-cache entry of the API key named key (searchKeySecret's hash).
func putPrincipal(t *testing.T, r *auth.Resolver, key string, v any) {
	t.Helper()
	b, err := msgpack.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	cache, ok := r.APIKeys.Cache.Redis.(*testkit.Redis)
	if !ok {
		t.Fatalf("principal cache is %T, want *testkit.Redis", r.APIKeys.Cache.Redis)
	}
	cache.SetString(auth.APIKeyPrincipalKey+":"+auth.SecretHash(key, searchKeySecret), b)
}

// searchUnknownKeyCount reads feed_go_v1_unknown_key_total{feed_endpoint="site-search", outcome}; an
// unexported series reads 0 (TestSearchUnknownKeyCounterIsSeeded pins that both are exported).
func searchUnknownKeyCount(t *testing.T, reg *prometheus.Registry, outcome string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, "feed_go_v1_unknown_key_total", map[string]string{"feed_endpoint": EndpointSearch, "outcome": outcome})
	return v
}

// wantSearchUnknownKeyCount fails unless exactly outcome (nothing, for "") was counted once.
func wantSearchUnknownKeyCount(t *testing.T, reg *prometheus.Registry, outcome string) {
	t.Helper()
	for _, o := range []string{"signed-out", "off"} {
		want := 0.0
		if o == outcome {
			want = 1
		}
		if got := searchUnknownKeyCount(t, reg, o); got != want {
			t.Fatalf("feed_go_v1_unknown_key_total{site-search,%s} = %v, want %v", o, got, want)
		}
	}
}

func TestSearchAnswerUnknownKeyIsOffByDefault(t *testing.T) {
	if (&Server{}).SearchAnswerUnknownKey || config.LoadSiteSearch().AnswerUnknownKey {
		t.Fatal("FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY is on by default")
	}
}

// Both outcomes the route can count are exported from the start, reading 0 (the v1 routes' `cookie`
// outcome never applies here: the route hands back every `?token=` before reading it).
func TestSearchUnknownKeyCounterIsSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, o := range []string{"signed-out", "off"} {
		v, found := metricValue(t, reg, "feed_go_v1_unknown_key_total", map[string]string{"feed_endpoint": EndpointSearch, "outcome": o})
		if !found || v != 0 {
			t.Errorf("feed_go_v1_unknown_key_total{site-search,%s} = %v (found %v), want an exported 0", o, v, found)
		}
	}
}

type searchUnknownKeyGolden struct {
	Fixture string `json:"fixture"`
	Key     string `json:"key"`
	Cases   []struct {
		Name         string            `json:"name"`
		Headers      map[string]string `json:"headers"`
		Status       int               `json:"status"`
		Vary         string            `json:"vary"`
		CacheControl string            `json:"cacheControl"`
		Answer       string            `json:"answer"`
		Body         string            `json:"body"`
	} `json:"cases"`
}

// The golden: each case's answer from this service equals the real Node route's (status, Vary,
// Cache-Control, and for a signed-out answer the backend call and body of the signed-out fixture
// exactly). The fixture's values are literals the Node test checks against Node; none is derived here.
func TestSearchUnknownKeyGolden(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(searchUnknownKeyDir, "answers.json"))
	if err != nil {
		t.Fatal(err)
	}
	var g searchUnknownKeyGolden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	var fx siteSearchFixture
	raw, err = os.ReadFile(filepath.Join(siteSearchGoldenDir, g.Fixture)) //nolint:gosec // G304: a fixture named by the golden
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	if len(g.Cases) != 4 || fx.Viewer != nil || fx.Expect.Fallback != "" || fx.Expect.Call == nil || fx.Upstream == nil {
		t.Fatalf("%d cases, fixture %s viewer %v fallback %q: want 4 cases over a served signed-out fixture", len(g.Cases), g.Fixture, fx.Viewer, fx.Expect.Fallback)
	}
	signedOut := 0
	for _, c := range g.Cases {
		t.Run(c.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _, node := searchServer(t, reg, true)
			up.res = &sitesearch.Response{Status: fx.Upstream.Status, Body: []byte(fx.Upstream.Body)}
			s.Resolver, _ = searchUnknownKeyResolver(t)
			s.SearchServeCredential, s.SearchAnswerUnknownKey = true, true
			s.RegionBlockRules, s.SearchAnswerRegionBlocked = blockRules(t), true
			r := searchRequest(fx.Request.Path, fx.Request.Body, c.Headers)
			r.Host = fx.Request.Host
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			if node.calls != 0 {
				t.Fatalf("handed back (code %d), want answered", w.Code)
			}
			if w.Code != c.Status || w.Header().Get("Vary") != c.Vary || w.Header().Get("Cache-Control") != c.CacheControl {
				t.Fatalf("status %d Vary %q Cache-Control %q, want %d %q %q", w.Code, w.Header().Get("Vary"), w.Header().Get("Cache-Control"), c.Status, c.Vary, c.CacheControl)
			}
			if c.Answer != "signed-out" {
				if w.Body.String() != c.Body || len(up.calls) != 0 {
					t.Fatalf("body %s, %d backend calls; want %s and none", w.Body, len(up.calls), c.Body)
				}
				return
			}
			signedOut++
			if len(up.calls) != 1 || up.calls[0].Path != fx.Expect.Call.Path {
				t.Fatalf("%d backend calls, want 1 to %s", len(up.calls), fx.Expect.Call.Path)
			}
			var got, want any
			if err := json.Unmarshal(up.calls[0].Body, &got); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(fx.Expect.Call.Body, &want); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("backend call\n got %s\nwant %s", up.calls[0].Body, fx.Expect.Call.Body)
			}
			if w.Body.String() != fx.Expect.Body {
				t.Errorf("body\n got %s\nwant %s", w.Body, fx.Expect.Body)
			}
		})
	}
	if signedOut != 3 {
		t.Errorf("%d signed-out cases ran, want 3", signedOut)
	}
}

func TestServeSearchUnknownKey(t *testing.T) {
	const (
		ip      = searchEdgeWindow
		user42  = "site-search:rate-limit:user:42"
		cookie  = "__Secure-civ-token=t"
		unknown = "Bearer k-unknown"
	)
	type primary int
	const (
		noRows primary = iota
		noPrimary
		failing
		oauthRow
	)
	for _, c := range []struct {
		name    string
		target  string
		headers map[string]string
		off     bool // FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY off
		credOff bool // FEED_GO_SEARCH_SERVE_CREDENTIAL off
		primary primary
		setup   func(t *testing.T, r *auth.Resolver)
		reason  string // the hand-back's reason; "" = answered
		window  string // the rate window an answer is counted in
		outcome string // feed_go_v1_unknown_key_total{site-search} counted once; "" = none
		reads   int32  // primary ApiKey reads (noRows only)
	}{
		{name: "off: today's bearer-key-unknown hand-back", headers: map[string]string{"Authorization": unknown}, off: true,
			reason: "bearer-key-unknown", outcome: "off", reads: 1},
		{name: "on: searched signed out", headers: map[string]string{"Authorization": unknown},
			window: ip, outcome: "signed-out", reads: 1},
		{name: "on, a session cookie beside the key: still signed out (Node reads no cookie once it has a bearer)",
			headers: map[string]string{"Authorization": unknown, "Cookie": cookie}, window: ip, outcome: "signed-out", reads: 1},
		{name: "on, but FEED_GO_SEARCH_SERVE_CREDENTIAL off: inert, no key read", headers: map[string]string{"Authorization": unknown}, credOff: true,
			reason: "bearer-token"},
		{name: "on, a ?token= alone: still handed back unread (it may be the webhook token)", target: searchModelsPath + "?token=k-unknown",
			reason: "bearer-query-token"},
		{name: "on, a ?token= and a session cookie: still handed back unread", target: searchModelsPath + "?token=k-unknown",
			headers: map[string]string{"Cookie": cookie}, reason: "bearer-query-token"},
		{name: "on, a revocation tombstone: handed back (the app re-reads the primary)", headers: map[string]string{"Authorization": "Bearer k-revoked"},
			setup:  func(t *testing.T, r *auth.Resolver) { putPrincipal(t, r, "k-revoked", map[string]any{"revoked": true}) },
			reason: "bearer-key-revoked"},
		{name: "on, an expired cached key: handed back", headers: map[string]string{"Authorization": "Bearer k-expired"},
			setup: func(t *testing.T, r *auth.Resolver) {
				putPrincipal(t, r, "k-expired", map[string]any{"apiKey": map[string]any{
					"id": 9, "userId": 42, "tokenScope": 33554431, "tokenScopeWide": 33554431, "lastUsedAt": time.Now().Add(-time.Minute),
					"buzzLimit": nil, "clientId": nil, "type": "User", "expiresAt": time.Now().Add(-time.Hour),
				}})
			},
			reason: "bearer-key-expiry"},
		{name: "on, a row the app never caches: bearer-key-uncacheable", headers: map[string]string{"Authorization": "Bearer k-oauth"}, primary: oauthRow,
			reason: "bearer-key-uncacheable"},
		{name: "on, a failed primary read: bearer-key-miss-failed", headers: map[string]string{"Authorization": unknown}, primary: failing,
			reason: "bearer-key-miss-failed"},
		{name: "on, no primary (the miss is never read): bearer-key-cache-miss", headers: map[string]string{"Authorization": unknown}, primary: noPrimary,
			reason: "bearer-key-cache-miss"},
		{name: "on, a cached full-scope key: its user, nothing counted", headers: map[string]string{"Authorization": "Bearer k-full"},
			window: user42},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, rate, node := searchServer(t, reg, true)
			up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
			resolver, reads := searchUnknownKeyResolver(t)
			switch c.primary {
			case noPrimary:
				resolver.APIKeys.Primary = nil
			case failing:
				resolver.APIKeys.Primary = &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
					return nil, errors.New("primary down")
				}}}}
			case oauthRow:
				resolver.APIKeys.Primary = &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
					return testkit.NewRows(apiKeyColumns, searchOAuthRow(81, 42, auth.ScopeReadOnly, "client-1", "Access")), nil
				}}}}
			}
			if c.setup != nil {
				c.setup(t, resolver)
			}
			s.Resolver = resolver
			s.SearchServeCredential, s.SearchAnswerUnknownKey = !c.credOff, !c.off
			target := c.target
			if target == "" {
				target = searchModelsPath
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, searchRequest(target, searchToolsBody, c.headers))
			if got := reads.Load(); got != c.reads {
				t.Fatalf("%d primary reads, want %d", got, c.reads)
			}
			wantSearchUnknownKeyCount(t, reg, c.outcome)
			if c.reason != "" {
				if w.Code != http.StatusTeapot || node.calls != 1 || node.bodies[0] != searchToolsBody || len(up.calls) != 0 || rate.charged() != 0 {
					t.Fatalf("code %d proxied %d backend %d charged %d, want handed back as it came", w.Code, node.calls, len(up.calls), rate.charged())
				}
				if got := fallbackCount(t, reg, c.reason); got != 1 {
					t.Fatalf("%s = %v, want 1", c.reason, got)
				}
				return
			}
			if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 {
				t.Fatalf("code %d proxied %d backend %d, want answered: 200, 0, 1", w.Code, node.calls, len(up.calls))
			}
			for k, v := range map[string]string{"Vary": "Authorization, Cookie", "Cache-Control": "private, no-store", ServedByHeader: ServedByGo} {
				if got := w.Header().Get(k); got != v {
					t.Errorf("%s: %q, want %q", k, got, v)
				}
			}
			if rate.count(c.window) != 1 || rate.charged() != 1 {
				t.Errorf("window %s: %d (all %d), want the one request counted there", c.window, rate.count(c.window), rate.charged())
			}
		})
	}
}

// The unknown key's search is the signed-out search, call and body alike, and not the cached key's
// (whose call names its user): the switch decides the key as no session, not as some other viewer.
func TestServeSearchUnknownKeyIsTheSignedOutSearch(t *testing.T) {
	answer := func(headers map[string]string) (call, body string) {
		t.Helper()
		reg := prometheus.NewRegistry()
		s, up, _, _ := searchServer(t, reg, true)
		up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
		s.Resolver, _ = searchUnknownKeyResolver(t)
		s.SearchServeCredential, s.SearchAnswerUnknownKey = true, true
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchRequest(searchModelsPath, searchToolsBody, headers))
		if w.Code != http.StatusOK || len(up.calls) != 1 {
			t.Fatalf("%v: code %d backend %d, want answered", headers, w.Code, len(up.calls))
		}
		return string(up.calls[0].Body), w.Body.String()
	}
	anonCall, anonBody := answer(nil)
	keyCall, keyBody := answer(map[string]string{"Authorization": "Bearer k-unknown"})
	fullCall, _ := answer(map[string]string{"Authorization": "Bearer k-full"})
	if keyCall != anonCall || keyBody != anonBody {
		t.Fatalf("unknown key\n  call %s\n  body %s\nsigned out\n  call %s\n  body %s", keyCall, keyBody, anonCall, anonBody)
	}
	if keyCall == fullCall || !strings.Contains(fullCall, "user.id = 42") || strings.Contains(keyCall, "user.id") {
		t.Fatalf("control: the cached key's call %s must name its user and differ from the unknown key's %s", fullCall, keyCall)
	}
}

// A blocked region: Node's wrapper resolves the key to no session (never a refusal), so the handler's
// 451 follows with the credentialed headers. Off, it is today's region-blocked hand-back. A
// client-sent verified-crawler header stays the `crawler` hand-back, decided before any key is read.
func TestServeSearchUnknownKeyBlockedRegion(t *testing.T) {
	for _, c := range []struct {
		name    string
		off     bool
		headers map[string]string
		want    int // 451, or 418 handed back
		outcome string
	}{
		{"on: the 451 with the credentialed headers", false, nil, http.StatusUnavailableForLegalReasons, "signed-out"},
		{"off: the region-blocked hand-back", true, nil, http.StatusTeapot, "off"},
		{"on, a verified-crawler header: still handed back", false, map[string]string{verifiedBotHeader: "googlebot"}, http.StatusTeapot, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, rate, node := searchServer(t, reg, true)
			s.Resolver, _ = searchUnknownKeyResolver(t)
			s.SearchServeCredential, s.SearchAnswerUnknownKey = true, !c.off
			s.RegionBlockRules, s.SearchAnswerRegionBlocked = blockRules(t), true
			headers := map[string]string{"Authorization": "Bearer k-unknown", "cf-ipcountry": "GB"}
			for k, v := range c.headers {
				headers[k] = v
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, headers))
			wantSearchUnknownKeyCount(t, reg, c.outcome)
			if c.want == http.StatusTeapot {
				if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "region-blocked") != 1 {
					t.Fatalf("code %d proxied %d region-blocked %v, want the hand-back", w.Code, node.calls, fallbackCount(t, reg, "region-blocked"))
				}
				return
			}
			want := searchCORS(map[string]string{
				"vary":          "Authorization, Cookie",
				"cache-control": "max-age=0, private, no-cache",
				"content-type":  "application/json",
			})
			checkAnswer(t, "unknown key, blocked region", w, http.StatusUnavailableForLegalReasons, want, searchRegionBlockedBody)
			if node.calls != 0 || len(up.calls) != 0 || rate.charged() != 0 {
				t.Fatalf("proxied %d backend %d charged %d, want none", node.calls, len(up.calls), rate.charged())
			}
		})
	}
}

// The fallback log line of a refused API key names the first 8 hex characters of the key's hash
// (`key_hash8`), on any bearer reason the key reached the principal read with; never the key, never more
// of the hash. Expected values are the literal SHA-512 prefixes of key + searchKeySecret, computed
// outside this code.
func TestSearchFallbackLogKeyHash8(t *testing.T) {
	hex8 := regexp.MustCompile(`^[0-9a-f]{8}$`)
	for _, c := range []struct {
		name, target, authz, reason, hash8 string
		setup                              func(t *testing.T, r *auth.Resolver)
	}{
		// sha512("k-unknown" + "search-key-secret") = e65bf6f75c1a...
		{name: "an unknown key (switch off)", authz: "Bearer k-unknown", reason: "bearer-key-unknown", hash8: "e65bf6f7"},
		// sha512("k-revoked" + "search-key-secret") = 494220bfceb2...
		{name: "a revoked key", authz: "Bearer k-revoked", reason: "bearer-key-revoked", hash8: "494220bf",
			setup: func(t *testing.T, r *auth.Resolver) { putPrincipal(t, r, "k-revoked", map[string]any{"revoked": true}) }},
		// Control: a bearer reason with no key read carries no hash.
		{name: "a ?token= (never read)", target: searchModelsPath + "?token=k-unknown", reason: "bearer-query-token"},
	} {
		t.Run(c.name, func(t *testing.T) {
			var buf bytes.Buffer
			reg := prometheus.NewRegistry()
			s, _, _, _ := searchServer(t, reg, true)
			s.Events = &EventLog{Log: slog.New(slog.NewJSONHandler(&buf, nil)), FallbackPerMinute: 10}
			resolver, _ := searchUnknownKeyResolver(t)
			if c.setup != nil {
				c.setup(t, resolver)
			}
			s.Resolver, s.SearchServeCredential = resolver, true
			target := c.target
			if target == "" {
				target = searchModelsPath
			}
			headers := map[string]string{}
			if c.authz != "" {
				headers["Authorization"] = c.authz
			}
			PublicMux(s).ServeHTTP(httptest.NewRecorder(), searchRequest(target, searchToolsBody, headers))
			var lines []map[string]any
			for _, l := range logLines(t, &buf) {
				if l["msg"] == "fallback" {
					lines = append(lines, l)
				}
			}
			if len(lines) != 1 {
				t.Fatalf("%d fallback lines, want 1:\n%s", len(lines), buf.String())
			}
			want := map[string]any{"level": "INFO", "msg": "fallback", "mode": "serve", "endpoint": EndpointSearch, "reason": c.reason}
			if c.hash8 != "" {
				want["key_hash8"] = c.hash8
				if !hex8.MatchString(c.hash8) {
					t.Fatalf("fixture hash %q is not 8 hex characters", c.hash8)
				}
			}
			checkLine(t, lines[0], want)
			out := buf.String()
			if strings.Contains(out, "k-unknown") || strings.Contains(out, "k-revoked") {
				t.Fatalf("the key reached the log:\n%s", out)
			}
			for _, key := range []string{"k-unknown", "k-revoked"} {
				if full := auth.SecretHash(key, searchKeySecret); strings.Contains(out, full[:9]) {
					t.Fatalf("more than 8 characters of the hash reached the log:\n%s", out)
				}
			}
		})
	}
}
