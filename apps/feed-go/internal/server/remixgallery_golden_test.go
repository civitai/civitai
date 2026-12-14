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
	"strings"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// remixGoldenDir holds Node's answers to placement.getRemixGalleryCardSummaries and the statements it
// sends, written by testdata/golden/gen-remix-gallery.mjs and checked against the running service by
// src/server/services/__tests__/remix-gallery-card-summaries.feed-go-golden.test.ts.
const remixGoldenDir = "../../testdata/golden/remix-gallery"

type remixStatement struct {
	Name string           `json:"name"`
	SQL  string           `json:"sql"`
	Args []any            `json:"args"`
	Rows []map[string]any `json:"rows"`
}

type remixFixture struct {
	Name    string `json:"name"`
	Request struct {
		Host     string `json:"host"`
		Input    string `json:"input"`
		ViewerID *int   `json:"viewerId"`
	} `json:"request"`
	Storylines string `json:"storylines"`
	Redis      struct {
		Hosts map[string]struct {
			Packed string `json:"packed"`
		} `json:"hosts"`
		HiddenPrefs *struct {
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

// remixColumns are each statement's result columns, in the order the service scans them.
var remixColumns = map[string][]string{
	"hosts":      {"hostId"},
	"entries":    {"hostId", "imageId", "url", "type", "nsfwLevel", "username", "total"},
	"storylines": {"storylineId", "title", "hostId", "username", "total", "previews"},
}

func loadRemixFixtures(t *testing.T) []remixFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(remixGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]remixFixture, 0, len(paths))
	kinds := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx remixFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		for _, st := range fx.Expect.Statements {
			kinds[st.Name]++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them every statement is exercised.
	if len(out) < 4 || kinds["hosts"] < 1 || kinds["entries"] < 3 || kinds["storylines"] < 2 {
		t.Fatalf("%d remix-gallery fixtures, statements %v; want at least 4 fixtures, 1 hosts, 3 entries, 2 storylines", len(out), kinds)
	}
	return out
}

// remixDB answers each statement of fx from its rows, once, after checking its text (normalised, with
// this service's one deliberate rewrite undone) and its arguments against Node's.
type remixDB struct {
	t    *testing.T
	fx   remixFixture
	mu   sync.Mutex
	used map[string]int
}

func (d *remixDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		got := remixgallery.NormalizeSQL(remixgallery.NodeText(sql))
		for _, st := range d.fx.Expect.Statements {
			if remixgallery.NormalizeSQL(st.SQL) != got {
				continue
			}
			d.used[st.Name]++
			if a, w := jsonOf(d.t, args), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("%s statement args %v, want Node's %v", st.Name, a, w)
			}
			cols := remixColumns[st.Name]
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

// jsonOf is v as encoding/json reads it back (numbers float64, arrays []any), for comparing arguments.
func jsonOf(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// remixHosts is the host config the fixtures run under: one host per color.
var remixHosts = browsing.HostColors{
	"green": {"green.example.test"},
	"blue":  {"blue.example.test"},
	"red":   {"red.example.test"},
}

// remixServer is a server with the route on over the fixture's replica rows and cache, its two
// storylines flags reading `everyone` (both on for every viewer) or `none` (storylines off), as the
// fixture's `storylines` says.
func remixServer(t *testing.T, reg *prometheus.Registry, fx remixFixture) (*Server, *testkit.Redis, *proxyRecorder, *remixDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis.Hosts {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	if hp := fx.Redis.HiddenPrefs; hp != nil {
		fields := map[string]string{}
		for f, v := range hp.Fields {
			b, err := base64.StdEncoding.DecodeString(v)
			if err != nil {
				t.Fatal(err)
			}
			fields[f] = string(b)
		}
		rdb.SetHash(hp.Key, fields)
	}
	if fx.Storylines != "everyone" && fx.Storylines != "none" {
		t.Fatalf("fixture storylines %q: want everyone or none", fx.Storylines)
	}
	db := &remixDB{t: t, fx: fx, used: map[string]int{}}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:         NewMetrics(reg),
		Log:             quietLog(),
		AllowedOrigins:  allowed,
		Fallback:        up,
		Resolver:        &auth.Resolver{},
		Hosts:           remixHosts,
		ServeRemixCards: true,
		WriteDevalue:    true,
		RemixGallery: &remixgallery.Deps{
			Replica: &testkit.DB{Routes: []testkit.Route{db.route()}},
			Hosts:   &hydrate.PackedReader{Redis: rdb},
			Hidden:  &modelfeed.PackedHiddenPrefs{Redis: rdb},
		},
		StorylinesReader:   &stubUserFlag{on: fx.Storylines == "everyone"},
		RemixGalleryReader: &stubUserFlag{on: true},
	}
	return s, rdb, up, db
}

// remixRequest is a browser's GET of the procedure with input on host (an allowed Origin), signed in
// as viewerID when set (the resolver's answer put on the context, as the resolver would have made it).
func remixRequest(host, input string, viewerID *int, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureRemixCards+"?input="+url.QueryEscape(input), nil)
	r.Host = host
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if viewerID != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: *viewerID, Username: "viewer"}, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, after sending exactly Node's statements
// with Node's arguments: superjson for every caller (the signed-out answer with the public cache
// policy, a session's private), devalue for a signed-in web client that can read it. Nothing is
// proxied and the cache is never written.
func TestRemixCardsGolden(t *testing.T) {
	for _, fx := range loadRemixFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			formats := []struct {
				name    string
				headers map[string]string
				want    string
			}{{"superjson", nil, fx.Expect.SuperjsonBody}}
			if fx.Request.ViewerID != nil {
				formats = append(formats, struct {
					name    string
					headers map[string]string
					want    string
				}{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody})
			}
			for _, f := range formats {
				reg := prometheus.NewRegistry()
				s, rdb, up, db := remixServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, remixRequest(fx.Request.Host, fx.Request.Input, fx.Request.ViewerID, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), remixFallbackReasons(t, reg))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
				}
				cc := w.Header().Get("Cache-Control")
				if public := strings.HasPrefix(cc, "public"); public != (fx.Request.ViewerID == nil) {
					t.Errorf("%s: Cache-Control %q; public only for a signed-out answer", f.name, cc)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d times; want go and 0", f.name, w.Header().Get(ServedByHeader), up.calls)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("%s: the cache changed:\n before %s\n after  %s", f.name, before, after)
				}
				for _, st := range fx.Expect.Statements {
					if db.used[st.Name] != 1 {
						t.Errorf("%s: statement %s sent %d times, want once", f.name, st.Name, db.used[st.Name])
					}
				}
				l := map[string]string{"feed_endpoint": EndpointRemixCards, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}

// remixFallbackReasons is every feed_go_fallback_total{feed_endpoint="remix-gallery-cards"} reason
// counted above 0.
func remixFallbackReasons(t *testing.T, reg *prometheus.Registry) []string {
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
			if l["feed_endpoint"] == EndpointRemixCards {
				out = append(out, l["reason"])
			}
		}
	}
	return out
}
