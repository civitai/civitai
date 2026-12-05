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
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/votabletags"
)

// votableTagsGoldenDir holds Node's answers to tag.getVotableTags, the statements it sends and the
// cache entries it reads, written by testdata/golden/gen-votable-tags.mjs and checked against the
// running handler by src/server/services/__tests__/votable-tags.feed-go-golden.test.ts.
const votableTagsGoldenDir = "../../testdata/golden/votable-tags"

type votableStatement struct {
	Name    string   `json:"name"`
	SQL     string   `json:"sql"`
	Args    []any    `json:"args"`
	Columns []string `json:"columns"`
	Rows    [][]any  `json:"rows"`
}

type votableFixture struct {
	Name   string `json:"name"`
	Now    string `json:"now"`
	Viewer struct {
		ID int `json:"id"`
	} `json:"viewer"`
	Music   bool `json:"music"`
	Request struct {
		Input string `json:"input"`
	} `json:"request"`
	Redis struct {
		Packed map[string]struct {
			Packed string `json:"packed"`
		} `json:"packed"`
		HiddenPrefs struct {
			Key    string            `json:"key"`
			Fields map[string]string `json:"fields"`
		} `json:"hiddenPrefs"`
	} `json:"redis"`
	Statements []votableStatement `json:"statements"`
	Expect     struct {
		Error         string `json:"error"`
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

// votableCacheOutcome is how the image-tags cache answers each served fixture
// (feed_go_votable_tags_cache_total's outcome).
var votableCacheOutcome = map[string]string{
	"cached-wd-filter":         votabletags.CacheHit,
	"slice-before-wd-check":    votabletags.CacheHit,
	"not-found-marker":         votabletags.CacheNotFound,
	"miss-looked-up-own-image": votabletags.CacheLookup,
	"debounce-no-rows":         votabletags.CacheLookup,
}

// votableCacheCounts is feed_go_votable_tags_cache_total by outcome.
func votableCacheCounts(t *testing.T, reg *prometheus.Registry) map[string]float64 {
	t.Helper()
	out := map[string]float64{}
	for _, o := range votabletags.CacheOutcomes {
		v, found := metricValue(t, reg, "feed_go_votable_tags_cache_total", map[string]string{"feed_endpoint": EndpointVotableTags, "outcome": o})
		if !found {
			t.Fatalf("feed_go_votable_tags_cache_total{outcome=%q} is not exported", o)
		}
		out[o] = v
	}
	return out
}

// votableNotFound is the hand-back each NOT_FOUND fixture is answered with.
var votableNotFound = map[string]string{
	"not-visible":   votabletags.ReasonImageNotVisible,
	"owner-blocked": votabletags.ReasonOwnerBlocked,
}

func loadVotableFixtures(t *testing.T) []votableFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(votableTagsGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]votableFixture, 0, len(paths))
	lookups, entries, errs := 0, 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx votableFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Statements {
			if st.Name == "lookup" {
				lookups++
			}
		}
		entries += len(fx.Redis.Packed)
		if fx.Expect.Error != "" {
			errs++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them the cache, the lookup and
	// Node's NOT_FOUND all answer something.
	if len(out) < 7 || lookups < 2 || entries < 4 || errs < 2 {
		t.Fatalf("%d votable-tags fixtures, %d lookups, %d cache entries, %d NOT_FOUNDs; want at least 7, 2, 4, 2",
			len(out), lookups, entries, errs)
	}
	return out
}

// votableDB answers each of the fixture's statements after checking its text and arguments against
// Node's. Go reads the votes alongside the visibility statement, where Node reads them last, so on a
// NOT_FOUND fixture (which holds only the statements Node sends) the votes statement answers no row.
type votableDB struct {
	t    *testing.T
	fx   votableFixture
	mu   sync.Mutex
	used map[string]int
}

func (d *votableDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		for _, st := range d.fx.Statements {
			if remixgallery.NormalizeSQL(st.SQL) != remixgallery.NormalizeSQL(sql) {
				continue
			}
			if sql != st.SQL {
				d.t.Errorf("%s text differs from Node's beyond whitespace:\n got %q\nwant %q", st.Name, sql, st.SQL)
			}
			d.used[st.Name]++
			js := make([]any, len(args))
			for i, a := range args {
				js[i] = jsArg(a)
			}
			if a, w := jsonOf(d.t, js), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("%s args %v, want Node's %v", st.Name, a, w)
			}
			rows := testkit.NewRows(st.Columns)
			for _, r := range st.Rows {
				row := append([]any(nil), r...)
				for i, c := range st.Columns {
					if s, ok := row[i].(string); ok && c == "lastUpvote" {
						at, err := time.Parse(time.RFC3339Nano, s)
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
		if sql == votabletags.VotesSQL && d.fx.Expect.Error != "" {
			return testkit.NewRows([]string{"tagId", "vote"}), nil
		}
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

// votableServer is a server with the route on over the fixture's cache entries, blocked-by list and
// replica rows, the viewer's music flag the fixture's.
func votableServer(t *testing.T, reg *prometheus.Registry, fx votableFixture) (*Server, *testkit.Redis, *proxyRecorder, *votableDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis.Packed {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	if len(fx.Redis.HiddenPrefs.Fields) > 0 {
		fields := map[string]string{}
		for f, v := range fx.Redis.HiddenPrefs.Fields {
			b, err := base64.StdEncoding.DecodeString(v)
			if err != nil {
				t.Fatal(err)
			}
			fields[f] = string(b)
		}
		rdb.SetHash(fx.Redis.HiddenPrefs.Key, fields)
	}
	db := &votableDB{t: t, fx: fx, used: map[string]int{}}
	up := &proxyRecorder{}
	m := NewMetrics(reg)
	s := &Server{
		Metrics:          m,
		Log:              quietLog(),
		AllowedOrigins:   allowed,
		Fallback:         up,
		Resolver:         &auth.Resolver{},
		Music:            &stubUserFlag{on: fx.Music},
		ServeVotableTags: true,
		WriteDevalue:     true,
		VotableTags: &votabletags.Deps{
			Cache:   &hydrate.PackedReader{Redis: rdb},
			Replica: &testkit.DB{Routes: []testkit.Route{db.route()}},
			Prefs:   &modelfeed.PackedHiddenPrefs{Redis: rdb},
			Observe: m.ObserveVotableTagsCache,
		},
	}
	return s, rdb, up, db
}

// votableRequest is a signed-in browser's GET of the procedure with input (an allowed Origin), the
// resolver's answer put on the context; user nil sends it signed out.
func votableRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureVotableTags+"?input="+url.QueryEscape(input), nil)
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
// exactly Node's statements (text and arguments): superjson, and devalue for a web client that can read
// it, both with the private Cache-Control a session's answer carries in Node too. Nothing is proxied
// and the cache is never written. Where Node throws NOT_FOUND the request is handed back, by name, and
// proxied.
func TestVotableTagsGolden(t *testing.T) {
	defer clock.Reset()
	for _, fx := range loadVotableFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			now, err := time.Parse(time.RFC3339Nano, fx.Now)
			if err != nil {
				t.Fatal(err)
			}
			clock.Freeze(now)
			user := &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer"}
			if fx.Expect.Error != "" {
				reason, ok := votableNotFound[fx.Name]
				if !ok || fx.Expect.Error != "NOT_FOUND" {
					t.Fatalf("Node answers %s; no hand-back is named for it", fx.Expect.Error)
				}
				reg := prometheus.NewRegistry()
				s, _, up, db := votableServer(t, reg, fx)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, votableRequest(fx.Request.Input, user, nil))
				if up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo {
					t.Errorf("proxied %d times, served by %q; want 1 and not go", up.calls, w.Header().Get(ServedByHeader))
				}
				if db.used["visibility"] != 1 || db.used["lookup"] != 0 {
					t.Errorf("statements %v; want the visibility statement once and no lookup", db.used)
				}
				l := map[string]string{"feed_endpoint": EndpointVotableTags, "mode": "serve", "reason": reason}
				if c := votableCacheCounts(t, reg); c[votabletags.CacheHit]+c[votabletags.CacheNotFound]+c[votabletags.CacheLookup] != 0 {
					t.Errorf("cache outcomes %v on a NOT_FOUND, want none (the cache is not read past the hand-back)", c)
				}
				if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
					t.Errorf("fallback%v = %v, want 1 (reasons %v)", l, v, endpointFallbackReasons(t, reg, EndpointVotableTags))
				}
				return
			}
			formats := []struct {
				name    string
				headers map[string]string
				want    string
			}{
				{"superjson", nil, fx.Expect.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody},
			}
			for _, f := range formats {
				reg := prometheus.NewRegistry()
				s, rdb, up, db := votableServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, votableRequest(fx.Request.Input, user, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointVotableTags))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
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
				// The music flag decides the visibility statement (the fixtures hold it on and off): read
				// once, for this viewer.
				if flag := s.Music.(*stubUserFlag); len(flag.calls) != 1 || flag.calls[0].entityID != strconv.Itoa(fx.Viewer.ID) {
					t.Errorf("%s: music flag reads %+v, want one for %d", f.name, flag.calls, fx.Viewer.ID)
				}
				for _, st := range fx.Statements {
					if db.used[st.Name] != 1 {
						t.Errorf("%s: %s sent %d times, want once", f.name, st.Name, db.used[st.Name])
					}
				}
				// The cache outcome is counted once, under the fixture's outcome only.
				want, ok := votableCacheOutcome[fx.Name]
				if !ok {
					t.Fatalf("no cache outcome named for fixture %s", fx.Name)
				}
				for o, v := range votableCacheCounts(t, reg) {
					if w := map[bool]float64{true: 1, false: 0}[o == want]; v != w {
						t.Errorf("%s: feed_go_votable_tags_cache_total{outcome=%q} = %v, want %v", f.name, o, v, w)
					}
				}
				l := map[string]string{"feed_endpoint": EndpointVotableTags, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}

// feed_go_votable_tags_cache_total exists at 0 for every outcome on a fresh registry.
func TestVotableTagsCacheOutcomesAreSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for o, v := range votableCacheCounts(t, reg) {
		if v != 0 {
			t.Errorf("outcome %s = %v at construction, want 0", o, v)
		}
	}
	if len(votabletags.CacheOutcomes) != 3 {
		t.Errorf("outcomes %v, want hit, not_found and lookup", votabletags.CacheOutcomes)
	}
}
