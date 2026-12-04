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

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/storylineposts"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// storylinePostsGoldenDir holds Node's answers to storyline.getForPosts, the level, the statements it
// sends and the hash it reads, written by testdata/golden/gen-storyline-posts.mjs and checked against
// the running service by src/server/services/__tests__/storyline-for-posts.feed-go-golden.test.ts.
const storylinePostsGoldenDir = "../../testdata/golden/storyline-posts"

type storylinePostsFixture struct {
	Name    string `json:"name"`
	Now     string `json:"now"`
	Request struct {
		Host   string `json:"host"`
		Input  string `json:"input"`
		Viewer struct {
			ID            int  `json:"id"`
			BrowsingLevel int  `json:"browsingLevel"`
			ShowNsfw      bool `json:"showNsfw"`
		} `json:"viewer"`
	} `json:"request"`
	Redis struct {
		HiddenPrefs struct {
			Key    string            `json:"key"`
			Fields map[string]string `json:"fields"`
		} `json:"hiddenPrefs"`
	} `json:"redis"`
	Expect struct {
		Level         int              `json:"level"`
		Statements    []remixStatement `json:"statements"`
		SuperjsonBody string           `json:"superjsonBody"`
		DevalueBody   string           `json:"devalueBody"`
	} `json:"expect"`
}

// storylinePostsColumns are each statement's result columns, in the order storylineposts scans them;
// storylinePostsTimes are the timestamp columns (ISO strings in the fixture).
var (
	storylinePostsColumns = map[string][]string{
		"chapters": {"id", "postId", "depth", "removedAt", "storylineId"},
		"storylines": {"id", "title", "userId", "maxNsfwLevel", "minorByScan", "tosViolation", "nsfwLevel",
			"moderatorNsfwLevel", "ownerBannedAt", "ownerDeletedAt"},
		"roots":         {"id", "postId", "removedAt", "storylineId"},
		"posts":         {"id", "nsfwLevel", "userId", "tosViolation", "publishedAt", "authorBannedAt", "authorDeletedAt"},
		"participating": {"storylineId"},
	}
	storylinePostsTimes = map[string]bool{"removedAt": true, "ownerBannedAt": true, "ownerDeletedAt": true,
		"publishedAt": true, "authorBannedAt": true, "authorDeletedAt": true}
)

func loadStorylinePostsFixtures(t *testing.T) []storylinePostsFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(storylinePostsGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]storylinePostsFixture, 0, len(paths))
	kinds := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx storylinePostsFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Expect.Statements {
			kinds[st.Name]++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them every statement is exercised.
	if len(out) < 8 || kinds["chapters"] < 7 || kinds["storylines"] < 6 || kinds["posts"] < 6 || kinds["participating"] < 1 {
		t.Fatalf("%d storyline-posts fixtures, statements %v; want at least 8 fixtures, 7 chapters, 6 storylines and posts, 1 participating", len(out), kinds)
	}
	return out
}

// storylinePostsDB answers each statement of fx from its rows, once, after checking its text (exactly)
// and its arguments against Node's.
type storylinePostsDB struct {
	t    *testing.T
	fx   storylinePostsFixture
	mu   sync.Mutex
	used map[string]int
}

func (d *storylinePostsDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		for _, st := range d.fx.Expect.Statements {
			if st.SQL != sql {
				continue
			}
			d.used[st.Name]++
			if a, w := jsonOf(d.t, args), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("%s statement args %v, want Node's %v", st.Name, a, w)
			}
			cols := storylinePostsColumns[st.Name]
			rows := testkit.NewRows(cols)
			for _, r := range st.Rows {
				row := make([]any, len(cols))
				for i, c := range cols {
					row[i] = r[c]
					if s, ok := r[c].(string); ok && storylinePostsTimes[c] {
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
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

// storylinePostsServer is a server with the route on over the fixture's replica rows and hash, the
// `storylines` flag on for every viewer.
func storylinePostsServer(t *testing.T, reg *prometheus.Registry, fx storylinePostsFixture) (*Server, *testkit.Redis, *proxyRecorder, *storylinePostsDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	fields := map[string]string{}
	for f, v := range fx.Redis.HiddenPrefs.Fields {
		b, err := base64.StdEncoding.DecodeString(v)
		if err != nil {
			t.Fatal(err)
		}
		fields[f] = string(b)
	}
	rdb.SetHash(fx.Redis.HiddenPrefs.Key, fields)
	db := &storylinePostsDB{t: t, fx: fx, used: map[string]int{}}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:             NewMetrics(reg),
		Log:                 quietLog(),
		AllowedOrigins:      allowed,
		Fallback:            up,
		Resolver:            &auth.Resolver{},
		Hosts:               remixHosts,
		ServeStorylinePosts: true,
		WriteDevalue:        true,
		StorylinePosts: &storylineposts.Deps{
			Replica: &testkit.DB{Routes: []testkit.Route{db.route()}},
			Hidden:  &modelfeed.PackedHiddenPrefs{Redis: rdb},
		},
		StorylinesReader: &stubUserFlag{on: true},
	}
	return s, rdb, up, db
}

// storylinePostsRequest is a browser's GET of the procedure with input on host (an allowed Origin), the
// resolver's answer (user; nil: signed out) put on the context.
func storylinePostsRequest(host, input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureStorylinePosts+"?input="+url.QueryEscape(input), nil)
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

// fixtureViewer is the fixture's session user.
func (fx storylinePostsFixture) viewer() *auth.SessionUser {
	v := fx.Request.Viewer
	return &auth.SessionUser{ID: v.ID, Username: "viewer", BrowsingLevel: v.BrowsingLevel, ShowNsfw: v.ShowNsfw}
}

// The public route answers what Node answers, byte for byte, at the fixture's instant, after sending
// exactly Node's statements (text and arguments, each once): superjson, and devalue for a web client
// that can read it, both with the private Cache-Control (a session's answer). Nothing is proxied and the
// cache is never written.
func TestStorylinePostsGolden(t *testing.T) {
	defer clock.Reset()
	for _, fx := range loadStorylinePostsFixtures(t) {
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
				reg := prometheus.NewRegistry()
				s, rdb, up, db := storylinePostsServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, storylinePostsRequest(fx.Request.Host, fx.Request.Input, fx.viewer(), f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), storylinePostsReasons(t, reg))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
				}
				if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
					t.Errorf("%s: Cache-Control %q, want the private %q", f.name, cc, apipolicy.PrivateCacheControl())
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d times; want go and 0", f.name, w.Header().Get(ServedByHeader), up.calls)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("%s: the cache changed:\n before %s\n after  %s", f.name, before, after)
				}
				want := map[string]int{}
				for _, st := range fx.Expect.Statements {
					want[st.Name]++
				}
				if !reflect.DeepEqual(db.used, want) {
					t.Errorf("%s: statements sent %v, want each of Node's once: %v", f.name, db.used, want)
				}
				l := map[string]string{"feed_endpoint": EndpointStorylinePosts, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}

// The level each fixture is served at is the one Node computed for the same session, host and input
// (storylinePostsLevel, no statement sent), so a fixture whose answer does not depend on the level
// still pins it.
func TestStorylinePostsGoldenLevels(t *testing.T) {
	for _, fx := range loadStorylinePostsFixtures(t) {
		r := storylinePostsRequest(fx.Request.Host, fx.Request.Input, fx.viewer(), nil)
		s, _, _, _ := storylinePostsServer(t, prometheus.NewRegistry(), fx)
		raw, err := s.parseTRPCInput(r)
		if err != nil {
			t.Fatal(err)
		}
		in, err := storylineposts.ParseInput(raw)
		if err != nil {
			t.Fatalf("%s: %v", fx.Name, err)
		}
		got, err := s.storylinePostsLevel(r, in, fx.viewer())
		if err != nil || got != fx.Expect.Level {
			t.Errorf("%s: level %d (%v), want Node's %d", fx.Name, got, err, fx.Expect.Level)
		}
	}
}

// storylinePostsReasons is every feed_go_fallback_total{feed_endpoint="storyline-posts"} reason
// counted above 0.
func storylinePostsReasons(t *testing.T, reg *prometheus.Registry) []string {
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
			if l["feed_endpoint"] == EndpointStorylinePosts {
				out = append(out, l["reason"])
			}
		}
	}
	return out
}
