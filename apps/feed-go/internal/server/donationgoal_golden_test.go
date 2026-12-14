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
	"github.com/civitai/civitai/apps/feed-go/internal/donationgoal"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// donationGoalGoldenDir holds Node's answers to modelVersion.donationGoal, the cache entries and rows it
// reads and the lookup statements it sends, written by testdata/golden/gen-donation-goal.mjs and checked
// against the running path by src/server/services/__tests__/donation-goal.feed-go-golden.test.ts.
const donationGoalGoldenDir = "../../testdata/golden/donation-goal"

type donationGoalStatement struct {
	Name   string           `json:"name"`
	Client string           `json:"client"`
	SQL    string           `json:"sql"`
	Args   []any            `json:"args"`
	Rows   []map[string]any `json:"rows"`
}

type donationGoalFixture struct {
	Name   string `json:"name"`
	Now    string `json:"now"`
	Viewer struct {
		ID int `json:"id"`
	} `json:"viewer"`
	Request struct {
		Input string `json:"input"`
	} `json:"request"`
	Redis map[string]struct {
		Packed string `json:"packed"`
	} `json:"redis"`
	Rows struct {
		Visibility struct {
			ID           int     `json:"id"`
			Status       string  `json:"status"`
			PublishedAt  *string `json:"publishedAt"`
			Availability string  `json:"availability"`
			Model        struct {
				UserID       int    `json:"userId"`
				Status       string `json:"status"`
				Availability string `json:"availability"`
				Poi          bool   `json:"poi"`
			} `json:"model"`
		} `json:"visibility"`
		PaidAccess []struct {
			EntityID int     `json:"entityId"`
			EndsAt   *string `json:"endsAt"`
		} `json:"paidAccess"`
		Users []struct {
			ID       int             `json:"id"`
			Settings json.RawMessage `json:"settings"`
		} `json:"users"`
	} `json:"rows"`
	Expect struct {
		Statements    []donationGoalStatement `json:"statements"`
		SuperjsonBody string                  `json:"superjsonBody"`
		DevalueBody   string                  `json:"devalueBody"`
	} `json:"expect"`
}

// donationGoalColumns are each lookup statement's result columns, in the order donationgoal scans them.
var donationGoalColumns = map[string][]string{
	"exists": {"id"},
	"goals":  {"id", "goalAmount", "title", "active", "userId", "createdAt", "description", "entityId"},
	"totals": {"donationGoalId", "total"},
}

func loadDonationGoalFixtures(t *testing.T) []donationGoalFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(donationGoalGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]donationGoalFixture, 0, len(paths))
	lookups, entries, goals := 0, 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx donationGoalFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		lookups += len(fx.Expect.Statements)
		entries += len(fx.Redis)
		if fx.Expect.SuperjsonBody != `{"result":{"data":{"json":null}}}` {
			goals++
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them the cache, the lookup and both
	// answers (a goal, and null) are exercised.
	if len(out) < 7 || lookups < 5 || entries < 8 || goals != 2 {
		t.Fatalf("%d donation-goal fixtures, %d lookup statements, %d cache entries, %d goals answered; want at least 7, 5, 8 and exactly 2",
			len(out), lookups, entries, goals)
	}
	return out
}

// fixtureTime is an ISO instant of a fixture.
func fixtureTime(t *testing.T, s string) time.Time {
	t.Helper()
	at, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		t.Fatal(err)
	}
	return at
}

// donationGoalDB answers the fixture's rows: this port's own reads (the visibility row, the paid-access
// row, the owner's settings) from `rows`, and the lookup's statements, after checking their text and
// arguments against Node's, from `expect.statements`.
type donationGoalDB struct {
	t    *testing.T
	fx   donationGoalFixture
	mu   sync.Mutex
	used map[string]int
}

func (d *donationGoalDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		rows := d.fx.Rows
		switch sql {
		case donationgoal.VisibilitySQL:
			out := testkit.NewRows([]string{"status", "publishedAt", "availability", "userId", "modelStatus", "modelAvailability", "poi"})
			if v := rows.Visibility; args[0] == v.ID {
				var published any
				if v.PublishedAt != nil {
					published = fixtureTime(d.t, *v.PublishedAt)
				}
				out.Data = append(out.Data, []any{v.Status, published, v.Availability, v.Model.UserID, v.Model.Status, v.Model.Availability, v.Model.Poi})
			}
			return out, nil
		case donationgoal.PaidAccessSQL:
			out := testkit.NewRows([]string{"endsAt"})
			for _, r := range rows.PaidAccess {
				if args[0] == r.EntityID {
					var ends any
					if r.EndsAt != nil {
						ends = fixtureTime(d.t, *r.EndsAt)
					}
					out.Data = append(out.Data, []any{ends})
				}
			}
			return out, nil
		case donationgoal.SettingsSQL:
			out := testkit.NewRows([]string{"settings"})
			for _, u := range rows.Users {
				if args[0] == u.ID {
					var settings any
					if string(u.Settings) != "null" {
						settings = []byte(u.Settings)
					}
					out.Data = append(out.Data, []any{settings})
				}
			}
			return out, nil
		}
		for _, st := range d.fx.Expect.Statements {
			if remixgallery.NormalizeSQL(st.SQL) != remixgallery.NormalizeSQL(sql) {
				continue
			}
			if sql != st.SQL {
				d.t.Errorf("%s text differs from Node's beyond whitespace:\n got %q\nwant %q", st.Name, sql, st.SQL)
			}
			d.used[st.Name]++
			if a, w := jsonOf(d.t, args), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("%s args %v, want Node's %v", st.Name, a, w)
			}
			cols := donationGoalColumns[st.Name]
			out := testkit.NewRows(cols)
			for _, r := range st.Rows {
				row := make([]any, len(cols))
				for i, c := range cols {
					row[i] = r[c]
					if c == "createdAt" {
						row[i] = fixtureTime(d.t, r[c].(string))
					}
				}
				out.Data = append(out.Data, row)
			}
			return out, nil
		}
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

// donationGoalServer is a server with the route on over the fixture's cache entries and replica rows.
func donationGoalServer(t *testing.T, reg *prometheus.Registry, fx donationGoalFixture) (*Server, *testkit.Redis, *proxyRecorder, *donationGoalDB) {
	t.Helper()
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	db := &donationGoalDB{t: t, fx: fx, used: map[string]int{}}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:           NewMetrics(reg),
		Log:               quietLog(),
		AllowedOrigins:    allowed,
		Fallback:          up,
		Resolver:          &auth.Resolver{},
		ServeDonationGoal: true,
		WriteDevalue:      true,
		DonationGoal: &donationgoal.Deps{
			Cache:   &hydrate.PackedReader{Redis: rdb},
			Replica: &testkit.DB{Routes: []testkit.Route{db.route()}},
		},
	}
	return s, rdb, up, db
}

// donationGoalRequest is a browser's GET of the procedure with input (an allowed Origin), the resolver's
// answer put on the context; user nil sends it signed out.
func donationGoalRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureDonationGoal+"?input="+url.QueryEscape(input), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, at the fixture's instant, for the fixture's
// viewer (signed in, neither the owner nor a moderator), after sending exactly Node's lookup statements
// (text and arguments) for exactly the ids the goal cache does not hold: superjson, and devalue for a web
// client that can read it, both with the private Cache-Control a session's answer carries in Node too,
// so no edge keeps it. Nothing is proxied and the cache is never written.
func TestDonationGoalGolden(t *testing.T) {
	defer clock.Reset()
	for _, fx := range loadDonationGoalFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			clock.Freeze(fixtureTime(t, fx.Now))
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
				s, rdb, up, db := donationGoalServer(t, reg, fx)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				user := &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer"}
				PublicMux(s).ServeHTTP(w, donationGoalRequest(fx.Request.Input, user, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointDonationGoal))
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
				want := map[string]int{}
				for _, st := range fx.Expect.Statements {
					want[st.Name]++
				}
				if !reflect.DeepEqual(db.used, want) {
					t.Errorf("%s: lookup statements sent %v, want %v", f.name, db.used, want)
				}
				l := map[string]string{"feed_endpoint": EndpointDonationGoal, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}
