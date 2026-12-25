package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auctions"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/entitycollaborators"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The fixtures of entityCollaborator.get and auction.getAll, written by
// testdata/golden/gen-signed-in-reads.mjs and checked against the real Node code by
// src/server/services/__tests__/signed-in-reads.feed-go-golden.test.ts.
const (
	entityCollaboratorsGoldenDir = "../../testdata/golden/entity-collaborators"
	auctionsGoldenDir            = "../../testdata/golden/auctions"
)

type goldenExpect struct {
	SuperjsonBody string `json:"superjsonBody"`
	DevalueBody   string `json:"devalueBody"`
}

type collabStatement struct {
	SQL  string           `json:"sql"`
	Args []any            `json:"args"`
	Rows []map[string]any `json:"rows"`
}

type collabFixture struct {
	Name       string            `json:"name"`
	UserID     int               `json:"userId"`
	Input      map[string]any    `json:"input"`
	Statements []collabStatement `json:"statements"`
	HandBack   string            `json:"handBack"`
	Expect     goldenExpect      `json:"expect"`
}

func loadGoldenDir[T any](t *testing.T, dir string) []T {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]T, 0, len(paths))
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx T
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		out = append(out, fx)
	}
	return out
}

func loadCollabFixtures(t *testing.T) []collabFixture {
	t.Helper()
	out := loadGoldenDir[collabFixture](t, entityCollaboratorsGoldenDir)
	// Positive control: the glob found the fixtures, with statements, reads skipped and a hand-back.
	served, reads, handBacks := 0, 0, 0
	for _, fx := range out {
		if fx.HandBack != "" {
			handBacks++
			continue
		}
		served++
		reads += len(fx.Statements)
	}
	if served < 6 || reads < 3 || handBacks < 1 {
		t.Fatalf("%d served fixtures (%d statements), %d hand-backs; want at least 6 (3), 1", served, reads, handBacks)
	}
	return out
}

func collabFixtureNamed(t *testing.T, name string) collabFixture {
	t.Helper()
	for _, fx := range loadCollabFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no entity-collaborators fixture %q", name)
	return collabFixture{}
}

func (fx collabFixture) input(t *testing.T, authed bool) string {
	t.Helper()
	m := map[string]any{}
	for k, v := range fx.Input {
		m[k] = v
	}
	if authed {
		m["authed"] = true
	}
	b, err := json.Marshal(map[string]any{"json": m})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// collabDB answers the fixture's statement, matched by its exact text and arguments; used counts sends.
type collabDB struct {
	t    *testing.T
	fx   collabFixture
	mu   sync.Mutex
	used int
}

func (d *collabDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.used++
		for _, st := range d.fx.Statements {
			if st.SQL != sql || !reflect.DeepEqual(jsonOf(d.t, args), jsonOf(d.t, st.Args)) {
				continue
			}
			cols := []string{"postUserId", "collaboratorUserId", "entityId", "entityType", "status"}
			rows := testkit.NewRows(cols)
			for _, r := range st.Rows {
				row := make([]any, len(cols))
				for i, c := range cols {
					if f, ok := r[c].(float64); ok {
						row[i] = int64(f)
					} else {
						row[i] = r[c]
					}
				}
				rows.Data = append(rows.Data, row)
			}
			return rows, nil
		}
		d.t.Errorf("%s: a statement the fixture does not hold:\n%q %v", d.fx.Name, sql, args)
		return nil, errors.New("unexpected statement")
	}}
}

func collabServer(t *testing.T, reg *prometheus.Registry, fx collabFixture) (*Server, *proxyRecorder, *collabDB) {
	t.Helper()
	up := &proxyRecorder{}
	db := &collabDB{t: t, fx: fx}
	s := &Server{
		Metrics:                  NewMetrics(reg),
		Log:                      quietLog(),
		AllowedOrigins:           allowed,
		Fallback:                 up,
		Resolver:                 &auth.Resolver{},
		ServeEntityCollaborators: true,
		WriteDevalue:             true,
		EntityCollaborators:      &testkit.DB{Routes: []testkit.Route{db.route()}},
	}
	return s, up, db
}

var webClient = map[string]string{"x-client": "web", "x-client-version": "5.1.0"}

// The public route answers what Node answers, byte for byte, for a signed-in viewer (with the `authed`
// input the web client sends), a moderator and a viewer who owns nothing here: superjson, and devalue
// for a web client that reads it, with the private Cache-Control. It sends exactly Node's statement (a
// post) or none (any other type), and proxies nothing. A fixture marked handBack is handed back by name.
func TestEntityCollaboratorsGolden(t *testing.T) {
	for _, fx := range loadCollabFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			for _, v := range []struct {
				name string
				user *auth.SessionUser
			}{
				{"signed in", &auth.SessionUser{ID: fx.UserID, Username: "viewer"}},
				{"moderator", &auth.SessionUser{ID: fx.UserID + 100, Username: "mod", IsModerator: true}},
			} {
				for _, f := range []struct {
					name string
					hdr  map[string]string
					want string
				}{
					{"superjson", nil, fx.Expect.SuperjsonBody},
					{"devalue", webClient, fx.Expect.DevalueBody},
				} {
					reg := prometheus.NewRegistry()
					s, up, db := collabServer(t, reg, fx)
					w := httptest.NewRecorder()
					PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureEntityCollaborators, fx.input(t, true), v.user, f.hdr))
					if db.used != len(fx.Statements) {
						t.Errorf("%s %s: %d statements, want %d", v.name, f.name, db.used, len(fx.Statements))
					}
					if fx.HandBack != "" {
						siteChromeHandedBack(t, v.name+" "+f.name, EndpointEntityCollaborators, reg, w, up, fx.HandBack)
						continue
					}
					if w.Code != http.StatusOK {
						t.Fatalf("%s %s: status %d (reasons %v), want 200", v.name, f.name, w.Code, endpointFallbackReasons(t, reg, EndpointEntityCollaborators))
					}
					if got := w.Body.String(); got != f.want {
						t.Errorf("%s %s body:\n got %s\nwant %s", v.name, f.name, got, f.want)
					}
					if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
						t.Errorf("%s %s: Cache-Control %q, want the private one", v.name, f.name, cc)
					}
					if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
						t.Errorf("%s %s: served by %q, proxied %d", v.name, f.name, w.Header().Get(ServedByHeader), up.calls)
					}
				}
			}
		})
	}
}

// Off (the default), nothing is read: every request is `entity-collaborators-off`, proxied as it came.
func TestEntityCollaboratorsOffHandsBack(t *testing.T) {
	if (&Server{}).ServeEntityCollaborators {
		t.Fatal("ServeEntityCollaborators is on in a zero Server")
	}
	fx := collabFixtureNamed(t, "post-without-collaborators")
	reg := prometheus.NewRegistry()
	s, up, db := collabServer(t, reg, fx)
	s.ServeEntityCollaborators = false
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureEntityCollaborators, fx.input(t, true), &auth.SessionUser{ID: fx.UserID}, nil))
	siteChromeHandedBack(t, "off", EndpointEntityCollaborators, reg, w, up, "entity-collaborators-off")
	if db.used != 0 {
		t.Errorf("off: %d statements, want none", db.used)
	}
}

// The route's hand-backs, each from a servable request with one thing changed, before any statement;
// the unchanged request (the control) is served.
func TestEntityCollaboratorsRouteHandsBack(t *testing.T) {
	fx := collabFixtureNamed(t, "post-without-collaborators")
	viewer := &auth.SessionUser{ID: fx.UserID, Username: "viewer"}
	none := func(*Server, *http.Request) {}
	setInput := func(in string) func(*Server, *http.Request) {
		return func(_ *Server, r *http.Request) { r.URL.RawQuery = "input=" + url.QueryEscape(in) }
	}
	for _, c := range []struct {
		name   string
		user   *auth.SessionUser
		mutate func(*Server, *http.Request)
		reason string // "" = served
	}{
		{"control", viewer, none, ""},
		{"signed out", nil, none, ReasonEntityCollaboratorsSignedOut},
		{"a banned session", &auth.SessionUser{ID: fx.UserID, Banned: true}, none, ReasonEntityCollaboratorsBanned},
		{"an API key's user", &auth.SessionUser{ID: fx.UserID, APIKey: true}, none, ReasonEntityCollaboratorsAPIKey},
		{"a POST", viewer, func(_ *Server, r *http.Request) { r.Method = http.MethodPost }, "method"},
		{"no input", viewer, func(_ *Server, r *http.Request) { r.URL.RawQuery = "" }, "input-invalid"},
		{"an input that is not an envelope", viewer, setInput(`{"entityId":501,"entityType":"Post"}`), "input-envelope"},
		{"no entityId", viewer, setInput(`{"json":{"entityType":"Post"}}`), "input-invalid"},
		{"a string entityId", viewer, setInput(`{"json":{"entityId":"501","entityType":"Post"}}`), "input-invalid"},
		{"no entityType", viewer, setInput(`{"json":{"entityId":501}}`), "input-invalid"},
		{"an unknown entityType", viewer, setInput(`{"json":{"entityId":501,"entityType":"post"}}`), "input-invalid"},
		{"a fractional id", viewer, setInput(`{"json":{"entityId":1.5,"entityType":"Post"}}`), entitycollaborators.ReasonID},
		{"an id past int4", viewer, setInput(`{"json":{"entityId":2147483648,"entityType":"Post"}}`), entitycollaborators.ReasonID},
		{"an id past int4, not a post", viewer, setInput(`{"json":{"entityId":-2147483649,"entityType":"Image"}}`), entitycollaborators.ReasonID},
		{"an unknown key", viewer, setInput(`{"json":{"entityId":501,"entityType":"Post","x":1}}`), "input-unknown-key"},
		{"the verified-crawler header", viewer, func(_ *Server, r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
		{"an API key (none configured here)", nil, func(_ *Server, r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
		{"unconfigured", viewer, func(s *Server, _ *http.Request) { s.EntityCollaborators = nil }, "entity-collaborators-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, up, db := collabServer(t, reg, fx)
		r := siteChromeRequest(ProcedureEntityCollaborators, fx.input(t, true), c.user, nil)
		c.mutate(s, r)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody || db.used != 1 {
				t.Errorf("%s: code %d, proxied %d, statements %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls, db.used,
					endpointFallbackReasons(t, reg, EndpointEntityCollaborators))
			}
			continue
		}
		siteChromeHandedBack(t, c.name, EndpointEntityCollaborators, reg, w, up, c.reason)
		if db.used != 0 {
			t.Errorf("%s: %d statements sent for a hand-back", c.name, db.used)
		}
	}
}

// A failed statement is handed back (Node's 500), never an answer.
func TestEntityCollaboratorsReadFails(t *testing.T) {
	fx := collabFixtureNamed(t, "post-without-collaborators")
	reg := prometheus.NewRegistry()
	s, up, _ := collabServer(t, reg, fx)
	s.EntityCollaborators = &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		return nil, errors.New("replica down")
	}}}}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureEntityCollaborators, fx.input(t, true), &auth.SessionUser{ID: fx.UserID}, nil))
	siteChromeHandedBack(t, "replica down", EndpointEntityCollaborators, reg, w, up, entitycollaborators.ReasonRead)
}

type auctionsFixture struct {
	Name  string `json:"name"`
	Now   string `json:"now"`
	Redis map[string]struct {
		Packed string `json:"packed"`
	} `json:"redis"`
	HandBack string       `json:"handBack"`
	Expect   goldenExpect `json:"expect"`
}

func loadAuctionsFixtures(t *testing.T) []auctionsFixture {
	t.Helper()
	out := loadGoldenDir[auctionsFixture](t, auctionsGoldenDir)
	served, handBacks := 0, 0
	for _, fx := range out {
		if fx.HandBack != "" {
			handBacks++
		} else {
			served++
		}
	}
	// Positive control: the glob found served fixtures and hand-backs (stale and missing among them).
	if served < 4 || handBacks < 2 {
		t.Fatalf("%d served auctions fixtures, %d hand-backs; want at least 4 and 2", served, handBacks)
	}
	return out
}

func auctionsFixtureNamed(t *testing.T, name string) auctionsFixture {
	t.Helper()
	for _, fx := range loadAuctionsFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no auctions fixture %q", name)
	return auctionsFixture{}
}

// auctionsServer is a server with the route on over the fixture's cache entry, the clock frozen at the
// fixture's instant.
func auctionsServer(t *testing.T, reg *prometheus.Registry, fx auctionsFixture) (*Server, *testkit.Redis, *proxyRecorder) {
	t.Helper()
	now, err := time.Parse(time.RFC3339Nano, fx.Now)
	if err != nil {
		t.Fatal(err)
	}
	clock.Freeze(now)
	t.Cleanup(clock.Reset)
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:        NewMetrics(reg),
		Log:            quietLog(),
		AllowedOrigins: allowed,
		Fallback:       up,
		Resolver:       &auth.Resolver{},
		ServeAuctions:  true,
		WriteDevalue:   true,
		Auctions:       &auctions.Deps{Redis: rdb},
	}
	return s, rdb, up
}

// The public route answers what Node answers, byte for byte, for a signed-in viewer and a moderator
// (with the `authed` input, and with none): superjson, and devalue for a web client, always with the
// private Cache-Control; the cache is never written. A fixture marked handBack is handed back by name.
func TestAuctionsGolden(t *testing.T) {
	for _, fx := range loadAuctionsFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			for _, c := range []struct {
				name  string
				user  *auth.SessionUser
				input string
				hdr   map[string]string
				want  string
			}{
				{"signed in", &auth.SessionUser{ID: 7001, Username: "viewer"}, `{"json":{"authed":true}}`, nil, fx.Expect.SuperjsonBody},
				{"signed in, no input", &auth.SessionUser{ID: 7001, Username: "viewer"}, "", nil, fx.Expect.SuperjsonBody},
				{"signed in, web client", &auth.SessionUser{ID: 7001, Username: "viewer"}, `{"json":{"authed":true}}`, webClient, fx.Expect.DevalueBody},
				{"moderator, web client", &auth.SessionUser{ID: 7002, Username: "mod", IsModerator: true}, `{"json":{"authed":true}}`, webClient, fx.Expect.DevalueBody},
			} {
				reg := prometheus.NewRegistry()
				s, rdb, up := auctionsServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureAuctions, c.input, c.user, c.hdr))
				if after := homeBlockCacheState(rdb); before != after {
					t.Errorf("%s: the cache was written", c.name)
				}
				if fx.HandBack != "" {
					siteChromeHandedBack(t, c.name, EndpointAuctions, reg, w, up, fx.HandBack)
					continue
				}
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (reasons %v), want 200", c.name, w.Code, endpointFallbackReasons(t, reg, EndpointAuctions))
				}
				if got := w.Body.String(); got != c.want {
					t.Errorf("%s body:\n got %s\nwant %s", c.name, got, c.want)
				}
				if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
					t.Errorf("%s: Cache-Control %q, want the private one", c.name, cc)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d", c.name, w.Header().Get(ServedByHeader), up.calls)
				}
			}
		})
	}
}

// Off (the default), nothing is read: every request is `auctions-off`.
func TestAuctionsOffHandsBack(t *testing.T) {
	if (&Server{}).ServeAuctions {
		t.Fatal("ServeAuctions is on in a zero Server")
	}
	fx := auctionsFixtureNamed(t, "fresh")
	reg := prometheus.NewRegistry()
	s, rdb, up := auctionsServer(t, reg, fx)
	s.ServeAuctions = false
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureAuctions, `{"json":{"authed":true}}`, &auth.SessionUser{ID: 7001}, nil))
	siteChromeHandedBack(t, "off", EndpointAuctions, reg, w, up, "auctions-off")
	if rdb.Calls != 0 {
		t.Errorf("off: %d cache reads, want none", rdb.Calls)
	}
}

// The route's hand-backs, each from a servable request with one thing changed; the control is served.
func TestAuctionsRouteHandsBack(t *testing.T) {
	fx := auctionsFixtureNamed(t, "fresh")
	viewer := &auth.SessionUser{ID: 7001, Username: "viewer"}
	none := func(*Server, *http.Request) {}
	for _, c := range []struct {
		name   string
		user   *auth.SessionUser
		mutate func(*Server, *http.Request)
		reason string
	}{
		{"control", viewer, none, ""},
		{"signed out", nil, none, ReasonAuctionsSignedOut},
		{"a banned session", &auth.SessionUser{ID: 7001, Banned: true}, none, ReasonAuctionsBanned},
		{"an API key's user", &auth.SessionUser{ID: 7001, APIKey: true}, none, ReasonAuctionsAPIKey},
		{"a POST", viewer, func(_ *Server, r *http.Request) { r.Method = http.MethodPost }, "method"},
		{"not an envelope", viewer, func(_ *Server, r *http.Request) { r.URL.RawQuery = "input=" + url.QueryEscape(`[1]`) }, "input-envelope"},
		{"the verified-crawler header", viewer, func(_ *Server, r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
		{"an API key (none configured here)", nil, func(_ *Server, r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
		{"unconfigured", viewer, func(s *Server, _ *http.Request) { s.Auctions = nil }, auctions.ReasonUnconfigured},
		{"the cache read fails", viewer, func(s *Server, _ *http.Request) {
			rdb := testkit.NewRedis()
			rdb.Err = errors.New("cache down")
			s.Auctions = &auctions.Deps{Redis: rdb}
		}, auctions.ReasonRead},
	} {
		reg := prometheus.NewRegistry()
		s, _, up := auctionsServer(t, reg, fx)
		r := siteChromeRequest(ProcedureAuctions, `{"json":{"authed":true}}`, c.user, nil)
		c.mutate(s, r)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody {
				t.Errorf("%s: code %d, proxied %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls,
					endpointFallbackReasons(t, reg, EndpointAuctions))
			}
			continue
		}
		siteChromeHandedBack(t, c.name, EndpointAuctions, reg, w, up, c.reason)
	}
}

// The entry's freshness is read at the request's instant: the fresh fixture's entry, read 30 s after it
// was cached, is served; read a millisecond later it is stale. Literal instants, not derived.
func TestAuctionsFreshnessAtTheClock(t *testing.T) {
	fx := auctionsFixtureNamed(t, "fresh") // cached 10 s before 2026-12-25T12:00:00.000Z
	for at, reason := range map[string]string{
		"2026-12-25T12:00:20.000Z": "",
		"2026-12-25T12:00:20.001Z": auctions.ReasonStale,
	} {
		f := fx
		f.Now = at
		reg := prometheus.NewRegistry()
		s, _, up := auctionsServer(t, reg, f)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureAuctions, `{"json":{"authed":true}}`, &auth.SessionUser{ID: 7001}, nil))
		if reason == "" {
			if w.Code != http.StatusOK || w.Body.String() != fx.Expect.SuperjsonBody {
				t.Errorf("%s: code %d, reasons %v; want served", at, w.Code, endpointFallbackReasons(t, reg, EndpointAuctions))
			}
			continue
		}
		siteChromeHandedBack(t, at, EndpointAuctions, reg, w, up, reason)
	}
}

// In a batch (FEED_GO_SERVE_TRPC_BATCH), both reads ride one request, each its own element: devalue for
// a web client that reads it, and the private Cache-Control (a batch is never edge-cached).
func TestSignedInReadsBatchGolden(t *testing.T) {
	collab := collabFixtureNamed(t, "post-without-collaborators")
	auc := auctionsFixtureNamed(t, "fresh")
	reg := prometheus.NewRegistry()
	s, up, db := collabServer(t, reg, collab)
	as, _, _ := auctionsServer(t, prometheus.NewRegistry(), auc)
	s.Auctions, s.ServeAuctions = as.Auctions, true
	s.ServeTRPCBatch = true
	q := url.Values{"batch": {"1"}, "input": {`{"0":` + collab.input(t, true) + `,"1":{"json":{"authed":true}}}`}}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureEntityCollaborators+","+ProcedureAuctions+"?"+q.Encode(), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range webClient {
		r.Header.Set(k, v)
	}
	r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: collab.UserID, Username: "viewer"}, nil))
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
	want := "[" + elem(collab.Expect.DevalueBody) + "," + elem(auc.Expect.DevalueBody) + "]"
	if got := w.Body.String(); got != want {
		t.Errorf("batch body:\n got %s\nwant %s", got, want)
	}
	if db.used != 1 {
		t.Errorf("%d statements, want 1", db.used)
	}
	if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
		t.Errorf("batch Cache-Control %q, want the private one", cc)
	}
}

// A signed-out call is handed back inside a batch too, alone or beside the other read: the batch is
// not answered here, so no public (edge-cacheable) Cache-Control is ever written.
func TestSignedInReadsSignedOutBatchHandsBack(t *testing.T) {
	collab := collabFixtureNamed(t, "post-without-collaborators")
	auc := auctionsFixtureNamed(t, "fresh")
	for _, procs := range [][]string{{ProcedureEntityCollaborators}, {ProcedureAuctions}, {ProcedureEntityCollaborators, ProcedureAuctions}} {
		reg := prometheus.NewRegistry()
		s, up, _ := collabServer(t, reg, collab)
		as, _, _ := auctionsServer(t, prometheus.NewRegistry(), auc)
		s.Auctions, s.ServeAuctions, s.ServeTRPCBatch = as.Auctions, true, true
		inputs := make([]string, len(procs))
		for i, p := range procs {
			in := `{"json":{}}`
			if p == ProcedureEntityCollaborators {
				in = collab.input(t, false)
			}
			inputs[i] = `"` + strconv.Itoa(i) + `":` + in
		}
		q := url.Values{"batch": {"1"}, "input": {"{" + strings.Join(inputs, ",") + "}"}}
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+strings.Join(procs, ",")+"?"+q.Encode(), nil)
		r.Header.Set("Origin", "https://site.example")
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		name := "batch " + strings.Join(procs, ",")
		if w.Code != http.StatusTeapot || up.calls != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
			t.Errorf("%s: code %d, proxied %d, served by %q; want handed back", name, w.Code, up.calls, w.Header().Get(ServedByHeader))
		}
		if strings.Contains(w.Header().Get("Cache-Control"), "public") {
			t.Errorf("%s: Cache-Control %q", name, w.Header().Get("Cache-Control"))
		}
	}
}
