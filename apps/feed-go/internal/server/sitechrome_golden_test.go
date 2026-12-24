package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitechrome"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// siteChromeGoldenDir holds Node's answers to system.getLiveNow and system.getSiteStatus and the cache
// value each reads, written by testdata/golden/gen-site-chrome.mjs and checked against the running
// services by src/server/services/__tests__/site-chrome.feed-go-golden.test.ts.
const siteChromeGoldenDir = "../../testdata/golden/site-chrome"

type siteChromeFixture struct {
	Name      string `json:"name"`
	Procedure string `json:"procedure"`
	Now       string `json:"now"`
	Domain    string `json:"domain"`
	// bug.getLatest: the SERVER_DOMAIN_* configuration, the request's Host and the Cache-Control Node's
	// real edgeCacheIt and buildTrpcCacheHeaders give the answer (bug-latest-route.feed-go-golden.test.ts).
	ServerDomains map[string]struct {
		Primary string   `json:"primary"`
		Aliases []string `json:"aliases"`
	} `json:"serverDomains"`
	Host         string `json:"host"`
	CacheControl string `json:"cacheControl"`
	DB           *struct {
		SQLArgs []any `json:"sqlArgs"`
		Row     *struct {
			UpdatedAt string `json:"updatedAt"`
		} `json:"row"`
	} `json:"db"`
	Redis map[string]struct {
		String *string `json:"string"`
		Packed string  `json:"packed"`
	} `json:"redis"`
	Expect struct {
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

// siteChromePublicCacheControl is edgeCacheIt({ ttl: CacheTTL.xs })'s header in production: browser
// min(60, 60), edge 60, stale-while-revalidate 30 (edge-cache-headers.ts). A literal, not
// trpc.ResultCacheControl, so the test does not derive its expectation from the code it checks.
const siteChromePublicCacheControl = "public, max-age=60, s-maxage=60, stale-while-revalidate=30"

func loadSiteChromeFixtures(t *testing.T) []siteChromeFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(siteChromeGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]siteChromeFixture, 0, len(paths))
	per := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx siteChromeFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		per[fx.Procedure]++
		out = append(out, fx)
	}
	// Positive control: the glob found fixtures for both procedures.
	if per[ProcedureLiveNow] < 4 || per[ProcedureSiteStatus] < 6 || per[ProcedureBugLatest] < 4 {
		t.Fatalf("site-chrome fixtures per procedure %v; want at least 4 live-now, 6 site-status, 4 bug-latest", per)
	}
	return out
}

// siteChromeHosts are the test's host colors: <color>.example for each color; any other host has none.
var siteChromeHosts = browsing.HostColors{"green": {"green.example"}, "blue": {"blue.example"}, "red": {"red.example"}}

// siteChromeHost is the Host a request for fx carries: the fixture's own, else one for its domain color.
func siteChromeHost(fx siteChromeFixture) string {
	if fx.Host != "" {
		return fx.Host
	}
	if fx.Domain == "" {
		return "other.example"
	}
	return fx.Domain + ".example"
}

// siteChromeHostsOf is fx's SERVER_DOMAIN_* configuration read the way production reads it (config.Load
// over the same environment variables Node's serverDomainMap reads), else siteChromeHosts.
func siteChromeHostsOf(t *testing.T, fx siteChromeFixture) (browsing.HostColors, map[string]string) {
	t.Helper()
	if len(fx.ServerDomains) == 0 {
		return siteChromeHosts, nil
	}
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, color := range []string{"green", "blue", "red"} {
		up := strings.ToUpper(color)
		d := fx.ServerDomains[color]
		t.Setenv("SERVER_DOMAIN_"+up, d.Primary)
		t.Setenv("SERVER_DOMAIN_"+up+"_ALIASES", strings.Join(d.Aliases, ","))
	}
	c, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	return c.Hosts, c.HostPrimaries
}

// bugLatestDB answers LatestBugSQL with the fixture's row after checking its text and arguments.
type bugLatestDB struct {
	t    *testing.T
	fx   siteChromeFixture
	mu   sync.Mutex
	used int
}

func (d *bugLatestDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.used++
		if sql != sitechrome.LatestBugSQL {
			d.t.Errorf("statement %q, want LatestBugSQL", sql)
		}
		if d.fx.DB == nil {
			d.t.Errorf("%s: a statement for a fixture with no db", d.fx.Name)
			return nil, errors.New("unexpected statement")
		}
		js := make([]any, len(args))
		for i, a := range args {
			js[i] = jsArg(a)
		}
		if a, w := jsonOf(d.t, js), jsonOf(d.t, d.fx.DB.SQLArgs); !reflect.DeepEqual(a, w) {
			d.t.Errorf("args %v, want %v", a, w)
		}
		rows := testkit.NewRows([]string{"updatedAt"})
		if d.fx.DB.Row != nil {
			at, err := time.Parse(time.RFC3339Nano, d.fx.DB.Row.UpdatedAt)
			if err != nil {
				d.t.Fatal(err)
			}
			rows.Data = append(rows.Data, []any{at})
		}
		return rows, nil
	}}
}

// siteChromeServer is a server with the chrome routes on over the fixture's cache values and row.
func siteChromeServer(t *testing.T, reg *prometheus.Registry, fx siteChromeFixture) (*Server, *testkit.Redis, *proxyRecorder) {
	s, rdb, up, _ := siteChromeServerDB(t, reg, fx)
	return s, rdb, up
}

func siteChromeServerDB(t *testing.T, reg *prometheus.Registry, fx siteChromeFixture) (*Server, *testkit.Redis, *proxyRecorder, *bugLatestDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis {
		switch {
		case v.String != nil:
			rdb.SetString(k, []byte(*v.String))
		default:
			b, err := base64.StdEncoding.DecodeString(v.Packed)
			if err != nil {
				t.Fatal(err)
			}
			rdb.SetString(k, b)
		}
	}
	up := &proxyRecorder{}
	db := &bugLatestDB{t: t, fx: fx}
	hosts, primaries := siteChromeHostsOf(t, fx)
	s := &Server{
		Metrics:         NewMetrics(reg),
		Log:             quietLog(),
		AllowedOrigins:  allowed,
		Fallback:        up,
		Resolver:        &auth.Resolver{},
		Hosts:           hosts,
		HostPrimaries:   primaries,
		ServeLiveNow:    true,
		ServeSiteStatus: true,
		ServeBugLatest:  true,
		WriteDevalue:    true,
		SiteChrome:      &sitechrome.Deps{Redis: rdb},
		BugLatest:       &sitechrome.BugDeps{Replica: &testkit.DB{Routes: []testkit.Route{db.route()}}, ReadTimeout: DefaultRequestBudget},
	}
	return s, rdb, up, db
}

// siteChromeRequest is a browser's GET of procedure with input (an allowed Origin), the resolver's
// answer put on the context; user nil sends it signed out.
func siteChromeRequest(procedure, input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	target := "/api/trpc/" + procedure
	if input != "" {
		target += "?input=" + url.QueryEscape(input)
	}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, target, nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

func siteChromeEndpoint(procedure string) string {
	switch procedure {
	case ProcedureLiveNow:
		return EndpointLiveNow
	case ProcedureBugLatest:
		return EndpointBugLatest
	}
	return EndpointSiteStatus
}

// The public routes answer what Node answers, byte for byte, at the fixture's instant, for every viewer
// the routes serve (signed out with the input a signed-out browser sends, signed in with the `authed`
// input, a moderator, and with no input at all): superjson always, a web client that reads devalue
// included, because the answer is edge-cacheable (edgeCacheIt pins it), with edgeCacheIt's public
// Cache-Control. Nothing is proxied and the cache is never written; exactly one key is read.
func TestSiteChromeGolden(t *testing.T) {
	defer clock.Reset()
	viewers := []struct {
		name  string
		user  *auth.SessionUser
		input string
	}{
		{"signed out", nil, `{"json":{}}`},
		{"signed in", &auth.SessionUser{ID: 7001, Username: "viewer"}, `{"json":{"authed":true}}`},
		{"moderator", &auth.SessionUser{ID: 7002, Username: "mod", IsModerator: true}, `{"json":{"authed":true}}`},
		{"no input", &auth.SessionUser{ID: 7001, Username: "viewer"}, ""},
	}
	for _, fx := range loadSiteChromeFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			now, err := time.Parse(time.RFC3339Nano, fx.Now)
			if err != nil {
				t.Fatal(err)
			}
			clock.Freeze(now)
			for _, v := range viewers {
				for _, hdr := range []map[string]string{nil, {"x-client": "web", "x-client-version": "5.1.0"}} {
					reg := prometheus.NewRegistry()
					s, rdb, up, db := siteChromeServerDB(t, reg, fx)
					before := homeBlockCacheState(rdb)
					w := httptest.NewRecorder()
					r := siteChromeRequest(fx.Procedure, v.input, v.user, hdr)
					r.Host = siteChromeHost(fx)
					PublicMux(s).ServeHTTP(w, r)
					if w.Code != http.StatusOK {
						t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", v.name, w.Code,
							w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, siteChromeEndpoint(fx.Procedure)))
					}
					body, _ := io.ReadAll(w.Body)
					if string(body) != fx.Expect.SuperjsonBody {
						t.Errorf("%s %v body:\n got %s\nwant %s", v.name, hdr, body, fx.Expect.SuperjsonBody)
					}
					wantCC := siteChromePublicCacheControl
					if fx.CacheControl != "" {
						wantCC = fx.CacheControl // Node's, from its real header code
					}
					if cc := w.Header().Get("Cache-Control"); cc != wantCC {
						t.Errorf("%s: Cache-Control %q, want %q", v.name, cc, wantCC)
					}
					if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
						t.Errorf("%s: served by %q, proxied %d times; want go and 0", v.name, w.Header().Get(ServedByHeader), up.calls)
					}
					if after := homeBlockCacheState(rdb); after != before {
						t.Errorf("%s: the cache changed:\n before %s\n after  %s", v.name, before, after)
					}
					wantCache, wantDB := 1, 0
					if fx.Procedure == ProcedureBugLatest {
						wantCache, wantDB = 0, 1
					}
					if rdb.Calls != wantCache || db.used != wantDB {
						t.Errorf("%s: %d cache round trips, %d statements; want %d, %d", v.name, rdb.Calls, db.used, wantCache, wantDB)
					}
					l := map[string]string{"feed_endpoint": siteChromeEndpoint(fx.Procedure), "mode": "serve", "outcome": "served"}
					if n, _ := metricValue(t, reg, "feed_go_requests_total", l); n != 1 {
						t.Errorf("%s: requests%v = %v, want 1", v.name, l, n)
					}
				}
			}
		})
	}
}

// In a batch (FEED_GO_SERVE_TRPC_BATCH), each call is the app's batch element: devalue for a web client
// that reads it (the app never edge-caches a batch, so it is not pinned to superjson), and the batch
// carries the private Cache-Control. Both procedures of one page's chrome ride one batch.
func TestSiteChromeBatchGolden(t *testing.T) {
	defer clock.Reset()
	var live, status *siteChromeFixture
	fxs := loadSiteChromeFixtures(t)
	for i := range fxs {
		switch fxs[i].Name {
		case "live-now-true":
			live = &fxs[i]
		case "site-status-red-fresh":
			status = &fxs[i]
		}
	}
	if live == nil || status == nil {
		t.Fatal("missing live-now-true or site-status-red-fresh")
	}
	now, err := time.Parse(time.RFC3339Nano, status.Now)
	if err != nil {
		t.Fatal(err)
	}
	clock.Freeze(now)
	merged := *status
	merged.Redis = map[string]struct {
		String *string `json:"string"`
		Packed string  `json:"packed"`
	}{}
	for k, v := range live.Redis {
		merged.Redis[k] = v
	}
	for k, v := range status.Redis {
		merged.Redis[k] = v
	}
	reg := prometheus.NewRegistry()
	s, _, up := siteChromeServer(t, reg, merged)
	s.ServeTRPCBatch = true
	in := `{"json":{"authed":true}}`
	q := url.Values{"batch": {"1"}, "input": {`{"0":` + in + `,"1":` + in + `}`}}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureLiveNow+","+ProcedureSiteStatus+"?"+q.Encode(), nil)
	r.Header.Set("Origin", "https://site.example")
	r.Header.Set("x-client", "web")
	r.Header.Set("x-client-version", "5.1.0")
	r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: 7001, Username: "viewer"}, nil))
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusOK || up.calls != 0 {
		t.Fatalf("status %d, proxied %d; want 200 served here", w.Code, up.calls)
	}
	elem := func(body string) string {
		var env struct {
			Result struct {
				Data json.RawMessage `json:"data"`
			} `json:"result"`
		}
		if err := json.Unmarshal([]byte(body), &env); err != nil {
			t.Fatal(err)
		}
		return `{"result":{"data":` + string(env.Result.Data) + `}}`
	}
	want := "[" + elem(live.Expect.DevalueBody) + "," + elem(status.Expect.DevalueBody) + "]"
	if got := w.Body.String(); got != want {
		t.Errorf("batch body:\n got %s\nwant %s", got, want)
	}
	if cc := w.Header().Get("Cache-Control"); cc == siteChromePublicCacheControl {
		t.Errorf("a batch carries the public Cache-Control %q", cc)
	}
}

// siteChromeHandedBack asserts the request was proxied to the Node app once, as itself, under reason
// on endpoint, and nothing was served.
func siteChromeHandedBack(t *testing.T, name, endpoint string, reg *prometheus.Registry, w *httptest.ResponseRecorder, up *proxyRecorder, reason string) {
	t.Helper()
	if w.Code != http.StatusTeapot || up.calls != 1 {
		t.Errorf("%s: code %d, proxied %d; want the upstream's 418, proxied once", name, w.Code, up.calls)
	}
	if got := w.Header().Get(ServedByHeader); got != ServedByNode {
		t.Errorf("%s: %s = %q, want %q", name, ServedByHeader, got, ServedByNode)
	}
	if got := endpointFallbackReasons(t, reg, endpoint); !slices.Equal(got, []string{reason}) {
		t.Errorf("%s: fallback reasons %v, want [%s]", name, got, reason)
	}
}

// freezeSiteChrome freezes the clock at fx's instant (the caller resets it).
func freezeSiteChrome(t *testing.T, fx siteChromeFixture) {
	t.Helper()
	now, err := time.Parse(time.RFC3339Nano, fx.Now)
	if err != nil {
		t.Fatal(err)
	}
	clock.Freeze(now)
}

// siteChromeFixtureNamed is the fixture named name.
func siteChromeFixtureNamed(t *testing.T, name string) siteChromeFixture {
	t.Helper()
	for _, fx := range loadSiteChromeFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no site-chrome fixture %q", name)
	return siteChromeFixture{}
}

// Off (the default), each route reads nothing: every request is its `*-off` fallback, proxied to the
// Node app as it came. Turning one on leaves the other off.
func TestSiteChromeOffHandsBack(t *testing.T) {
	if s := (&Server{}); s.ServeLiveNow || s.ServeSiteStatus {
		t.Fatal("a chrome switch is on in a zero Server")
	}
	for _, c := range []struct {
		fixture, procedure, endpoint, reason string
		liveOn, statusOn                     bool
	}{
		{"live-now-true", ProcedureLiveNow, EndpointLiveNow, "live-now-off", false, true},
		{"site-status-red-fresh", ProcedureSiteStatus, EndpointSiteStatus, "site-status-off", true, false},
	} {
		fx := siteChromeFixtureNamed(t, c.fixture)
		reg := prometheus.NewRegistry()
		s, rdb, up := siteChromeServer(t, reg, fx)
		s.ServeLiveNow, s.ServeSiteStatus = c.liveOn, c.statusOn
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, siteChromeRequest(c.procedure, `{"json":{}}`, nil, nil))
		siteChromeHandedBack(t, c.reason, c.endpoint, reg, w, up, c.reason)
		if rdb.Calls != 0 {
			t.Errorf("%s: %d cache calls, want none", c.reason, rdb.Calls)
		}
	}
}

// The routes' hand-backs, each from a servable request with one thing changed and each under its own
// reason; the unchanged request (the control) is served.
func TestSiteChromeRouteHandsBack(t *testing.T) {
	defer clock.Reset()
	type tc struct {
		name   string
		user   *auth.SessionUser
		mutate func(r *http.Request)
		reason string // "" = served
	}
	for _, p := range []struct {
		fixture, procedure, endpoint, banned, apiKey string
	}{
		{"live-now-true", ProcedureLiveNow, EndpointLiveNow, ReasonLiveNowBanned, ReasonLiveNowAPIKey},
		{"site-status-red-fresh", ProcedureSiteStatus, EndpointSiteStatus, ReasonSiteStatusBanned, ReasonSiteStatusAPIKey},
	} {
		fx := siteChromeFixtureNamed(t, p.fixture)
		freezeSiteChrome(t, fx)
		viewer := &auth.SessionUser{ID: 7001, Username: "viewer"}
		cases := []tc{
			{"control", viewer, func(*http.Request) {}, ""},
			{"a POST", viewer, func(r *http.Request) { r.Method = http.MethodPost }, "method"},
			{"a batch on the single route", viewer, func(r *http.Request) {
				r.URL.RawQuery = "batch=1&input=" + url.QueryEscape(`{"0":{"json":{}}}`)
			}, "input-envelope"},
			{"the superjson undefined envelope", viewer, func(r *http.Request) {
				r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":null,"meta":{"values":["undefined"],"v":1}}`)
			}, "input-envelope"},
			{"an input that is not an envelope", viewer, func(r *http.Request) {
				r.URL.RawQuery = "input=" + url.QueryEscape(`{"authed":true}`)
			}, "input-envelope"},
			{"a banned session", &auth.SessionUser{ID: 7003, Username: "banned", Banned: true}, func(*http.Request) {}, p.banned},
			{"an API key's user", &auth.SessionUser{ID: 7004, Username: "key", APIKey: true}, func(*http.Request) {}, p.apiKey},
			{"an API key (none configured here)", nil, func(r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
			{"the verified-crawler header", viewer, func(r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
		}
		for _, c := range cases {
			reg := prometheus.NewRegistry()
			s, rdb, up := siteChromeServer(t, reg, fx)
			before := homeBlockCacheState(rdb)
			r := siteChromeRequest(p.procedure, `{"json":{"authed":true}}`, c.user, nil)
			c.mutate(r)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			name := p.endpoint + ": " + c.name
			if c.reason == "" {
				if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody {
					t.Errorf("%s: code %d, proxied %d, reasons %v; want Node's answer served here", name, w.Code, up.calls,
						endpointFallbackReasons(t, reg, p.endpoint))
				}
				continue
			}
			siteChromeHandedBack(t, name, p.endpoint, reg, w, up, c.reason)
			if after := homeBlockCacheState(rdb); after != before {
				t.Errorf("%s: the cache changed", name)
			}
		}
	}
}

// On without its store wired, every request is handed back (`site-chrome-unconfigured`); a failed read
// and an unreadable value are handed back under the package's reasons, and the cache is never written
// (Node evicts an unreadable packed value; this service leaves it for Node).
func TestSiteChromeStoreHandsBack(t *testing.T) {
	cases := []struct {
		name, fixture, procedure, endpoint, reason string
		setup                                      func(s *Server, rdb *testkit.Redis)
	}{
		{"live-now unconfigured", "live-now-true", ProcedureLiveNow, EndpointLiveNow, "site-chrome-unconfigured",
			func(s *Server, _ *testkit.Redis) { s.SiteChrome = nil }},
		{"site-status unconfigured", "site-status-red-fresh", ProcedureSiteStatus, EndpointSiteStatus, "site-chrome-unconfigured",
			func(s *Server, _ *testkit.Redis) { s.SiteChrome = &sitechrome.Deps{} }},
		{"live-now read fails", "live-now-true", ProcedureLiveNow, EndpointLiveNow, sitechrome.ReasonLiveNowRead,
			func(_ *Server, rdb *testkit.Redis) { rdb.Err = errors.New("connection reset") }},
		{"site-status read fails", "site-status-red-fresh", ProcedureSiteStatus, EndpointSiteStatus, sitechrome.ReasonSiteStatusRead,
			func(_ *Server, rdb *testkit.Redis) { rdb.Err = errors.New("connection reset") }},
		{"site-status not msgpack", "site-status-red-fresh", ProcedureSiteStatus, EndpointSiteStatus, sitechrome.ReasonSiteStatusValue,
			func(_ *Server, rdb *testkit.Redis) { rdb.SetString(sitechrome.SiteStatusKey, []byte{0xc1}) }},
	}
	for _, c := range cases {
		fx := siteChromeFixtureNamed(t, c.fixture)
		reg := prometheus.NewRegistry()
		s, rdb, up := siteChromeServer(t, reg, fx)
		c.setup(s, rdb)
		before := homeBlockCacheState(rdb)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, siteChromeRequest(c.procedure, `{"json":{"authed":true}}`, &auth.SessionUser{ID: 7001, Username: "viewer"}, nil))
		siteChromeHandedBack(t, c.name, c.endpoint, reg, w, up, c.reason)
		if after := homeBlockCacheState(rdb); after != before {
			t.Errorf("%s: the cache changed", c.name)
		}
	}
}

// bug.getLatest's own hand-backs and input reads, from the fixture's servable request with one thing
// changed. A `domain` in the input is validated and then ignored (applyRequestDomainColor overwrites
// it); the domain is the Host's walked color (getRequestDomainColor), never the board color: a blue
// alias whose primary is the red host still reads blue.
func TestBugLatestRouteCases(t *testing.T) {
	defer clock.Reset()
	fx := siteChromeFixtureNamed(t, "bug-latest-blue")
	freezeSiteChrome(t, fx)
	viewer := &auth.SessionUser{ID: 7001, Username: "viewer"}
	cases := []struct {
		name   string
		mutate func(s *Server, r *http.Request)
		reason string // "" = served with the fixture's answer
	}{
		{"control", func(*Server, *http.Request) {}, ""},
		{"a valid domain key, ignored", func(_ *Server, r *http.Request) {
			r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{"authed":true,"domain":"red"}}`)
		}, ""},
		{"a key the schema strips", func(_ *Server, r *http.Request) {
			r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{"limit":5}}`)
		}, ""},
		{"blue alias of a red primary reads blue", func(s *Server, _ *http.Request) {
			s.HostPrimaries = map[string]string{"blue": "red.example"}
		}, ""},
		{"a domain outside the enum", func(_ *Server, r *http.Request) {
			r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{"domain":"purple"}}`)
		}, "input-invalid"},
		{"a domain that is not a string", func(_ *Server, r *http.Request) {
			r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":{"domain":1}}`)
		}, "input-invalid"},
		{"a host with a port", func(_ *Server, r *http.Request) { r.Host = "blue.example:443" }, ReasonBugLatestHostPort},
		{"a banned session", func(_ *Server, r *http.Request) {
			*r = *r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: 7003, Banned: true}, nil))
		}, ReasonBugLatestBanned},
		{"an API key's user", func(_ *Server, r *http.Request) {
			*r = *r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: 7004, APIKey: true}, nil))
		}, ReasonBugLatestAPIKey},
		{"unconfigured", func(s *Server, _ *http.Request) { s.BugLatest = nil }, "site-chrome-unconfigured"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, _, up, db := siteChromeServerDB(t, reg, fx)
		r := siteChromeRequest(ProcedureBugLatest, `{"json":{"authed":true}}`, viewer, nil)
		r.Host = siteChromeHost(fx)
		c.mutate(s, r)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody || db.used != 1 {
				t.Errorf("%s: code %d, proxied %d, statements %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls, db.used,
					endpointFallbackReasons(t, reg, EndpointBugLatest))
			}
			continue
		}
		siteChromeHandedBack(t, c.name, EndpointBugLatest, reg, w, up, c.reason)
		if db.used != 0 {
			t.Errorf("%s: %d statements sent for a hand-back", c.name, db.used)
		}
	}
}

// A failed statement is handed back (`bug-latest-read`) and not memoized: the next call asks again.
// A served answer is memoized for the minute per domain: a second call sends nothing.
func TestBugLatestMemoAndFailure(t *testing.T) {
	defer clock.Reset()
	fx := siteChromeFixtureNamed(t, "bug-latest-red")
	freezeSiteChrome(t, fx)
	reg := prometheus.NewRegistry()
	s, _, up, db := siteChromeServerDB(t, reg, fx)
	failing := true
	inner := db.route()
	s.BugLatest = &sitechrome.BugDeps{Replica: &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		if failing {
			return nil, errors.New("replica down")
		}
		return inner.SQLRows(sql, args)
	}}}}, ReadTimeout: DefaultRequestBudget}
	do := func() *httptest.ResponseRecorder {
		r := siteChromeRequest(ProcedureBugLatest, `{"json":{}}`, nil, nil)
		r.Host = siteChromeHost(fx)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		return w
	}
	if w := do(); w.Code != http.StatusTeapot || up.calls != 1 {
		t.Fatalf("failed statement: code %d, proxied %d; want handed back", w.Code, up.calls)
	}
	if got := endpointFallbackReasons(t, reg, EndpointBugLatest); !slices.Equal(got, []string{sitechrome.ReasonBugLatestRead}) {
		t.Errorf("reasons %v", got)
	}
	failing = false
	for i := 0; i < 2; i++ {
		if w := do(); w.Code != http.StatusOK || w.Body.String() != fx.Expect.SuperjsonBody {
			t.Fatalf("call %d: %d %s", i, w.Code, w.Body.String())
		}
	}
	if db.used != 1 {
		t.Errorf("%d statements over two served calls, want 1 (the memo)", db.used)
	}
	clock.Freeze(clock.Now().Add(sitechrome.LatestBugTTL))
	db.fx.DB.SQLArgs = []any{jsArg(clock.Now()), db.fx.DB.SQLArgs[1]}
	if w := do(); w.Code != http.StatusOK || db.used != 2 {
		t.Errorf("after the TTL: code %d, statements %d; want a fresh read", w.Code, db.used)
	}
}
