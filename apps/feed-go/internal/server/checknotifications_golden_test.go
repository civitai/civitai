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
	"slices"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/checknotifications"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// checkNotificationsGoldenDir holds Node's answers to user.checkNotifications, the notification
// service's answers to its count call, the statements it sends and the Prisma reads it makes, written
// by testdata/golden/gen-check-notifications.mjs and checked against the running handler by
// src/server/services/__tests__/check-notifications.feed-go-golden.test.ts.
const checkNotificationsGoldenDir = "../../testdata/golden/check-notifications"

// checkNotificationsToken is the fake service's token in the golden (any value: the test checks the
// client presents exactly the one it was given).
const checkNotificationsToken = "golden-notifications-token"

type checkNotificationsStatement struct {
	Name    string   `json:"name"`
	SQL     string   `json:"sql"`
	Args    []any    `json:"args"`
	Columns []string `json:"columns"`
	Rows    [][]any  `json:"rows"`
	Error   string   `json:"error"`
}

type checkNotificationsFixture struct {
	Name     string           `json:"name"`
	Viewer   struct{ ID int } `json:"viewer"`
	Features struct {
		MysteryBox  bool `json:"mysteryBox"`
		UserMenuV2  bool `json:"userMenuV2"`
		CanViewNsfw bool `json:"canViewNsfw"`
	} `json:"features"`
	Request struct {
		Host    string            `json:"host"`
		Headers map[string]string `json:"headers"`
		Input   string            `json:"input"`
	} `json:"request"`
	Levels        int `json:"levels"`
	Notifications struct {
		Body     string `json:"body"`
		Attempts []struct {
			Status int    `json:"status"`
			Body   string `json:"body"`
		} `json:"attempts"`
		Used int `json:"used"`
	} `json:"notifications"`
	Prisma struct {
		KeyValue *struct {
			Args struct {
				Where struct{ Key string } `json:"where"`
			} `json:"args"`
			Row *struct {
				Value json.RawMessage `json:"value"`
			} `json:"row"`
		} `json:"keyValue"`
		ItemDefinition *struct {
			IDs  []int `json:"ids"`
			Rows []struct {
				ID     int             `json:"id"`
				Params json.RawMessage `json:"params"`
			} `json:"rows"`
		} `json:"itemDefinition"`
	} `json:"prisma"`
	Statements []checkNotificationsStatement `json:"statements"`
	Expect     struct {
		Degraded      []string `json:"degraded"`
		SuperjsonBody string   `json:"superjsonBody"`
		DevalueBody   string   `json:"devalueBody"`
	} `json:"expect"`
}

func loadCheckNotificationsFixtures(t *testing.T) []checkNotificationsFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(checkNotificationsGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]checkNotificationsFixture, 0, len(paths))
	retried, degraded, definitions, regions, failing := 0, 0, 0, 0, 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx checkNotificationsFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if fx.Notifications.Used > 1 {
			retried++
		}
		if slices.Contains(fx.Expect.Degraded, checknotifications.PartNotifications) {
			degraded++
		}
		if fx.Prisma.ItemDefinition != nil {
			definitions++
		}
		if fx.Prisma.KeyValue != nil && fx.Prisma.KeyValue.Row != nil {
			regions++
		}
		for _, st := range fx.Statements {
			if st.Error != "" {
				failing++
			}
		}
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures, and between them the count retries and degrades,
	// the boxes are counted through their definitions, a blocked list is read and a read fails.
	if len(out) < 8 || retried < 3 || degraded < 3 || definitions < 1 || regions < 4 || failing < 4 {
		t.Fatalf("%d check-notifications fixtures, %d retried, %d degraded counts, %d definition reads, %d blocked lists, %d failing reads; want at least 8, 3, 3, 1, 4, 4",
			len(out), retried, degraded, definitions, regions, failing)
	}
	return out
}

// countCall is one request the fake notification service received.
type countCall struct {
	method, path, body, auth, contentType string
}

// fakeNotifications is the notification service: it answers the fixture's attempts in order and
// records every request, whatever its path.
type fakeNotifications struct {
	mu       sync.Mutex
	calls    []countCall
	attempts []struct {
		Status int    `json:"status"`
		Body   string `json:"body"`
	}
}

func (f *fakeNotifications) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	i := len(f.calls)
	f.calls = append(f.calls, countCall{r.Method, r.URL.Path, string(b), r.Header.Get("Authorization"), r.Header.Get("Content-Type")})
	f.mu.Unlock()
	if i >= len(f.attempts) {
		http.Error(w, "no attempt left", http.StatusTeapot)
		return
	}
	w.WriteHeader(f.attempts[i].Status)
	_, _ = io.WriteString(w, f.attempts[i].Body) //nolint:gosec // G705: a test fake answers with the fixture's body
}

// checkNotificationsDB answers the fixture's statements after checking each against Node's: a Kysely
// statement's text byte for byte, the review statement's under NormalizeSQL after NodeText, the
// arguments of each, and the two Prisma reads by what they look up.
type checkNotificationsDB struct {
	t    *testing.T
	fx   checkNotificationsFixture
	mu   sync.Mutex
	used map[string]int
}

func (d *checkNotificationsDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		switch sql {
		case checknotifications.BlockedRegionsSQL:
			d.used["keyValue"]++
			kv := d.fx.Prisma.KeyValue
			if kv == nil {
				d.t.Errorf("read the blocked regions; Node does not")
				return testkit.NewRows([]string{"value"}), nil
			}
			if !reflect.DeepEqual(args, []any{kv.Args.Where.Key}) {
				d.t.Errorf("blocked regions read with %v, want Node's key %q", args, kv.Args.Where.Key)
			}
			rows := testkit.NewRows([]string{"value"})
			if kv.Row != nil {
				rows.Data = append(rows.Data, []any{[]byte(kv.Row.Value)})
			}
			return rows, nil
		case checknotifications.DefinitionsSQL:
			d.used["itemDefinition"]++
			def := d.fx.Prisma.ItemDefinition
			if def == nil {
				d.t.Errorf("read the box definitions %v; Node does not", args)
				return testkit.NewRows([]string{"id", "params"}), nil
			}
			if len(args) != 1 || !reflect.DeepEqual(args[0], def.IDs) {
				d.t.Errorf("box definitions read for %v, want Node's ids %v", args, def.IDs)
			}
			rows := testkit.NewRows([]string{"id", "params"})
			for _, r := range def.Rows {
				rows.Data = append(rows.Data, []any{r.ID, []byte(r.Params)})
			}
			return rows, nil
		}
		for _, st := range d.fx.Statements {
			if sql != st.SQL && checknotifications.NormalizeSQL(checknotifications.NodeText(sql)) != checknotifications.NormalizeSQL(st.SQL) {
				continue
			}
			d.used[st.Name]++
			if a, w := jsonOf(d.t, args), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
				d.t.Errorf("%s args %v, want Node's %v", st.Name, a, w)
			}
			if st.Error != "" {
				return nil, errors.New(st.Error)
			}
			rows := testkit.NewRows(st.Columns)
			rows.Data = append(rows.Data, st.Rows...)
			return rows, nil
		}
		d.t.Errorf("a statement Node does not send:\n%s", sql)
		return nil, errors.New("unexpected statement")
	}}
}

// checkNotificationsServer is a server with the route on over the fixture's notification service,
// replica and flags.
func checkNotificationsServer(t *testing.T, reg *prometheus.Registry, fx checkNotificationsFixture) (*Server, *proxyRecorder, *checkNotificationsDB, *fakeNotifications) {
	t.Helper()
	svc := &fakeNotifications{attempts: fx.Notifications.Attempts}
	ts := httptest.NewServer(svc)
	t.Cleanup(ts.Close)
	client, err := checknotifications.NewCountClient(ts.URL+"/", checkNotificationsToken, nil)
	if err != nil {
		t.Fatal(err)
	}
	db := &checkNotificationsDB{t: t, fx: fx, used: map[string]int{}}
	up := &proxyRecorder{}
	m := NewMetrics(reg)
	s := &Server{
		Metrics:                 m,
		Log:                     quietLog(),
		AllowedOrigins:          allowed,
		Fallback:                up,
		Resolver:                &auth.Resolver{},
		Hosts:                   remixHosts,
		ServeCheckNotifications: true,
		WriteDevalue:            true,
		MysteryBoxReader:        &stubUserFlag{on: fx.Features.MysteryBox},
		UserMenuV2Reader:        &stubUserFlag{on: fx.Features.UserMenuV2},
		CheckNotifications: &checknotifications.Deps{
			Notifications: client,
			Replica:       &testkit.DB{Routes: []testkit.Route{db.route()}},
			Observe:       m.ObserveCheckNotificationsDegraded,
		},
	}
	return s, up, db, svc
}

// checkNotificationsRequest is a signed-in browser's GET of the procedure (an allowed Origin) on host
// with headers, the resolver's answer put on the context; user nil sends it signed out.
func checkNotificationsRequest(host, input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	target := "/api/trpc/" + ProcedureCheckNotifications
	if input != "" {
		target += "?input=" + url.QueryEscape(input)
	}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, target, nil)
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

// The public route answers what Node answers, byte for byte: superjson, and devalue for a web client
// that can read it, both with the private Cache-Control of a session's answer. It sends exactly Node's
// statements (text and arguments) and Prisma lookups, each once, makes exactly Node's count attempts
// to POST /notifications/count with Node's body and the Bearer token, and nothing else; it degrades the
// same parts to zero Node degrades, and counts each. Nothing is proxied.
func TestCheckNotificationsGolden(t *testing.T) {
	for _, fx := range loadCheckNotificationsFixtures(t) {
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
				reg := prometheus.NewRegistry()
				s, up, db, svc := checkNotificationsServer(t, reg, fx)
				headers := map[string]string{}
				for k, v := range fx.Request.Headers {
					headers[k] = v
				}
				for k, v := range f.headers {
					headers[k] = v
				}
				w := httptest.NewRecorder()
				user := &auth.SessionUser{ID: fx.Viewer.ID, Username: "viewer"}
				PublicMux(s).ServeHTTP(w, checkNotificationsRequest(fx.Request.Host, fx.Request.Input, user, headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, EndpointCheckNotifications))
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
				// Node's statements and Prisma reads, each once.
				want := map[string]int{}
				for _, st := range fx.Statements {
					want[st.Name]++
				}
				if fx.Prisma.KeyValue != nil {
					want["keyValue"] = 1
				}
				if fx.Prisma.ItemDefinition != nil {
					want["itemDefinition"] = 1
				}
				if !reflect.DeepEqual(db.used, want) {
					t.Errorf("%s: reads %v, want Node's %v", f.name, db.used, want)
				}
				// Node's count attempts: the one path, POST, Node's body, the token as a Bearer.
				if len(svc.calls) != fx.Notifications.Used {
					t.Errorf("%s: %d count attempts, want Node's %d", f.name, len(svc.calls), fx.Notifications.Used)
				}
				for _, c := range svc.calls {
					if c.method != http.MethodPost || c.path != checknotifications.CountPath || c.body != fx.Notifications.Body ||
						c.auth != "Bearer "+checkNotificationsToken || c.contentType != "application/json" {
						t.Errorf("%s: count call %+v, want POST %s %s, the Bearer token, application/json", f.name, c, checknotifications.CountPath, fx.Notifications.Body)
					}
				}
				for _, part := range checknotifications.Parts {
					l := map[string]string{"feed_endpoint": EndpointCheckNotifications, "part": part}
					v, _ := metricValue(t, reg, "feed_go_check_notifications_degraded_total", l)
					wantV := 0.0
					if slices.Contains(fx.Expect.Degraded, part) {
						wantV = 1
					}
					if v != wantV {
						t.Errorf("%s: degraded%v = %v, want %v", f.name, l, v, wantV)
					}
				}
				l := map[string]string{"feed_endpoint": EndpointCheckNotifications, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}
