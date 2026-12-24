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
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/placementspace"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The fixtures of placement.getFreeStanding and user.getSearchHydration, written by
// testdata/golden/gen-chrome-reads.mjs and checked against the real Node code by
// src/server/services/__tests__/chrome-reads.feed-go-golden.test.ts.
const (
	freeStandingGoldenDir    = "../../testdata/golden/free-standing"
	searchHydrationGoldenDir = "../../testdata/golden/search-hydration"
)

type freeStandingStatement struct {
	Name string           `json:"name"`
	SQL  string           `json:"sql"`
	Args []any            `json:"args"`
	Rows []map[string]any `json:"rows"`
}

type freeStandingFixture struct {
	Name       string                  `json:"name"`
	Now        string                  `json:"now"`
	UserID     int                     `json:"userId"`
	Input      map[string]any          `json:"input"`
	Statements []freeStandingStatement `json:"statements"`
	Expect     struct {
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

func loadFreeStandingFixtures(t *testing.T) []freeStandingFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(freeStandingGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]freeStandingFixture, 0, len(paths))
	names := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx freeStandingFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Statements {
			names[st.Name]++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, with every statement of both chains among them.
	if len(out) < 6 {
		t.Fatalf("%d free-standing fixtures, want at least 6", len(out))
	}
	for _, n := range []string{"today", "today-team", "today-event", "here", "here-team", "here-event"} {
		if names[n] == 0 {
			t.Fatalf("no fixture sends %s (%v)", n, names)
		}
	}
	return out
}

func freeStandingFixtureNamed(t *testing.T, name string) freeStandingFixture {
	t.Helper()
	for _, fx := range loadFreeStandingFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no free-standing fixture %q", name)
	return freeStandingFixture{}
}

func (fx freeStandingFixture) input(t *testing.T, extra map[string]any) string {
	t.Helper()
	m := map[string]any{}
	for k, v := range fx.Input {
		m[k] = v
	}
	for k, v := range extra {
		m[k] = v
	}
	b, err := json.Marshal(map[string]any{"json": m})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// freeStandingDB answers each of the fixture's statements once, matched by its exact text and
// arguments; order records them as sent.
type freeStandingDB struct {
	t     *testing.T
	fx    freeStandingFixture
	mu    sync.Mutex
	used  int
	order []string
}

func (d *freeStandingDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.used++
		js := make([]any, len(args))
		for k, a := range args {
			js[k] = jsArg(a)
		}
		for _, st := range d.fx.Statements {
			if st.SQL != sql || !reflect.DeepEqual(jsonOf(d.t, js), jsonOf(d.t, st.Args)) || slices.Contains(d.order, st.Name) {
				continue
			}
			d.order = append(d.order, st.Name)
			rows := testkit.NewRows([]string{"count"})
			for _, r := range st.Rows {
				n, err := strconv.ParseInt(r["count"].(string), 10, 64)
				if err != nil {
					d.t.Fatal(err)
				}
				rows.Data = append(rows.Data, []any{n})
			}
			return rows, nil
		}
		d.t.Errorf("%s: a statement the fixture does not hold (or a repeat):\n%q %v", d.fx.Name, sql, js)
		return nil, errors.New("unexpected statement")
	}}
}

func freeStandingServer(t *testing.T, reg *prometheus.Registry, fx freeStandingFixture) (*Server, *proxyRecorder, *freeStandingDB) {
	t.Helper()
	now, err := time.Parse(time.RFC3339Nano, fx.Now)
	if err != nil {
		t.Fatal(err)
	}
	clock.Freeze(now)
	t.Cleanup(clock.Reset)
	up := &proxyRecorder{}
	db := &freeStandingDB{t: t, fx: fx}
	s := &Server{
		Metrics:           NewMetrics(reg),
		Log:               quietLog(),
		AllowedOrigins:    allowed,
		Fallback:          up,
		Resolver:          &auth.Resolver{},
		ServeFreeStanding: true,
		WriteDevalue:      true,
		FreeStanding:      &testkit.DB{Routes: []testkit.Route{db.route()}},
	}
	return s, up, db
}

// The public route answers what Node answers, byte for byte, for every viewer it serves (signed in with
// the `authed` input the web client sends, a moderator, a session whose deletedAt is null): superjson,
// and devalue for a web client that reads it, with the private Cache-Control. It sends exactly Node's
// statements, the allowance's chain then the target's, and proxies nothing.
func TestFreeStandingGolden(t *testing.T) {
	for _, fx := range loadFreeStandingFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			for _, v := range []struct {
				name string
				user func() *auth.SessionUser
			}{
				{"signed in", func() *auth.SessionUser { return &auth.SessionUser{ID: fx.UserID, Username: "viewer"} }},
				{"moderator", func() *auth.SessionUser {
					return &auth.SessionUser{ID: fx.UserID, Username: "mod", IsModerator: true}
				}},
				{"deletedAt null", func() *auth.SessionUser { u := deletedUser(t, nil); u.ID = fx.UserID; return u }},
			} {
				for _, f := range []struct {
					name string
					hdr  map[string]string
					want string
				}{
					{"superjson", nil, fx.Expect.SuperjsonBody},
					{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody},
				} {
					reg := prometheus.NewRegistry()
					s, up, db := freeStandingServer(t, reg, fx)
					w := httptest.NewRecorder()
					PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureFreeStanding, fx.input(t, map[string]any{"authed": true}), v.user(), f.hdr))
					if w.Code != http.StatusOK {
						t.Fatalf("%s %s: status %d (reasons %v), want 200", v.name, f.name, w.Code, endpointFallbackReasons(t, reg, EndpointFreeStanding))
					}
					body, _ := io.ReadAll(w.Body)
					if string(body) != f.want {
						t.Errorf("%s %s body:\n got %s\nwant %s", v.name, f.name, body, f.want)
					}
					if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
						t.Errorf("%s %s: Cache-Control %q, want the private one", v.name, f.name, cc)
					}
					if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
						t.Errorf("%s %s: served by %q, proxied %d", v.name, f.name, w.Header().Get(ServedByHeader), up.calls)
					}
					var want []string
					for _, st := range fx.Statements {
						want = append(want, st.Name)
					}
					if !slices.Equal(db.order, want) {
						t.Errorf("%s %s: statements %v, want %v in that order", v.name, f.name, db.order, want)
					}
				}
			}
		})
	}
}

// The counts are the session's user's: the same fixture for another viewer sends that viewer's id as
// every statement's placer (and is answered the same), never a fixed or input-supplied one.
func TestFreeStandingReadsTheSessionsUser(t *testing.T) {
	fx := freeStandingFixtureNamed(t, "waived")
	const other = 8123
	if fx.UserID == other {
		t.Fatal("pick another viewer id")
	}
	fx.UserID = other
	for i := range fx.Statements {
		args := slices.Clone(fx.Statements[i].Args)
		args[0] = float64(other) // the placer is each statement's first argument
		fx.Statements[i].Args = args
	}
	reg := prometheus.NewRegistry()
	s, up, db := freeStandingServer(t, reg, fx)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureFreeStanding, fx.input(t, nil), &auth.SessionUser{ID: other}, nil))
	if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody || db.used != len(fx.Statements) {
		t.Errorf("viewer %d: code %d, proxied %d, statements %d, reasons %v", other, w.Code, up.calls, db.used,
			endpointFallbackReasons(t, reg, EndpointFreeStanding))
	}
}

// Off (the default), nothing is read: every request is `free-standing-off`, proxied as it came.
func TestFreeStandingOffHandsBack(t *testing.T) {
	if (&Server{}).ServeFreeStanding {
		t.Fatal("ServeFreeStanding is on in a zero Server")
	}
	fx := freeStandingFixtureNamed(t, "waived")
	reg := prometheus.NewRegistry()
	s, up, db := freeStandingServer(t, reg, fx)
	s.ServeFreeStanding = false
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureFreeStanding, fx.input(t, nil), &auth.SessionUser{ID: fx.UserID}, nil))
	siteChromeHandedBack(t, "off", EndpointFreeStanding, reg, w, up, "free-standing-off")
	if db.used != 0 {
		t.Errorf("off: %d statements, want none", db.used)
	}
}

// The route's hand-backs, each from a servable request with one thing changed, before any statement;
// the unchanged request (the control) is served.
func TestFreeStandingRouteHandsBack(t *testing.T) {
	fx := freeStandingFixtureNamed(t, "used-here-today")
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
		{"signed out", nil, none, ReasonFreeStandingSignedOut},
		{"a banned session", &auth.SessionUser{ID: fx.UserID, Banned: true}, none, ReasonFreeStandingBanned},
		{"an API key's user", &auth.SessionUser{ID: fx.UserID, APIKey: true}, none, ReasonFreeStandingAPIKey},
		{"a deleted user", deletedUser(t, "2026-12-01T00:00:00.000Z"), none, ReasonFreeStandingDeleted},
		{"a deletedAt not read", deletedUser(t, struct{}{}), none, ReasonFreeStandingDeleted},
		{"a POST", viewer, func(_ *Server, r *http.Request) { r.Method = http.MethodPost }, "method"},
		{"no input", viewer, func(_ *Server, r *http.Request) { r.URL.RawQuery = "" }, "input-invalid"},
		{"an input that is not an envelope", viewer, setInput(`{"surface":"sticker"}`), "input-envelope"},
		{"a storyline surface", viewer, setInput(`{"json":{"surface":"storyline","targetType":"image","targetId":1}}`), placementspace.ReasonFreeStandingSurface},
		{"a gallery promotion", viewer, setInput(`{"json":{"surface":"galleryPromotion","targetType":"model","targetId":1}}`), placementspace.ReasonFreeStandingSurface},
		{"a model promotion", viewer, setInput(`{"json":{"surface":"modelPromotion","targetType":"model","targetId":1}}`), placementspace.ReasonFreeStandingSurface},
		{"an unknown surface", viewer, setInput(`{"json":{"surface":"comic","targetType":"image","targetId":1}}`), "input-invalid"},
		{"a post target", viewer, setInput(`{"json":{"surface":"sticker","targetType":"post","targetId":1}}`), "input-invalid"},
		{"an id past int4", viewer, setInput(`{"json":{"surface":"sticker","targetType":"image","targetId":2147483648}}`), "input-invalid"},
		{"an unknown key", viewer, setInput(`{"json":{"surface":"sticker","targetType":"image","targetId":1,"x":1}}`), "input-unknown-key"},
		{"the verified-crawler header", viewer, func(_ *Server, r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
		{"an API key (none configured here)", nil, func(_ *Server, r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
		{"unconfigured", viewer, func(s *Server, _ *http.Request) { s.FreeStanding = nil }, "free-standing-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, up, db := freeStandingServer(t, reg, fx)
		r := siteChromeRequest(ProcedureFreeStanding, fx.input(t, map[string]any{"authed": true}), c.user, nil)
		c.mutate(s, r)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody || db.used != len(fx.Statements) {
				t.Errorf("%s: code %d, proxied %d, statements %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls, db.used,
					endpointFallbackReasons(t, reg, EndpointFreeStanding))
			}
			continue
		}
		siteChromeHandedBack(t, c.name, EndpointFreeStanding, reg, w, up, c.reason)
		if db.used != 0 {
			t.Errorf("%s: %d statements sent for a hand-back", c.name, db.used)
		}
	}
}

// A failed count, at any step of either chain, is handed back (Node's 500), never a partial answer.
func TestFreeStandingReadFails(t *testing.T) {
	fx := freeStandingFixtureNamed(t, "waived")
	for failAt := range len(fx.Statements) {
		reg := prometheus.NewRegistry()
		s, up, db := freeStandingServer(t, reg, fx)
		inner := db.route()
		calls := 0
		s.FreeStanding = &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
			calls++
			if calls-1 == failAt {
				return nil, errors.New("replica down")
			}
			return inner.SQLRows(sql, args)
		}}}}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureFreeStanding, fx.input(t, nil), &auth.SessionUser{ID: fx.UserID}, nil))
		siteChromeHandedBack(t, "failing statement "+strconv.Itoa(failAt+1), EndpointFreeStanding, reg, w, up, placementspace.ReasonFreeStandingRead)
	}
}

type searchHydrationFixture struct {
	Name  string `json:"name"`
	Input struct {
		IDs []int `json:"ids"`
	} `json:"input"`
	Redis map[string]struct {
		Packed string `json:"packed"`
	} `json:"redis"`
	Expect struct {
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

func loadSearchHydrationFixtures(t *testing.T) []searchHydrationFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(searchHydrationGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]searchHydrationFixture, 0, len(paths))
	entries := 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx searchHydrationFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		entries += len(fx.Redis)
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures and their entries.
	if len(out) < 5 || entries < 10 {
		t.Fatalf("%d search-hydration fixtures, %d entries; want at least 5 and 10", len(out), entries)
	}
	return out
}

func searchHydrationFixtureNamed(t *testing.T, name string) searchHydrationFixture {
	t.Helper()
	for _, fx := range loadSearchHydrationFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no search-hydration fixture %q", name)
	return searchHydrationFixture{}
}

func (fx searchHydrationFixture) input(authed bool) string {
	ids := make([]string, len(fx.Input.IDs))
	for i, id := range fx.Input.IDs {
		ids[i] = strconv.Itoa(id)
	}
	in := `{"json":{"ids":[` + strings.Join(ids, ",") + `]`
	if authed {
		in += `,"authed":true`
	}
	return in + `}}`
}

// searchHydrationServer is a server with the route on over the fixture's cache entries and a replica
// that fails the test if it is ever asked.
func searchHydrationServer(t *testing.T, reg *prometheus.Registry, fx searchHydrationFixture) (*Server, *testkit.Redis, *proxyRecorder) {
	t.Helper()
	clock.Freeze(time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC))
	t.Cleanup(clock.Reset)
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	replica := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
		t.Errorf("the replica was asked: %q", sql)
		return nil, errors.New("unexpected statement")
	}}}}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:              NewMetrics(reg),
		Log:                  quietLog(),
		AllowedOrigins:       allowed,
		Fallback:             up,
		Resolver:             &auth.Resolver{},
		ServeSearchHydration: true,
		WriteDevalue:         true,
		SearchHydration:      &hydrate.Sources{Packed: &hydrate.PackedReader{Redis: rdb}, Replica: replica},
	}
	return s, rdb, up
}

// The public route answers what Node answers, byte for byte, for a signed-in viewer and a moderator:
// superjson, and devalue for a web client that reads it, always with the private Cache-Control. Nothing
// is proxied, the cache is never written, the replica never asked. (Signed out is handed back:
// TestSearchHydrationSignedOutHandsBack.)
func TestSearchHydrationGolden(t *testing.T) {
	web := map[string]string{"x-client": "web", "x-client-version": "5.1.0"}
	for _, fx := range loadSearchHydrationFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			for _, c := range []struct {
				name string
				user *auth.SessionUser
				hdr  map[string]string
				want string
				cc   string
			}{
				{"signed in", &auth.SessionUser{ID: 7001, Username: "viewer"}, nil, fx.Expect.SuperjsonBody, apipolicy.PrivateCacheControl()},
				{"signed in, web client", &auth.SessionUser{ID: 7001, Username: "viewer"}, web, fx.Expect.DevalueBody, apipolicy.PrivateCacheControl()},
				{"moderator, web client", &auth.SessionUser{ID: 7002, Username: "mod", IsModerator: true}, web, fx.Expect.DevalueBody, apipolicy.PrivateCacheControl()},
			} {
				reg := prometheus.NewRegistry()
				s, rdb, up := searchHydrationServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureSearchHydration, fx.input(c.user != nil), c.user, c.hdr))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (reasons %v), want 200", c.name, w.Code, endpointFallbackReasons(t, reg, EndpointSearchHydration))
				}
				if got := w.Body.String(); got != c.want {
					t.Errorf("%s body:\n got %s\nwant %s", c.name, got, c.want)
				}
				if cc := w.Header().Get("Cache-Control"); cc != c.cc {
					t.Errorf("%s: Cache-Control %q, want %q", c.name, cc, c.cc)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d", c.name, w.Header().Get(ServedByHeader), up.calls)
				}
				if after := homeBlockCacheState(rdb); !reflect.DeepEqual(before, after) {
					t.Errorf("%s: the cache was written", c.name)
				}
			}
		})
	}
}

// The route's hand-backs, each from a servable request with one thing changed; the control is served.
func TestSearchHydrationRouteHandsBack(t *testing.T) {
	fx := searchHydrationFixtureNamed(t, "three-hits")
	viewer := &auth.SessionUser{ID: 7001, Username: "viewer"}
	none := func(*Server, *http.Request) {}
	setInput := func(in string) func(*Server, *http.Request) {
		return func(_ *Server, r *http.Request) { r.URL.RawQuery = "input=" + url.QueryEscape(in) }
	}
	for _, c := range []struct {
		name   string
		user   *auth.SessionUser
		mutate func(*Server, *http.Request)
		reason string
	}{
		{"control", viewer, none, ""},
		{"signed out", nil, none, ReasonSearchHydrationSignedOut},
		{"a banned session", &auth.SessionUser{ID: 7001, Banned: true}, none, ReasonSearchHydrationBanned},
		{"an API key's user", &auth.SessionUser{ID: 7001, APIKey: true}, none, ReasonSearchHydrationAPIKey},
		{"a POST", viewer, func(_ *Server, r *http.Request) { r.Method = http.MethodPost }, "method"},
		{"no input", viewer, func(_ *Server, r *http.Request) { r.URL.RawQuery = "" }, "input-invalid"},
		{"not an envelope", viewer, setInput(`{"ids":[7]}`), "input-envelope"},
		{"no ids", viewer, setInput(`{"json":{"ids":[]}}`), "input-invalid"},
		{"ids not an array", viewer, setInput(`{"json":{"ids":7}}`), "input-invalid"},
		{"a string id", viewer, setInput(`{"json":{"ids":["7"]}}`), "input-invalid"},
		{"201 ids", viewer, setInput(`{"json":{"ids":[` + strings.Repeat("7,", 200) + `7]}}`), "input-invalid"},
		{"a fractional id", viewer, setInput(`{"json":{"ids":[7,1.5]}}`), "search-hydration-id"},
		{"a zero id", viewer, setInput(`{"json":{"ids":[0]}}`), "search-hydration-id"},
		{"a negative id", viewer, setInput(`{"json":{"ids":[-7]}}`), "search-hydration-id"},
		{"an id past int4", viewer, setInput(`{"json":{"ids":[2147483648]}}`), "search-hydration-id"},
		{"an unknown key", viewer, setInput(`{"json":{"ids":[7],"x":1}}`), "input-unknown-key"},
		{"an id the cache does not hold", viewer, setInput(`{"json":{"ids":[7,99]}}`), hydrate.ReasonProfilePictureMiss},
		{"the verified-crawler header", viewer, func(_ *Server, r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
		{"an API key (none configured here)", nil, func(_ *Server, r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
		{"unconfigured", viewer, func(s *Server, _ *http.Request) { s.SearchHydration = nil }, "search-hydration-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, _, up := searchHydrationServer(t, reg, fx)
		r := siteChromeRequest(ProcedureSearchHydration, fx.input(c.user != nil), c.user, nil)
		c.mutate(s, r)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody {
				t.Errorf("%s: code %d, proxied %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls,
					endpointFallbackReasons(t, reg, EndpointSearchHydration))
			}
			continue
		}
		siteChromeHandedBack(t, c.name, EndpointSearchHydration, reg, w, up, c.reason)
	}
}

// A signed-out call is handed back, unbatched and inside a batch, for every client format: Go never
// answers it, so it never writes the public (edge-cacheable) Cache-Control createContext gives a
// signed-out answer. The cache is not read for it either.
func TestSearchHydrationSignedOutHandsBack(t *testing.T) {
	fx := searchHydrationFixtureNamed(t, "three-hits")
	for _, hdr := range []map[string]string{nil, {"x-client": "web", "x-client-version": "5.1.0"}} {
		reg := prometheus.NewRegistry()
		s, rdb, up := searchHydrationServer(t, reg, fx)
		before := homeBlockCacheState(rdb)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureSearchHydration, fx.input(false), nil, hdr))
		siteChromeHandedBack(t, "unbatched signed out", EndpointSearchHydration, reg, w, up, ReasonSearchHydrationSignedOut)
		if strings.Contains(w.Header().Get("Cache-Control"), "public") {
			t.Errorf("unbatched signed out: Cache-Control %q", w.Header().Get("Cache-Control"))
		}
		if after := homeBlockCacheState(rdb); !reflect.DeepEqual(before, after) {
			t.Errorf("unbatched signed out: the cache was written")
		}
	}
	// In a batch, alone and beside another served read: the batch is not answered here.
	free := freeStandingFixtureNamed(t, "none")
	for _, procs := range [][]string{{ProcedureSearchHydration}, {ProcedureFreeStanding, ProcedureSearchHydration}} {
		reg := prometheus.NewRegistry()
		s, up, _ := freeStandingServer(t, reg, free)
		hs, _, _ := searchHydrationServer(t, prometheus.NewRegistry(), fx)
		s.SearchHydration, s.ServeSearchHydration, s.ServeTRPCBatch = hs.SearchHydration, true, true
		inputs := make([]string, len(procs))
		for i, p := range procs {
			in := fx.input(false)
			if p == ProcedureFreeStanding {
				in = free.input(t, nil)
			}
			inputs[i] = `"` + strconv.Itoa(i) + `":` + in
		}
		q := url.Values{"batch": {"1"}, "input": {"{" + strings.Join(inputs, ",") + "}"}}
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+strings.Join(procs, ",")+"?"+q.Encode(), nil)
		r.Header.Set("Origin", "https://site.example")
		r.Header.Set("x-client", "web")
		r.Header.Set("x-client-version", "5.1.0")
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		name := "batch " + strings.Join(procs, ",")
		if w.Code != http.StatusTeapot || up.calls != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
			t.Errorf("%s: code %d, proxied %d, served by %q; want handed back", name, w.Code, up.calls, w.Header().Get(ServedByHeader))
		}
		if strings.Contains(w.Header().Get("Cache-Control"), "public") {
			t.Errorf("%s: Cache-Control %q", name, w.Header().Get("Cache-Control"))
		}
		// Alone, the call that made the batch hand back is counted under its own reason (beside
		// getFreeStanding, whichever signed-out call ends first is).
		if len(procs) > 1 {
			continue
		}
		if n, _ := metricValue(t, reg, "feed_go_trpc_batch_partial_calls_total", map[string]string{EndpointLabel: EndpointSearchHydration, "reason": ReasonSearchHydrationSignedOut}); n != 1 {
			t.Errorf("%s: batch partial calls{search-hydration,%s} = %v, want 1", name, ReasonSearchHydrationSignedOut, n)
		}
	}
}

// Off (the default), nothing is read: every request is `search-hydration-off`, proxied as it came.
func TestSearchHydrationOffHandsBack(t *testing.T) {
	if (&Server{}).ServeSearchHydration {
		t.Fatal("ServeSearchHydration is on in a zero Server")
	}
	fx := searchHydrationFixtureNamed(t, "one-hit")
	reg := prometheus.NewRegistry()
	s, _, up := searchHydrationServer(t, reg, fx)
	s.ServeSearchHydration = false
	s.SearchHydration = nil // a read would be the unconfigured reason, not the off one
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, siteChromeRequest(ProcedureSearchHydration, fx.input(false), nil, nil))
	siteChromeHandedBack(t, "off", EndpointSearchHydration, reg, w, up, "search-hydration-off")
}

// In a batch (FEED_GO_SERVE_TRPC_BATCH), both reads ride one request, each its own element: devalue for
// a web client that reads it, and the private Cache-Control (a batch is never edge-cached).
func TestChromeReadsBatchGolden(t *testing.T) {
	free := freeStandingFixtureNamed(t, "used-here-today")
	hyd := searchHydrationFixtureNamed(t, "metadata-strip")
	reg := prometheus.NewRegistry()
	s, up, db := freeStandingServer(t, reg, free)
	hs, _, _ := searchHydrationServer(t, prometheus.NewRegistry(), hyd)
	s.SearchHydration, s.ServeSearchHydration = hs.SearchHydration, true
	s.ServeTRPCBatch = true
	q := url.Values{"batch": {"1"}, "input": {`{"0":` + free.input(t, map[string]any{"authed": true}) + `,"1":` + hyd.input(true) + `}`}}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureFreeStanding+","+ProcedureSearchHydration+"?"+q.Encode(), nil)
	r.Header.Set("Origin", "https://site.example")
	r.Header.Set("x-client", "web")
	r.Header.Set("x-client-version", "5.1.0")
	r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: free.UserID, Username: "viewer"}, nil))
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
	want := "[" + elem(free.Expect.DevalueBody) + "," + elem(hyd.Expect.DevalueBody) + "]"
	if got := w.Body.String(); got != want {
		t.Errorf("batch body:\n got %s\nwant %s", got, want)
	}
	if db.used != len(free.Statements) {
		t.Errorf("%d statements, want %d", db.used, len(free.Statements))
	}
	if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
		t.Errorf("batch Cache-Control %q, want the private one", cc)
	}
}
