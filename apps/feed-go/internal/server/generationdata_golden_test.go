package server

import (
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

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
	// Credential is the API key the viewer calls with (createContext's apiKeyId, apiKeyType, subject and
	// tokenScope); nil for a session.
	Credential *struct {
		APIKeyID   int    `json:"apiKeyId"`
		APIKeyType string `json:"apiKeyType"`
		Subject    struct {
			Type string `json:"type"`
			ID   any    `json:"id"`
		} `json:"subject"`
		TokenScope string `json:"tokenScope"`
	} `json:"credential"`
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
		Error string `json:"error"`
		// ErrorBody is the app's response body for an error the app writes here (enforceTokenScope's
		// FORBIDDEN), rendered by the Node golden test through tRPC's HTTP handler.
		ErrorBody     string `json:"errorBody"`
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
	// API keys (FEED_GO_GENERATION_DATA_SERVE_API_KEY on; the OAuth token with
	// FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY too).
	"key-full-own-hidden-meta":   generationdata.CacheNotFound,
	"key-full-stranger":          generationdata.CacheHit,
	"key-scoped-stranger":        generationdata.CacheHit,
	"key-scoped-own-hidden-meta": generationdata.CacheNotFound,
	"oauth-media-read":           generationdata.CacheNotFound,
	// A miss looked up on the replica (FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP on).
	"resources-miss-lookup":  "lookup",
	"resources-miss-no-rows": "lookup",
	// ComfyUI meta (FEED_GO_GENERATION_DATA_COMFY on).
	"comfy-string-controlnet":      generationdata.CacheHit,
	"comfy-workflow-undefined-nan": generationdata.CacheNotFound,
	"comfy-object-engine":          generationdata.CacheNotFound,
	// A rating outside the domain cap (FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED on).
	"capped-session-stripped":     generationdata.CacheHit,
	"capped-session-manager":      generationdata.CacheNotFound,
	"capped-session-no-post":      generationdata.CacheNotFound,
	"key-full-capped-stripped":    generationdata.CacheNotFound,
	"key-scoped-own-capped-comfy": generationdata.CacheNotFound,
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
	"not-visible":            generationdata.ReasonImageNotVisible,
	"owner-blocked":          generationdata.ReasonOwnerBlocked,
	"key-scoped-not-visible": generationdata.ReasonImageNotVisible,
}

// generationDataForbiddenBody is enforceTokenScope's FORBIDDEN on the procedure, as the app writes it for
// one unbatched query: the `key-scoped-no-media-read` golden's bytes, rendered by the Node golden test from
// the real procedure through tRPC's HTTP handler ("" when the fixture is missing, which fails every case
// comparing to it, and TestGenerationDataGolden names the fixture).
var generationDataForbiddenBody = func() string {
	b, err := os.ReadFile(filepath.Join(generationDataGoldenDir, "key-scoped-no-media-read.json"))
	if err != nil {
		return ""
	}
	var fx generationDataFixture
	if json.Unmarshal(b, &fx) != nil {
		return ""
	}
	return fx.Expect.ErrorBody
}()

// generationDataKeyBearer is the API key every credential fixture calls with.
const generationDataKeyBearer = "k-golden-generation-data"

// generationDataKeyServer turns s (generationDataServer's, over rdb) into one that resolves the fixture's
// credential as the app does, with FEED_GO_GENERATION_DATA_SERVE_API_KEY on: the viewer's session entry
// in the session cache, and the key, a cached personal key in the principal cache, or an OAuth client's
// token on the primary only (the app never caches it; FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY on, its
// audit rows written to the returned writer). The lastUsedAt is a minute old: no write due.
func generationDataKeyServer(t *testing.T, s *Server, rdb *testkit.Redis, fx generationDataFixture) *auditWriter {
	t.Helper()
	c := fx.Credential
	scope, err := strconv.ParseInt(c.TokenScope, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	put := func(key string, v any) {
		b, err := msgpack.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(key, b)
	}
	put("session:data2:"+strconv.Itoa(fx.Viewer.ID), map[string]any{"id": fx.Viewer.ID, "username": "viewer",
		"showNsfw": fx.Viewer.ShowNsfw, "browsingLevel": fx.Viewer.BrowsingLevel})
	packed := &hydrate.PackedReader{Redis: rdb}
	s.Resolver = &auth.Resolver{
		Sessions:    packed,
		CookieNames: auth.FixedCookieNames("__Secure-civ-token"),
		APIKeys:     &auth.APIKeys{Cache: packed, Secret: bearerTestSecret, Now: func() time.Time { return now }},
	}
	s.GenerationDataServeAPIKey = true
	if c.Subject.Type == "oauth" {
		client, _ := c.Subject.ID.(string)
		s.Resolver.APIKeys.Primary = oauthRowDB([]any{c.APIKeyID, fx.Viewer.ID, scope, nil, now.Add(-time.Minute), nil, client, c.APIKeyType, nil})
		s.GenerationDataServeOAuthKey = true
		w := &auditWriter{}
		s.OAuthAudit = w
		return w
	}
	sum := sha512.Sum512([]byte(generationDataKeyBearer + bearerTestSecret))
	put("packed:caches:api-key-principal:"+hex.EncodeToString(sum[:]), map[string]any{"apiKey": map[string]any{
		"id": c.APIKeyID, "userId": fx.Viewer.ID, "tokenScope": scope, "tokenScopeWide": scope,
		"lastUsedAt": now.Add(-time.Minute), "buzzLimit": nil, "clientId": nil, "type": c.APIKeyType, "expiresAt": nil,
	}})
	return nil
}

// generationDataOrigins are the two ways an API key's request reaches the procedure: from an allowed
// Origin (the compute), and with none (an API client: createContext admits any Origin for a key that
// stands for a session, here bearerOrigin). A session fixture runs from the allowed Origin only.
func generationDataOrigins(fx generationDataFixture) []string {
	if fx.Credential == nil {
		return []string{"https://site.example"}
	}
	return []string{"https://site.example", ""}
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
		// As the replica hands them back: the int4 columns as int32, not the JSON decoder's float64.
		rows := testkit.NewRows(st.Columns)
		for _, r := range st.Rows {
			row := make([]any, len(r))
			for i, v := range r {
				if f, ok := v.(float64); ok && f == math.Trunc(f) && math.Abs(f) <= math.MaxInt32 {
					v = int32(f)
				}
				row[i] = v
			}
			rows.Data = append(rows.Data, row)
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
			// FEED_GO_GENERATION_DATA_COMFY on.
			Comfy: true,
			// FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED on.
			MediaCapped: true,
			Observe:     m.ObserveGenerationDataResourcesCache,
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
		if v == "" {
			r.Header.Del(k) // an empty value: no such header at all
		}
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, after sending exactly Node's statements
// (text and arguments): superjson, and devalue for a web client that can read it, both with the private
// Cache-Control a session's answer carries in Node too. Nothing is proxied and the cache is never
// written. Where Node throws NOT_FOUND the request is handed back, by name, and proxied; where it throws
// enforceTokenScope's FORBIDDEN, that is answered here with no statement sent. A credential fixture is
// sent as its API key in the Authorization header and resolved by a real resolver (the viewer is
// whatever it resolves to), from an allowed Origin and from none; an OAuth client's token admitted and
// answered here gets exactly one scope-usage audit row.
func TestGenerationDataGolden(t *testing.T) {
	fixtures := loadGenerationDataFixtures(t)
	keyed := 0
	for _, fx := range fixtures {
		if fx.Credential != nil {
			keyed++
		}
	}
	if keyed < 7 {
		t.Fatalf("%d credential fixtures, want at least 7", keyed)
	}
	for _, fx := range fixtures {
		for _, origin := range generationDataOrigins(fx) {
			t.Run(fx.Name+"/origin="+origin, func(t *testing.T) { checkGenerationDataGolden(t, fx, origin) })
		}
	}
}

// checkGenerationDataGolden is TestGenerationDataGolden for one fixture and Origin ("" sends none).
func checkGenerationDataGolden(t *testing.T, fx generationDataFixture, origin string) {
	t.Helper()
	if want := map[bool]string{true: "blue.example", false: "green.example"}[fx.CanViewNsfw]; fx.Host != want {
		t.Fatalf("host %q for canViewNsfw %v, want %q", fx.Host, fx.CanViewNsfw, want)
	}
	user := &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer", ShowNsfw: fx.Viewer.ShowNsfw, BrowsingLevel: fx.Viewer.BrowsingLevel}
	// headers are the request's own: the Origin, and a credential fixture's key (whose viewer the
	// resolver reads, so none is put on the context).
	headers := map[string]string{"Origin": origin}
	if fx.Credential != nil {
		user = nil
		headers["Authorization"] = "Bearer " + generationDataKeyBearer
	}
	with := func(extra map[string]string) map[string]string {
		out := map[string]string{}
		for k, v := range headers {
			out[k] = v
		}
		for k, v := range extra {
			out[k] = v
		}
		return out
	}
	if fx.Expect.Error == "FORBIDDEN" {
		if fx.Credential == nil {
			t.Fatalf("a session fixture Node refuses FORBIDDEN")
		}
		reg := prometheus.NewRegistry()
		s, rdb, up, db := generationDataServer(t, reg, fx)
		audit := generationDataKeyServer(t, s, rdb, fx)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, nil, headers))
		s.WaitOAuthAudit()
		if fx.Expect.ErrorBody == "" {
			t.Fatalf("a FORBIDDEN fixture without Node's body")
		}
		if body := w.Body.String(); w.Code != http.StatusForbidden || body != fx.Expect.ErrorBody {
			t.Errorf("status %d body %s (reasons %v), want Node's 403 %s", w.Code, body, endpointFallbackReasons(t, reg, EndpointGenerationData), fx.Expect.ErrorBody)
		}
		if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 || len(db.used) != 0 {
			t.Errorf("served by %q, proxied %d times, statements %v; want go, 0 and none", w.Header().Get(ServedByHeader), up.calls, db.used)
		}
		if audit != nil && len(audit.rows()) != 0 {
			t.Errorf("audit rows %v for a refused call, want none", audit.rows())
		}
		return
	}
	if fx.Expect.Error != "" {
		reason, ok := generationDataNotFound[fx.Name]
		if !ok || fx.Expect.Error != "NOT_FOUND" {
			t.Fatalf("Node answers %s; no hand-back is named for it", fx.Expect.Error)
		}
		reg := prometheus.NewRegistry()
		s, rdb, up, db := generationDataServer(t, reg, fx)
		var audit *auditWriter
		if fx.Credential != nil {
			audit = generationDataKeyServer(t, s, rdb, fx)
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, headers))
		s.WaitOAuthAudit()
		if audit != nil && len(audit.rows()) != 0 {
			t.Errorf("audit rows %v for a call handed back, want none", audit.rows())
		}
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
		{"superjson", with(nil), fx.Expect.SuperjsonBody},
		{"devalue", with(map[string]string{"x-client": "web", "x-client-version": "5.1.0"}), fx.Expect.DevalueBody},
	}
	for _, f := range formats {
		reg := prometheus.NewRegistry()
		s, rdb, up, db := generationDataServer(t, reg, fx)
		var audit *auditWriter
		if fx.Credential != nil {
			audit = generationDataKeyServer(t, s, rdb, fx)
		}
		before := homeBlockCacheState(rdb)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, f.headers))
		s.WaitOAuthAudit()
		if audit != nil {
			want := []any{wantAuditSQL, fx.Viewer.ID, "client-g1", "MediaRead", ProcedureGenerationData, 200}
			if rows := audit.rows(); len(rows) != 1 || !reflect.DeepEqual(rows[0], want) {
				t.Errorf("%s: audit rows %v, want one %v", f.name, rows, want)
			}
		}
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

// postGenerationDataSSR posts fx's input to the SSR serve endpoint on the internal mux as the image page's
// prefetch does (the shadow-shaped body: the forwarded host and the page's viewer, user's id), resolved as
// user (nil: signed out).
func postGenerationDataSSR(t *testing.T, s *Server, fx generationDataFixture, user *auth.SessionUser, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(ShadowRequest{Input: fx.Request.Input, Headers: headers})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if user != nil {
		ctx = auth.WithResolved(ctx, user, nil)
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, SSRServePathPrefix+ProcedureGenerationData, strings.NewReader(string(body)))
	InternalMux(s, http.NotFoundHandler(), false).ServeHTTP(w, r)
	return w
}

// goldenSSRViewer is fx's viewer as a resolved session.
func goldenSSRViewer(fx generationDataFixture) *auth.SessionUser {
	return &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer", ShowNsfw: fx.Viewer.ShowNsfw, BrowsingLevel: fx.Viewer.BrowsingLevel}
}

// generationDataPageHeaders are the headers the image page sends for fx: its host and its own viewer.
func generationDataPageHeaders(fx generationDataFixture) map[string]string {
	return map[string]string{"host": fx.Host, SSRViewerHeader: strconv.Itoa(fx.Viewer.ID)}
}

// The SSR serve endpoint (FEED_GO_GENERATION_DATA_SERVE_SSR on, the public route's switch off) answers
// the image page's image.getGenerationData prefetch with exactly the superjson envelope of Node's answer
// (the golden tRPC body's `result.data`, which generation-data.feed-go-golden.test.ts holds to the real
// procedure), after sending exactly Node's statements. It never proxies, never writes the cache, and
// counts under mode ssr. Where Node throws NOT_FOUND it hands back by name, a 204 the page answers itself.
// A credential fixture is not a page prefetch (the page forwards its session cookies, never an API key) and
// is skipped here; TestGenerationDataGolden holds it on the public route.
func TestGenerationDataSSRGolden(t *testing.T) {
	served, notFound, keyed, wantNotFound := 0, 0, 0, len(generationDataNotFound)
	for _, fx := range loadGenerationDataFixtures(t) {
		if fx.Credential != nil {
			keyed++
			if _, ok := generationDataNotFound[fx.Name]; ok {
				wantNotFound--
			}
			continue
		}
		t.Run(fx.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, up, db := generationDataServer(t, reg, fx)
			s.GenerationDataServeSSR = true
			s.ServeGenerationData = false // the public route's switch is not this endpoint's
			before := homeBlockCacheState(rdb)
			w := postGenerationDataSSR(t, s, fx, goldenSSRViewer(fx), generationDataPageHeaders(fx))
			if up.calls != 0 {
				t.Errorf("proxied %d times, want 0", up.calls)
			}
			if after := homeBlockCacheState(rdb); after != before {
				t.Errorf("the cache changed:\n before %s\n after  %s", before, after)
			}
			if fx.Expect.Error != "" {
				reason := generationDataNotFound[fx.Name]
				if reason == "" {
					t.Fatalf("Node answers %s; no hand-back is named for it", fx.Expect.Error)
				}
				if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode ||
					w.Header().Get(HandbackReasonHeader) != reason {
					t.Errorf("%d served by %q reason %q, want 204 node %q", w.Code,
						w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader), reason)
				}
				notFound++
				return
			}
			if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("status %d served by %q (reason %q), want 200 go", w.Code,
					w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader))
			}
			if got, want := w.Body.String(), ssrEnvelope(t, fx.Expect.SuperjsonBody); got != want {
				t.Errorf("body:\n got %s\nwant %s", got, want)
			}
			for _, st := range fx.Statements {
				if db.used[st.Name] != 1 {
					t.Errorf("%s sent %d times, want once", st.Name, db.used[st.Name])
				}
			}
			l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": ModeSSR, "outcome": "served"}
			if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
				t.Errorf("requests%v = %v, want 1", l, v)
			}
			served++
		})
	}
	// Positive control: every branch ran, over every fixture of each kind.
	if served < 8 || notFound != wantNotFound || keyed < 7 {
		t.Fatalf("%d served, %d NOT_FOUND hand-backs, %d credential fixtures skipped; want at least 8, %d and at least 7",
			served, notFound, keyed, wantNotFound)
	}
}

// generationDataOnSite is fx with its image's meta made on-site (`civitaiResources`, no `Version`): Node
// answers it (onSite true), this port hands it back as generation-data-on-site.
func generationDataOnSite(t *testing.T, fx generationDataFixture) generationDataFixture {
	t.Helper()
	out := fx
	out.Statements = append([]generationDataStatement(nil), fx.Statements...)
	for i, st := range out.Statements {
		if st.Name != "fields" {
			continue
		}
		col := -1
		for j, c := range st.Columns {
			if c == "meta" {
				col = j
			}
		}
		if col < 0 || len(st.Rows) != 1 {
			t.Fatalf("fields statement %v rows %d: no meta column to rewrite", st.Columns, len(st.Rows))
		}
		row := append([]any(nil), st.Rows[0]...)
		row[col] = `{"prompt": "on site", "steps": 20, "civitaiResources": [{"modelVersionId": 51001}]}`
		st.Rows = [][]any{row}
		out.Statements[i] = st
		return out
	}
	t.Fatalf("fixture %s has no fields statement", fx.Name)
	return out
}

// The SSR serve endpoint hands back, by name and as a 204 the page answers itself (never proxied):
// every request while FEED_GO_GENERATION_DATA_SERVE_SSR is off, nothing read (the public route's switch
// on does not open it); and, on, a signed-out page, a moderator, an API key's user, a banned viewer, a
// page whose viewer is absent or is not the session resolved here, and an on-site image.
func TestGenerationDataSSRHandBacks(t *testing.T) {
	var base generationDataFixture
	for _, fx := range loadGenerationDataFixtures(t) {
		if fx.Name == "offsite-a1111-cached" {
			base = fx
		}
	}
	if base.Name == "" {
		t.Fatal("no offsite-a1111-cached fixture")
	}
	viewer := goldenSSRViewer(base)
	with := func(f func(u *auth.SessionUser)) *auth.SessionUser {
		u := *viewer
		f(&u)
		return &u
	}
	page := generationDataPageHeaders(base)
	otherViewer := map[string]string{"host": base.Host, SSRViewerHeader: strconv.Itoa(base.Viewer.ID + 1)}
	anonViewer := map[string]string{"host": base.Host, SSRViewerHeader: "anon"}
	noViewer := map[string]string{"host": base.Host}
	cases := []struct {
		name    string
		on      bool
		fx      generationDataFixture
		user    *auth.SessionUser
		headers map[string]string
		reason  string
		// read: whether anything may be read (the cache or the replica) before the hand-back.
		read bool
	}{
		{"switch off", false, base, viewer, page, "generation-data-ssr-off", false},
		{"signed out", true, base, nil, anonViewer, ReasonGenerationDataSignedOut, false},
		{"moderator", true, base, with(func(u *auth.SessionUser) { u.IsModerator = true }), page, ReasonGenerationDataModerator, false},
		{"api key", true, base, with(func(u *auth.SessionUser) { u.APIKey = true }), page, ReasonGenerationDataAPIKey, false},
		{"banned", true, base, with(func(u *auth.SessionUser) { u.Banned = true }), page, "generation-data-banned", false},
		{"another viewer", true, base, viewer, otherViewer, ReasonGenerationDataViewer, false},
		{"page signed out, session resolved", true, base, viewer, anonViewer, ReasonGenerationDataViewer, false},
		{"no viewer header", true, base, viewer, noViewer, ReasonGenerationDataViewer, false},
		{"on-site", true, generationDataOnSite(t, base), viewer, page, generationdata.ReasonOnSite, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, up, db := generationDataServer(t, reg, c.fx)
			s.GenerationDataServeSSR = c.on
			s.ServeGenerationData = true // the public route's switch does not open (or close) this endpoint
			w := postGenerationDataSSR(t, s, c.fx, c.user, c.headers)
			if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode ||
				w.Header().Get(HandbackReasonHeader) != c.reason {
				t.Errorf("%d served by %q reason %q, want 204 node %q", w.Code,
					w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader), c.reason)
			}
			if up.calls != 0 {
				t.Errorf("proxied %d times, want 0", up.calls)
			}
			read := rdb.Calls + db.used["visibility"] + db.used["fields"]
			if !c.read && read != 0 {
				t.Errorf("%d reads before the hand-back (cache %d, statements %v), want none", read, rdb.Calls, db.used)
			}
			if c.read && db.used["fields"] != 1 {
				t.Errorf("statements %v, want the fields read once", db.used)
			}
			l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": ModeSSR, "reason": c.reason}
			if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
				t.Errorf("fallback%v = %v, want 1", l, v)
			}
		})
	}
}

// The public route ignores a page viewer header: SSR mode alone checks it, so a browser sending one
// changes nothing there.
func TestGenerationDataPublicIgnoresSSRViewer(t *testing.T) {
	for _, fx := range loadGenerationDataFixtures(t) {
		if fx.Name != "offsite-a1111-cached" {
			continue
		}
		reg := prometheus.NewRegistry()
		s, _, _, _ := generationDataServer(t, reg, fx)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, goldenSSRViewer(fx),
			map[string]string{SSRViewerHeader: "1"}))
		if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
			t.Errorf("status %d served by %q, want 200 go", w.Code, w.Header().Get(ServedByHeader))
		}
		return
	}
	t.Fatal("no offsite-a1111-cached fixture")
}

// generationDataCappedFixtures are the fixtures whose image is rated outside the domain cap for a viewer
// who is not its owner on a session or a full-scope key: answered only with
// FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED on.
var generationDataCappedFixtures = []string{
	"capped-session-stripped", "capped-session-manager", "capped-session-no-post",
	"key-full-capped-stripped", "key-scoped-own-capped-comfy",
}

// With FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED off, every capped fixture TestGenerationDataGolden
// answers is handed back `generation-data-media-capped` after the visibility statement alone (no
// collection-manager read, no fields), and proxied; the other served fixtures are answered as before.
func TestGenerationDataGoldenMediaCappedOff(t *testing.T) {
	capped, other := 0, 0
	for _, fx := range loadGenerationDataFixtures(t) {
		if fx.Expect.Error != "" {
			continue
		}
		isCapped := slices.Contains(generationDataCappedFixtures, fx.Name)
		t.Run(fx.Name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, up, db := generationDataServer(t, reg, fx)
			s.GenerationDataRoute.MediaCapped = false
			var user *auth.SessionUser
			headers := map[string]string{}
			if fx.Credential != nil {
				generationDataKeyServer(t, s, rdb, fx)
				headers["Authorization"] = "Bearer " + generationDataKeyBearer
			} else {
				user = &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer", ShowNsfw: fx.Viewer.ShowNsfw, BrowsingLevel: fx.Viewer.BrowsingLevel}
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, headers))
			s.WaitOAuthAudit()
			if !isCapped {
				if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
					t.Errorf("status %d served by %q (reasons %v), want 200 go", w.Code, w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointGenerationData))
				}
				return
			}
			if up.calls != 1 || w.Header().Get(ServedByHeader) == ServedByGo {
				t.Errorf("proxied %d times, served by %q; want 1 and not go", up.calls, w.Header().Get(ServedByHeader))
			}
			if db.used["visibility"] != 1 || db.used["collection-manager"] != 0 || db.used["fields"] != 0 {
				t.Errorf("statements %v; want the visibility statement once and nothing else", db.used)
			}
			l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": generationdata.ReasonMediaCapped}
			if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
				t.Errorf("fallback%v = %v, want 1 (reasons %v)", l, v, endpointFallbackReasons(t, reg, EndpointGenerationData))
			}
		})
		if isCapped {
			capped++
		} else {
			other++
		}
	}
	// Positive control: every capped fixture ran, and served fixtures outside the cap too.
	if capped != len(generationDataCappedFixtures) || other < 8 {
		t.Fatalf("%d capped fixtures, %d others; want %d and at least 8", capped, other, len(generationDataCappedFixtures))
	}
}

// A failed collection-manager read is the generation-data-media-capped-lookup hand-back, before the
// generation fields are read.
func TestGenerationDataMediaCappedLookupFailed(t *testing.T) {
	for _, fx := range loadGenerationDataFixtures(t) {
		if fx.Name != "capped-session-stripped" {
			continue
		}
		reg := prometheus.NewRegistry()
		s, _, up, db := generationDataServer(t, reg, fx)
		s.GenerationDataRoute.Replica = &testkit.DB{Routes: []testkit.Route{
			{Match: `"CollectionContributor"`, Rows: func([]any) (*testkit.Rows, error) { return nil, errors.New("replica down") }},
			db.route(),
		}}
		user := &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer", ShowNsfw: fx.Viewer.ShowNsfw, BrowsingLevel: fx.Viewer.BrowsingLevel}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, user, nil))
		if up.calls != 1 || db.used["fields"] != 0 {
			t.Errorf("proxied %d times, statements %v; want 1 and no fields read", up.calls, db.used)
		}
		l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": generationdata.ReasonMediaCappedLookup}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("fallback%v = %v, want 1 (reasons %v)", l, v, endpointFallbackReasons(t, reg, EndpointGenerationData))
		}
		return
	}
	t.Fatal("no capped-session-stripped fixture")
}
