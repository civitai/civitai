package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/placementspace"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// placementSpaceGoldenDir holds Node's answers to placement.getSpace and the statements it sends,
// written by testdata/golden/gen-placement-space.mjs and checked against the running procedure by
// src/server/services/__tests__/placement-space.feed-go-golden.test.ts.
const placementSpaceGoldenDir = "../../testdata/golden/placement-space"

type placementSpaceStatement struct {
	Name string                       `json:"name"`
	Pool string                       `json:"pool"`
	SQL  string                       `json:"sql"`
	Args []any                        `json:"args"`
	Rows []map[string]json.RawMessage `json:"rows"`
}

type placementSpaceFixture struct {
	Name    string `json:"name"`
	Request struct {
		Input    string `json:"input"`
		ViewerID *int   `json:"viewerId"`
	} `json:"request"`
	Expect struct {
		Statements    []placementSpaceStatement `json:"statements"`
		SuperjsonBody string                    `json:"superjsonBody"`
		DevalueBody   string                    `json:"devalueBody"`
	} `json:"expect"`
}

// placementSpaceColumns are each statement's result columns, in the order the reads scan them.
func placementSpaceColumns(name string) []string {
	switch name {
	case "reserved", "reservedTeam", "reservedEvent":
		return []string{"count"}
	case "subscriptions":
		return visibilityColumns["subscriptions"]
	}
	return visibilityColumns[name]
}

func loadPlacementSpaceFixtures(t *testing.T) []placementSpaceFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(placementSpaceGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]placementSpaceFixture, 0, len(paths))
	signedOut := 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx placementSpaceFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if fx.Request.ViewerID == nil {
			signedOut++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, signed in and signed out among them.
	if len(out) < 4 || signedOut < 1 || signedOut == len(out) {
		t.Fatalf("%d placement-space fixtures, %d signed out; want at least 4, both kinds", len(out), signedOut)
	}
	return out
}

// placementSpaceDB answers the statements of fx sent to one pool from their rows, after checking the
// text (exactly), the arguments and the pool against Node's. A jsonb column is the fixture's JSON text,
// keys in its order.
type placementSpaceDB struct {
	t    *testing.T
	fx   placementSpaceFixture
	mu   sync.Mutex
	used map[string]int
}

func (d *placementSpaceDB) on(pool string) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		a := jsonOf(d.t, args)
		for _, st := range d.fx.Expect.Statements {
			if st.SQL != sql || !reflect.DeepEqual(a, jsonOf(d.t, st.Args)) {
				continue
			}
			d.used[st.Name]++
			if st.Pool != pool {
				d.t.Errorf("%s sent to the %s, Node sends it to the %s", st.Name, pool, st.Pool)
			}
			cols := placementSpaceColumns(st.Name)
			rows := testkit.NewRows(cols)
			for _, r := range st.Rows {
				row := make([]any, len(cols))
				for i, c := range cols {
					raw, ok := r[c]
					if !ok || string(raw) == "null" {
						continue
					}
					if c == "settings" || c == "value" {
						row[i] = string(raw)
						continue
					}
					var v any
					if err := json.Unmarshal(raw, &v); err != nil {
						return nil, err
					}
					row[i] = v
				}
				rows.Data = append(rows.Data, row)
			}
			return rows, nil
		}
		d.t.Errorf("a statement Node does not send (%s):\n%s\n%v", pool, sql, a)
		return nil, errors.New("unexpected statement")
	}}}}
}

// readCacheOff is placement-space-read-cache known off (or, false, not known off).
type readCacheOff bool

func (o readCacheOff) Off() bool { return bool(o) }

// placementSpaceServer is a server with the route on over the fixture's rows, the read-cache flag
// known off.
func placementSpaceServer(t *testing.T, reg *prometheus.Registry, fx placementSpaceFixture) (*Server, *proxyRecorder, *placementSpaceDB) {
	t.Helper()
	db := &placementSpaceDB{t: t, fx: fx, used: map[string]int{}}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:             NewMetrics(reg),
		Log:                 quietLog(),
		AllowedOrigins:      allowed,
		Fallback:            up,
		Resolver:            &auth.Resolver{},
		ServePlacementSpace: true,
		WriteDevalue:        true,
		PlacementSpace: &placementspace.Deps{
			Primary:   db.on("primary"),
			Replica:   db.on("replica"),
			ReadCache: readCacheOff(true),
			TierKey:   "tier",
		},
	}
	return s, up, db
}

// placementSpaceRequest is a browser's GET of the procedure with input, signed in as user when set.
func placementSpaceRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedurePlacementSpace+"?input="+url.QueryEscape(input), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, after sending Node's statements with
// Node's arguments to Node's pool, each once: superjson for every caller, devalue for a signed-in web
// client, the same answer for a moderator (the procedure reads no viewer for this space). A session's
// answer carries the private Cache-Control, a signed-out one the public TTL; nothing is proxied.
func TestPlacementSpaceGolden(t *testing.T) {
	web := map[string]string{"x-client": "web", "x-client-version": "5.1.0"}
	for _, fx := range loadPlacementSpaceFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			type format struct {
				name    string
				user    *auth.SessionUser
				headers map[string]string
				want    string
			}
			formats := []format{{"signed out, superjson", nil, nil, fx.Expect.SuperjsonBody}}
			if fx.Request.ViewerID != nil {
				id := *fx.Request.ViewerID
				formats = []format{
					{"superjson", &auth.SessionUser{ID: id, Username: "viewer"}, nil, fx.Expect.SuperjsonBody},
					{"devalue", &auth.SessionUser{ID: id, Username: "viewer"}, web, fx.Expect.DevalueBody},
					{"moderator, devalue", &auth.SessionUser{ID: id, Username: "viewer", IsModerator: true}, web, fx.Expect.DevalueBody},
				}
			}
			for _, f := range formats {
				reg := prometheus.NewRegistry()
				s, up, db := placementSpaceServer(t, reg, fx)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, placementSpaceRequest(fx.Request.Input, f.user, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), fallbackReasonsOf(t, reg, EndpointPlacementSpace))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
				}
				cc := w.Header().Get("Cache-Control")
				if f.user != nil && cc != apipolicy.PrivateCacheControl() {
					t.Errorf("%s: Cache-Control %q, want %q", f.name, cc, apipolicy.PrivateCacheControl())
				}
				if f.user == nil && !strings.HasPrefix(cc, "public") {
					t.Errorf("%s: Cache-Control %q, want the public TTL", f.name, cc)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d times; want go and 0", f.name, w.Header().Get(ServedByHeader), up.calls)
				}
				for _, st := range fx.Expect.Statements {
					if db.used[st.Name] != 1 {
						t.Errorf("%s: statement %s sent %d times, want 1", f.name, st.Name, db.used[st.Name])
					}
				}
			}
		})
	}
}
