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
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// engagedModelsGoldenDir holds Node's answers to user.getEngagedModelsByIds and the two statements it
// sends, written by testdata/golden/gen-engaged-models.mjs and checked against the running service by
// src/server/services/__tests__/engaged-models.feed-go-golden.test.ts.
const engagedModelsGoldenDir = "../../testdata/golden/engaged-models"

type engagedModelsStatement struct {
	Name string           `json:"name"`
	SQL  string           `json:"sql"`
	Args []any            `json:"args"`
	Rows []map[string]any `json:"rows"`
}

type engagedModelsFixture struct {
	Name    string `json:"name"`
	UserID  int    `json:"userId"`
	Request struct {
		Input string `json:"input"`
	} `json:"request"`
	Expect struct {
		Statements    []engagedModelsStatement `json:"statements"`
		SuperjsonBody string                   `json:"superjsonBody"`
		DevalueBody   string                   `json:"devalueBody"`
	} `json:"expect"`
}

// engagedModelsColumns are each statement's result columns, in the order engagedmodels scans them.
var engagedModelsColumns = map[string][]string{
	"engagements": {"modelId", "type"},
	"reviews":     {"modelId", "modelVersionId"},
}

func loadEngagedModelsFixtures(t *testing.T) []engagedModelsFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(engagedModelsGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]engagedModelsFixture, 0, len(paths))
	rows := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx engagedModelsFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Expect.Statements {
			rows[st.Name] += len(st.Rows)
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them both statements answer rows.
	if len(out) < 5 || rows["engagements"] < 5 || rows["reviews"] < 3 {
		t.Fatalf("%d engaged-models fixtures, rows %v; want at least 5 fixtures, 5 engagement and 3 review rows", len(out), rows)
	}
	return out
}

// engagedModelsDB answers each of the fixture's statements once, after checking its text and arguments
// against Node's.
type engagedModelsDB struct {
	t    *testing.T
	fx   engagedModelsFixture
	mu   sync.Mutex
	used []string
}

func (d *engagedModelsDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		for _, st := range d.fx.Expect.Statements {
			if st.SQL != sql {
				continue
			}
			d.used = append(d.used, st.Name)
			if a, w := jsonOf(d.t, args), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("%s args %v, want Node's %v", st.Name, a, w)
			}
			cols := engagedModelsColumns[st.Name]
			rows := testkit.NewRows(cols)
			for _, r := range st.Rows {
				row := make([]any, len(cols))
				for i, c := range cols {
					row[i] = r[c]
				}
				rows.Data = append(rows.Data, row)
			}
			return rows, nil
		}
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

// engagedModelsServer is a server with the route on over the fixture's replica rows.
func engagedModelsServer(t *testing.T, reg *prometheus.Registry, fx engagedModelsFixture) (*Server, *proxyRecorder, *engagedModelsDB) {
	t.Helper()
	db := &engagedModelsDB{t: t, fx: fx}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:            NewMetrics(reg),
		Log:                quietLog(),
		AllowedOrigins:     allowed,
		Fallback:           up,
		Resolver:           &auth.Resolver{},
		ServeEngagedModels: true,
		WriteDevalue:       true,
		EngagedModels:      &engagedmodels.Deps{Replica: &testkit.DB{Routes: []testkit.Route{db.route()}}},
	}
	return s, up, db
}

// engagedModelsRequest is a signed-in browser's GET of the procedure with input (an allowed Origin),
// the resolver's answer put on the context; user nil sends it signed out.
func engagedModelsRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureEngagedModels+"?input="+url.QueryEscape(input), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, after sending exactly Node's two
// statements (text and arguments, the viewer's id bound): superjson, and devalue for a web client that
// can read it, both with the private Cache-Control a session's answer carries in Node too. Nothing is
// proxied. A moderator is answered for their own id, as anyone.
func TestEngagedModelsGolden(t *testing.T) {
	for _, fx := range loadEngagedModelsFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			formats := []struct {
				name    string
				headers map[string]string
				want    string
			}{
				{"superjson", nil, fx.Expect.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody},
			}
			for _, f := range formats {
				for _, user := range []*auth.SessionUser{{ID: fx.UserID, Username: "viewer"}, {ID: fx.UserID, Username: "mod", IsModerator: true}} {
					reg := prometheus.NewRegistry()
					s, up, db := engagedModelsServer(t, reg, fx)
					w := httptest.NewRecorder()
					PublicMux(s).ServeHTTP(w, engagedModelsRequest(fx.Request.Input, user, f.headers))
					if w.Code != http.StatusOK {
						t.Fatalf("%s %s: status %d (served by %q, reasons %v), want 200", f.name, user.Username, w.Code,
							w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointEngagedModels))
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
					if len(db.used) != 2 {
						t.Errorf("%s: statements sent %v, want engagements and reviews once each", f.name, db.used)
					}
					l := map[string]string{"feed_endpoint": EndpointEngagedModels, "mode": "serve", "outcome": "served"}
					if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
						t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
					}
				}
			}
		})
	}
}

// The viewer's id is the one bound: another viewer's request sends its own id, so the fixture's
// statements (bound to the fixture's viewer) are not the ones sent and nothing is served from them.
func TestEngagedModelsBindsTheViewersID(t *testing.T) {
	fx := loadEngagedModelsFixtures(t)[0]
	reg := prometheus.NewRegistry()
	s, _, _ := engagedModelsServer(t, reg, fx)
	// The two statements run concurrently (Serve), so the record is locked.
	var (
		mu  sync.Mutex
		got []any
	)
	s.EngagedModels.Replica = &testkit.DB{Routes: []testkit.Route{{Match: "", Rows: func(args []any) (*testkit.Rows, error) {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, args[0])
		return testkit.NewRows([]string{"modelId", "type"}), nil
	}}}}
	r := engagedModelsRequest(fx.Request.Input, &auth.SessionUser{ID: fx.UserID + 1}, nil)
	if _, err := s.computeEngagedModels(r.Context(), r); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != fx.UserID+1 || got[1] != fx.UserID+1 {
		t.Errorf("bound viewer ids %v, want %d twice", got, fx.UserID+1)
	}
}
