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
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/activesales"
	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// activeSalesGoldenDir holds Node's answers to model.getActiveSales, the cache entries it reads and
// the lookup statement it sends, written by testdata/golden/gen-active-sales.mjs and checked against the
// running service by src/server/services/__tests__/active-sales.feed-go-golden.test.ts.
const activeSalesGoldenDir = "../../testdata/golden/active-sales"

type activeSalesFixture struct {
	Name    string `json:"name"`
	Now     string `json:"now"`
	Request struct {
		Input string `json:"input"`
	} `json:"request"`
	Redis map[string]struct {
		Packed string `json:"packed"`
	} `json:"redis"`
	Expect struct {
		Statements    []remixStatement `json:"statements"`
		SuperjsonBody string           `json:"superjsonBody"`
		DevalueBody   string           `json:"devalueBody"`
	} `json:"expect"`
}

// activeSalesColumns are the lookup's result columns, in the order activesales scans them.
var activeSalesColumns = []string{"modelId", "saleId", "ownerId", "terms", "startsAt", "endsAt", "discountType", "discountAmount"}

func loadActiveSalesFixtures(t *testing.T) []activeSalesFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(activeSalesGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]activeSalesFixture, 0, len(paths))
	lookups, entries := 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx activeSalesFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		lookups += len(fx.Expect.Statements)
		entries += len(fx.Redis)
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them both the cache and the lookup
	// answer something.
	if len(out) < 5 || lookups < 3 || entries < 5 {
		t.Fatalf("%d active-sales fixtures, %d lookups, %d cache entries; want at least 5, 3, 5", len(out), lookups, entries)
	}
	return out
}

// jsArg is a statement argument as JSON.stringify writes Node's: a Date as its ISO string.
func jsArg(v any) any {
	if t, ok := v.(time.Time); ok {
		return t.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return v
}

// activeSalesDB answers the fixture's lookup once, after checking its text and arguments against Node's.
type activeSalesDB struct {
	t    *testing.T
	fx   activeSalesFixture
	mu   sync.Mutex
	used int
}

func (d *activeSalesDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		for _, st := range d.fx.Expect.Statements {
			if remixgallery.NormalizeSQL(st.SQL) != remixgallery.NormalizeSQL(sql) {
				continue
			}
			if sql != st.SQL {
				d.t.Errorf("lookup text differs from Node's beyond whitespace:\n got %q\nwant %q", sql, st.SQL)
			}
			d.used++
			js := make([]any, len(args))
			for i, a := range args {
				js[i] = jsArg(a)
			}
			if a, w := jsonOf(d.t, js), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("lookup args %v, want Node's %v", a, w)
			}
			rows := testkit.NewRows(activeSalesColumns)
			for _, r := range st.Rows {
				row := make([]any, len(activeSalesColumns))
				for i, c := range activeSalesColumns {
					row[i] = r[c]
					if c == "startsAt" || c == "endsAt" {
						at, err := time.Parse(time.RFC3339Nano, r[c].(string))
						if err != nil {
							d.t.Fatal(err)
						}
						row[i] = at
					}
				}
				rows.Data = append(rows.Data, row)
			}
			return rows, nil
		}
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

// activeSalesServer is a server with the route on over the fixture's cache entries and replica rows.
func activeSalesServer(t *testing.T, reg *prometheus.Registry, fx activeSalesFixture) (*Server, *testkit.Redis, *proxyRecorder, *activeSalesDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	db := &activeSalesDB{t: t, fx: fx}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:          NewMetrics(reg),
		Log:              quietLog(),
		AllowedOrigins:   allowed,
		Fallback:         up,
		Resolver:         &auth.Resolver{},
		ServeActiveSales: true,
		WriteDevalue:     true,
		ActiveSales: &activesales.Deps{
			Cache:   &hydrate.PackedReader{Redis: rdb},
			Replica: &testkit.DB{Routes: []testkit.Route{db.route()}},
		},
	}
	return s, rdb, up, db
}

// activeSalesRequest is a signed-in browser's GET of the procedure with input (an allowed Origin), the
// resolver's answer put on the context; user nil sends it signed out.
func activeSalesRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureActiveSales+"?input="+url.QueryEscape(input), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, at the fixture's instant, after sending
// exactly Node's lookup (text and arguments) for exactly the ids the cache does not answer: superjson,
// and devalue for a web client that can read it, both with the private Cache-Control a session's answer
// carries in Node too (applyApiRequestPolicy's default), so no edge keeps it.
// Nothing is proxied and the cache is never written. A moderator gets the same answer.
func TestActiveSalesGolden(t *testing.T) {
	defer clock.Reset()
	for _, fx := range loadActiveSalesFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			now, err := time.Parse(time.RFC3339Nano, fx.Now)
			if err != nil {
				t.Fatal(err)
			}
			clock.Freeze(now)
			formats := []struct {
				name    string
				headers map[string]string
				want    string
			}{
				{"superjson", nil, fx.Expect.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody},
			}
			for _, f := range formats {
				for _, user := range []*auth.SessionUser{{ID: 7001, Username: "viewer"}, {ID: 7002, Username: "mod", IsModerator: true}} {
					reg := prometheus.NewRegistry()
					s, rdb, up, db := activeSalesServer(t, reg, fx)
					before := homeBlockCacheState(rdb)
					w := httptest.NewRecorder()
					PublicMux(s).ServeHTTP(w, activeSalesRequest(fx.Request.Input, user, f.headers))
					if w.Code != http.StatusOK {
						t.Fatalf("%s %s: status %d (served by %q, reasons %v), want 200", f.name, user.Username, w.Code,
							w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointActiveSales))
					}
					body, _ := io.ReadAll(w.Body)
					if string(body) != f.want {
						t.Errorf("%s %s body:\n got %s\nwant %s", f.name, user.Username, body, f.want)
					}
					if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
						t.Errorf("%s: Cache-Control %q, want the private %q (a session's answer)", f.name, cc, apipolicy.PrivateCacheControl())
					}
					if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
						t.Errorf("%s: served by %q, proxied %d times; want go and 0", f.name, w.Header().Get(ServedByHeader), up.calls)
					}
					if after := homeBlockCacheState(rdb); after != before {
						t.Errorf("%s: the cache changed:\n before %s\n after  %s", f.name, before, after)
					}
					if db.used != len(fx.Expect.Statements) {
						t.Errorf("%s: lookup sent %d times, want %d", f.name, db.used, len(fx.Expect.Statements))
					}
					l := map[string]string{"feed_endpoint": EndpointActiveSales, "mode": "serve", "outcome": "served"}
					if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
						t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
					}
				}
			}
		})
	}
}

// endpointFallbackReasons is every feed_go_fallback_total{feed_endpoint=endpoint} reason counted above 0.
func endpointFallbackReasons(t *testing.T, reg *prometheus.Registry, endpoint string) []string {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, mf := range mfs {
		if mf.GetName() != "feed_go_fallback_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			if m.GetCounter().GetValue() == 0 {
				continue
			}
			l := map[string]string{}
			for _, lp := range m.GetLabel() {
				l[lp.GetName()] = lp.GetValue()
			}
			if l["feed_endpoint"] == endpoint {
				out = append(out, l["reason"])
			}
		}
	}
	return out
}
