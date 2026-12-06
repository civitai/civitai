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

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// generationDataGoldenDir holds Node's answers to image.getGenerationData, the statements it sends and
// the cache entries it reads, written by testdata/golden/gen-generation-data.mjs and checked against
// the running procedure by src/server/services/__tests__/generation-data.feed-go-golden.test.ts.
const generationDataGoldenDir = "../../testdata/golden/generation-data"

type generationDataStatement struct {
	Name    string   `json:"name"`
	SQL     string   `json:"sql"`
	Args    []any    `json:"args"`
	Columns []string `json:"columns"`
	Rows    [][]any  `json:"rows"`
}

type generationDataFixture struct {
	Name   string `json:"name"`
	Viewer struct {
		ID            int  `json:"id"`
		ShowNsfw      bool `json:"showNsfw"`
		BrowsingLevel int  `json:"browsingLevel"`
	} `json:"viewer"`
	Host        string `json:"host"`
	CanViewNsfw bool   `json:"canViewNsfw"`
	Music       bool   `json:"music"`
	Request     struct {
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
	Statements []generationDataStatement `json:"statements"`
	Expect     struct {
		Error         string `json:"error"`
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

// generationDataCacheOutcome is how the image-resources cache answers each served fixture
// (feed_go_generation_data_resources_cache_total's outcome).
var generationDataCacheOutcome = map[string]string{
	"offsite-a1111-cached":     generationdata.CacheHit,
	"own-image-sfw-faces":      generationdata.CacheHit,
	"hidden-meta-no-resources": generationdata.CacheNotFound,
	"null-meta":                generationdata.CacheHit,
	"meta-not-object":          generationdata.CacheNotFound,
	"engine-type-js-key-order": generationdata.CacheHit,
	// A miss looked up on the replica (FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP on).
	"resources-miss-lookup":  "lookup",
	"resources-miss-no-rows": "lookup",
}

// generationDataGoResourcesSQL is the text feed-go sends for an image-resources miss: hydrate's copy of
// imageResourcesQuery (its `= ANY` list and text casts; src/server/redis/__tests__/
// image-resources.sql.behavior.test.ts holds the two to the same rows and order). Node's text is the
// fixture's `resources` statement; this pins feed-go's, its argument the one image id as a list.
const generationDataGoResourcesSQL = `SELECT ir."imageId", ir."modelVersionId", ir.strength, ir.detected, m.id AS "modelId", m.name AS "modelName", m.type::text AS "modelType", mv.name AS "versionName", mv."baseModel"::text AS "baseModel", m.poi, m.minor
FROM "ImageResourceNew" ir
JOIN "ModelVersion" mv ON ir."modelVersionId" = mv.id
JOIN "Model" m ON mv."modelId" = m.id
WHERE ir."imageId" = ANY($1::int[])
ORDER BY ir."imageId", ir."modelVersionId"`

// generationDataNotFound is the hand-back each NOT_FOUND fixture is answered with.
var generationDataNotFound = map[string]string{
	"not-visible":   generationdata.ReasonImageNotVisible,
	"owner-blocked": generationdata.ReasonOwnerBlocked,
}

// generationDataHosts are the fixtures' hosts: blue shows mature content, green does not; neither is
// red, as in the app's test environment (no board color: the .com site).
var generationDataHosts = browsing.HostColors{"blue": {"blue.example"}, "green": {"green.example"}}

func generationDataCacheCounts(t *testing.T, reg *prometheus.Registry) map[string]float64 {
	t.Helper()
	out := map[string]float64{}
	for _, o := range generationdata.CacheOutcomes {
		v, found := metricValue(t, reg, "feed_go_generation_data_resources_cache_total", map[string]string{"feed_endpoint": EndpointGenerationData, "outcome": o})
		if !found {
			t.Fatalf("feed_go_generation_data_resources_cache_total{outcome=%q} is not exported", o)
		}
		out[o] = v
	}
	return out
}

func loadGenerationDataFixtures(t *testing.T) []generationDataFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(generationDataGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]generationDataFixture, 0, len(paths))
	faces, lookups, entries, errs := 0, 0, 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx generationDataFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Statements {
			switch st.Name {
			case "faces":
				faces++
			case "resources":
				lookups++
			}
		}
		entries += len(fx.Redis.Packed)
		if fx.Expect.Error != "" {
			errs++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them the faces read, the
	// image-resources lookup, the cache and Node's NOT_FOUND all answer something.
	if len(out) < 10 || faces < 4 || lookups < 2 || entries < 6 || errs < 2 {
		t.Fatalf("%d generation-data fixtures, %d faces reads, %d resources lookups, %d cache entries, %d NOT_FOUNDs; want at least 10, 4, 2, 6, 2",
			len(out), faces, lookups, entries, errs)
	}
	return out
}

// generationDataDB answers each of the fixture's statements after checking its text and arguments
// against Node's.
type generationDataDB struct {
	t    *testing.T
	fx   generationDataFixture
	mu   sync.Mutex
	used map[string]int
}

func (d *generationDataDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		if sql == generationDataGoResourcesSQL {
			return d.resources(args)
		}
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
				rows.Data = append(rows.Data, append([]any(nil), r...))
			}
			return rows, nil
		}
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

// resources answers feed-go's image-resources lookup from the fixture's `resources` statement (Node's
// lookup of the same miss): its argument is the statement's one image id, as a list.
func (d *generationDataDB) resources(args []any) (*testkit.Rows, error) {
	for _, st := range d.fx.Statements {
		if st.Name != "resources" {
			continue
		}
		d.used[st.Name]++
		if a, w := jsonOf(d.t, args), jsonOf(d.t, []any{st.Args}); !reflect.DeepEqual(a, w) {
			d.t.Errorf("resources args %v, want %v (Node's %v as a list)", a, w, st.Args)
		}
		rows := testkit.NewRows(st.Columns)
		for _, r := range st.Rows {
			rows.Data = append(rows.Data, append([]any(nil), r...))
		}
		return rows, nil
	}
	d.t.Errorf("an image-resources lookup, where Node reads the cache")
	return nil, errors.New("unexpected statement")
}

// generationDataServer is a server with the route on over the fixture's cache entries, blocked-by list
// and replica rows, the viewer's music flag the fixture's.
func generationDataServer(t *testing.T, reg *prometheus.Registry, fx generationDataFixture) (*Server, *testkit.Redis, *proxyRecorder, *generationDataDB) {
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
	db := &generationDataDB{t: t, fx: fx, used: map[string]int{}}
	replica := &testkit.DB{Routes: []testkit.Route{db.route()}}
	up := &proxyRecorder{}
	m := NewMetrics(reg)
	s := &Server{
		Metrics:             m,
		Log:                 quietLog(),
		AllowedOrigins:      allowed,
		Fallback:            up,
		Resolver:            &auth.Resolver{},
		Music:               &stubUserFlag{on: fx.Music},
		Hosts:               generationDataHosts,
		ServeGenerationData: true,
		WriteDevalue:        true,
		GenerationDataRoute: &generationdata.Deps{
			Cache:   &hydrate.PackedReader{Redis: rdb},
			Replica: replica,
			Prefs:   &modelfeed.PackedHiddenPrefs{Redis: rdb},
			// FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP on, image-resource-use-write known off.
			Resources: &hydrate.ImageResourceLookup{
				Sources:     &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: rdb}, Replica: replica},
				FromReplica: func() bool { return true },
			},
			Observe: m.ObserveGenerationDataResourcesCache,
		},
	}
	return s, rdb, up, db
}

// generationDataRequest is a signed-in browser's GET of the procedure with input on host (an allowed
// Origin), the resolver's answer put on the context; user nil sends it signed out.
func generationDataRequest(host, input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureGenerationData+"?input="+url.QueryEscape(input), nil)
	r.Host = host
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, after sending exactly Node's statements
// (text and arguments): superjson, and devalue for a web client that can read it, both with the private
// Cache-Control a session's answer carries in Node too. Nothing is proxied and the cache is never
// written. Where Node throws NOT_FOUND the request is handed back, by name, and proxied.
func TestGenerationDataGolden(t *testing.T) {
	for _, fx := range loadGenerationDataFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			if want := map[bool]string{true: "blue.example", false: "green.example"}[fx.CanViewNsfw]; fx.Host != want {
				t.Fatalf("host %q for canViewNsfw %v, want %q", fx.Host, fx.CanViewNsfw, want)
			}
			user := &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer", ShowNsfw: fx.Viewer.ShowNsfw, BrowsingLevel: fx.Viewer.BrowsingLevel}
			if fx.Expect.Error != "" {
				reason, ok := generationDataNotFound[fx.Name]
				if !ok || fx.Expect.Error != "NOT_FOUND" {
					t.Fatalf("Node answers %s; no hand-back is named for it", fx.Expect.Error)
				}
				reg := prometheus.NewRegistry()
				s, _, up, db := generationDataServer(t, reg, fx)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, nil))
				if up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo {
					t.Errorf("proxied %d times, served by %q; want 1 and not go", up.calls, w.Header().Get(ServedByHeader))
				}
				if db.used["visibility"] != 1 || db.used["fields"] != 0 || db.used["faces"] != 0 {
					t.Errorf("statements %v; want the visibility statement once and nothing else", db.used)
				}
				if c := generationDataCacheCounts(t, reg); c[generationdata.CacheHit]+c[generationdata.CacheNotFound]+c[generationdata.CacheMiss] != 0 {
					t.Errorf("cache outcomes %v on a NOT_FOUND, want none", c)
				}
				l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": reason}
				if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
					t.Errorf("fallback%v = %v, want 1 (reasons %v)", l, v, endpointFallbackReasons(t, reg, EndpointGenerationData))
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
				s, rdb, up, db := generationDataServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointGenerationData))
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
				// The music flag decides the visibility statement (every fixture holds it off; the
				// statement with it on is held by the comment-section-route and votable-tags goldens):
				// read once, for this viewer.
				if flag := s.Music.(*stubUserFlag); len(flag.calls) != 1 || flag.calls[0].entityID != strconv.Itoa(fx.Viewer.ID) {
					t.Errorf("%s: music flag reads %+v, want one for %d", f.name, flag.calls, fx.Viewer.ID)
				}
				for _, st := range fx.Statements {
					if db.used[st.Name] != 1 {
						t.Errorf("%s: %s sent %d times, want once", f.name, st.Name, db.used[st.Name])
					}
				}
				want, ok := generationDataCacheOutcome[fx.Name]
				if !ok {
					t.Fatalf("no cache outcome named for fixture %s", fx.Name)
				}
				for o, v := range generationDataCacheCounts(t, reg) {
					if w := map[bool]float64{true: 1, false: 0}[o == want]; v != w {
						t.Errorf("%s: feed_go_generation_data_resources_cache_total{outcome=%q} = %v, want %v", f.name, o, v, w)
					}
				}
				l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}

// feed_go_generation_data_resources_cache_total exists at 0 for every outcome on a fresh registry.
func TestGenerationDataCacheOutcomesAreSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for o, v := range generationDataCacheCounts(t, reg) {
		if v != 0 {
			t.Errorf("outcome %s = %v at construction, want 0", o, v)
		}
	}
	if !reflect.DeepEqual(generationdata.CacheOutcomes, []string{"hit", "not_found", "lookup", "miss"}) {
		t.Errorf("outcomes %v, want hit, not_found, lookup and miss", generationdata.CacheOutcomes)
	}
}

// With FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP off (the default) an image-resources miss is handed
// back by name, before the generation fields are read, and nothing is looked up: as before the
// switch. An invariant guard of the default, not regression coverage.
func TestGenerationDataResourcesMissHandedBackWithLookupOff(t *testing.T) {
	n := 0
	for _, fx := range loadGenerationDataFixtures(t) {
		if generationDataCacheOutcome[fx.Name] != "lookup" {
			continue
		}
		n++
		t.Run(fx.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, _, up, db := generationDataServer(t, reg, fx)
			s.GenerationDataRoute.Resources = nil
			user := &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer", ShowNsfw: fx.Viewer.ShowNsfw, BrowsingLevel: fx.Viewer.BrowsingLevel}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, nil))
			if up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo {
				t.Errorf("proxied %d times, served by %q; want 1 and not go", up.calls, w.Header().Get(ServedByHeader))
			}
			if db.used["resources"] != 0 || db.used["fields"] != 0 {
				t.Errorf("statements %v; want no lookup and no fields read", db.used)
			}
			l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": generationdata.ReasonResourcesMiss}
			if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
				t.Errorf("fallback%v = %v, want 1 (reasons %v)", l, v, endpointFallbackReasons(t, reg, EndpointGenerationData))
			}
			if c := generationDataCacheCounts(t, reg); c[generationdata.CacheMiss] != 1 {
				t.Errorf("cache outcomes %v, want one miss", c)
			}
		})
	}
	if n < 2 {
		t.Fatalf("%d miss fixtures, want at least 2", n)
	}
}
