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
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/sitechrome"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// viewerChromeGoldenDir holds Node's answers to chat.getUnreadCount and
// announcement.getDismissedAnnouncements, the statements each sends and the rows the replica answers,
// written by testdata/golden/gen-viewer-chrome.mjs and checked against the real routers by
// src/server/services/__tests__/viewer-chrome.feed-go-golden.test.ts.
const viewerChromeGoldenDir = "../../testdata/golden/viewer-chrome"

type viewerChromeStatement struct {
	Name string           `json:"name"`
	SQL  string           `json:"sql"`
	Args []any            `json:"args"`
	Rows []map[string]any `json:"rows"`
}

type viewerChromeFixture struct {
	Name          string `json:"name"`
	Procedure     string `json:"procedure"`
	Now           string `json:"now"`
	UserID        int    `json:"userId"`
	ServerDomains map[string]struct {
		Primary string   `json:"primary"`
		Aliases []string `json:"aliases"`
	} `json:"serverDomains"`
	Host       string                  `json:"host"`
	Domain     string                  `json:"domain"`
	Statements []viewerChromeStatement `json:"statements"`
	Expect     struct {
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

func loadViewerChromeFixtures(t *testing.T) []viewerChromeFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(viewerChromeGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]viewerChromeFixture, 0, len(paths))
	per := map[string]int{}
	rows := map[string]int{}
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx viewerChromeFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		per[fx.Procedure]++
		for _, st := range fx.Statements {
			rows[st.Name] += len(st.Rows)
		}
		out = append(out, fx)
	}
	// Positive control: the glob found both procedures' fixtures, with rows in every statement kind.
	if per[ProcedureChatUnreadCount] < 4 || per[ProcedureDismissedAnnouncements] < 5 {
		t.Fatalf("viewer-chrome fixtures per procedure %v; want at least 4 chat, 5 dismissed", per)
	}
	if rows["inbox"] < 3 || rows["requests"] < 3 || rows["dismissed"] < 6 {
		t.Fatalf("viewer-chrome rows per statement %v; want rows in every statement", rows)
	}
	return out
}

func viewerChromeFixtureNamed(t *testing.T, name string) viewerChromeFixture {
	t.Helper()
	for _, fx := range loadViewerChromeFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no viewer-chrome fixture %q", name)
	return viewerChromeFixture{}
}

// viewerChromeDB answers each of the fixture's statements once, matched by its exact text (no
// normalising: the port sends Node's own bytes) after checking its arguments are Node's. order records
// the statements' names as they were sent.
type viewerChromeDB struct {
	t     *testing.T
	fx    viewerChromeFixture
	mu    sync.Mutex
	used  int
	order []string
}

func (d *viewerChromeDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.used++
		var st *viewerChromeStatement
		for i := range d.fx.Statements {
			if d.fx.Statements[i].SQL == sql && !slices.Contains(d.order, d.fx.Statements[i].Name) {
				st = &d.fx.Statements[i]
				break
			}
		}
		if st == nil {
			d.t.Errorf("%s: a statement the fixture does not hold (or a repeat):\n%q", d.fx.Name, sql)
			return nil, errors.New("unexpected statement")
		}
		d.order = append(d.order, st.Name)
		js := make([]any, len(args))
		for k, a := range args {
			js[k] = jsArg(a)
		}
		if a, w := jsonOf(d.t, js), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
			d.t.Errorf("%s: statement %s args %v, want %v", d.fx.Name, st.Name, a, w)
		}
		var cols []string
		switch st.Name {
		case "dismissed":
			cols = []string{"announcementId"}
		default:
			cols = []string{"chatId", "cnt"}
		}
		rows := testkit.NewRows(cols)
		for _, r := range st.Rows {
			row := make([]any, len(cols))
			for k, c := range cols {
				n, ok := r[c].(float64)
				if !ok {
					d.t.Fatalf("%s: row %v has no number %s", d.fx.Name, r, c)
				}
				row[k] = int32(n)
			}
			rows.Data = append(rows.Data, row)
		}
		return rows, nil
	}}
}

// viewerChromeServer is a server with both signed-in chrome routes on over the fixture's rows.
func viewerChromeServer(t *testing.T, reg *prometheus.Registry, fx viewerChromeFixture) (*Server, *proxyRecorder, *viewerChromeDB) {
	t.Helper()
	up := &proxyRecorder{}
	db := &viewerChromeDB{t: t, fx: fx}
	hosts, primaries := siteChromeHostsOf(t, siteChromeFixture{ServerDomains: fx.ServerDomains})
	s := &Server{
		Metrics:                     NewMetrics(reg),
		Log:                         quietLog(),
		AllowedOrigins:              allowed,
		Fallback:                    up,
		Resolver:                    &auth.Resolver{},
		Hosts:                       hosts,
		HostPrimaries:               primaries,
		ServeChatUnreadCount:        true,
		ServeDismissedAnnouncements: true,
		WriteDevalue:                true,
		ViewerChrome:                &testkit.DB{Routes: []testkit.Route{db.route()}},
	}
	return s, up, db
}

// viewerChromeRequest is a signed-in browser's GET of fx's procedure with input, user on the context
// (nil: signed out), on fx's Host.
func viewerChromeRequest(fx viewerChromeFixture, input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := siteChromeRequest(fx.Procedure, input, user, headers)
	r.Host = fx.Host
	if r.Host == "" {
		r.Host = "other.example"
	}
	return r
}

func viewerChromeEndpoint(procedure string) string {
	if procedure == ProcedureChatUnreadCount {
		return EndpointChatUnreadCount
	}
	return EndpointDismissedAnnouncements
}

func freezeViewerChrome(t *testing.T, fx viewerChromeFixture) {
	t.Helper()
	now, err := time.Parse(time.RFC3339Nano, fx.Now)
	if err != nil {
		t.Fatal(err)
	}
	clock.Freeze(now)
}

// The public routes answer what Node answers, byte for byte, for every viewer they serve (signed in
// with the `authed` input the web client sends, a moderator, and with no input at all): superjson, and
// devalue for a web client that reads it (neither answer is edge-cached, so neither is pinned), with the
// private Cache-Control a session's answer carries. They send exactly Node's statements, in Node's order,
// and nothing is proxied.
func TestViewerChromeGolden(t *testing.T) {
	defer clock.Reset()
	viewers := []struct {
		name  string
		user  *auth.SessionUser
		input string
	}{
		{"signed in", &auth.SessionUser{ID: 7001, Username: "viewer"}, `{"json":{"authed":true}}`},
		{"moderator", &auth.SessionUser{ID: 7001, Username: "mod", IsModerator: true}, `{"json":{"authed":true}}`},
		{"no input", &auth.SessionUser{ID: 7001, Username: "viewer"}, ""},
		{"deletedAt null", deletedUser(t, nil), `{"json":{"authed":true}}`},
	}
	formats := []struct {
		name string
		hdr  map[string]string
		body func(viewerChromeFixture) string
	}{
		{"superjson", nil, func(fx viewerChromeFixture) string { return fx.Expect.SuperjsonBody }},
		{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, func(fx viewerChromeFixture) string { return fx.Expect.DevalueBody }},
	}
	for _, fx := range loadViewerChromeFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			freezeViewerChrome(t, fx)
			for _, v := range viewers {
				user := *v.user
				user.ID = fx.UserID
				if v.name == "deletedAt null" {
					user = *deletedUser(t, nil)
					user.ID = fx.UserID
				}
				for _, f := range formats {
					reg := prometheus.NewRegistry()
					s, up, db := viewerChromeServer(t, reg, fx)
					w := httptest.NewRecorder()
					PublicMux(s).ServeHTTP(w, viewerChromeRequest(fx, v.input, &user, f.hdr))
					endpoint := viewerChromeEndpoint(fx.Procedure)
					if w.Code != http.StatusOK {
						t.Fatalf("%s %s: status %d (served by %q, reasons %v), want 200", v.name, f.name, w.Code,
							w.Header().Get(ServedByHeader), endpointFallbackReasons(t, reg, endpoint))
					}
					body, _ := io.ReadAll(w.Body)
					if want := f.body(fx); string(body) != want {
						t.Errorf("%s %s body:\n got %s\nwant %s", v.name, f.name, body, want)
					}
					if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
						t.Errorf("%s %s: Cache-Control %q, want the private %q", v.name, f.name, cc, apipolicy.PrivateCacheControl())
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
					l := map[string]string{"feed_endpoint": endpoint, "mode": "serve", "outcome": "served"}
					if n, _ := metricValue(t, reg, "feed_go_requests_total", l); n != 1 {
						t.Errorf("%s %s: requests%v = %v, want 1", v.name, f.name, l, n)
					}
				}
			}
		})
	}
}

// Off (the default), each route reads nothing: every request is its `*-off` fallback, proxied to the
// Node app as it came. Turning one on leaves the other off.
func TestViewerChromeOffHandsBack(t *testing.T) {
	defer clock.Reset()
	if s := (&Server{}); s.ServeChatUnreadCount || s.ServeDismissedAnnouncements {
		t.Fatal("a viewer-chrome switch is on in a zero Server")
	}
	for _, c := range []struct {
		fixture, reason  string
		chatOn, annOnArg bool
	}{
		{"chat-inbox-only", "chat-unread-count-off", false, true},
		{"dismissed-red", "dismissed-announcements-off", true, false},
	} {
		fx := viewerChromeFixtureNamed(t, c.fixture)
		freezeViewerChrome(t, fx)
		reg := prometheus.NewRegistry()
		s, up, db := viewerChromeServer(t, reg, fx)
		s.ServeChatUnreadCount, s.ServeDismissedAnnouncements = c.chatOn, c.annOnArg
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, viewerChromeRequest(fx, `{"json":{"authed":true}}`, &auth.SessionUser{ID: fx.UserID}, nil))
		siteChromeHandedBack(t, c.reason, viewerChromeEndpoint(fx.Procedure), reg, w, up, c.reason)
		if db.used != 0 {
			t.Errorf("%s: %d statements, want none", c.reason, db.used)
		}
	}
}

// The routes' hand-backs, each from a servable request with one thing changed and each under its own
// reason, before any statement is sent; the unchanged request (the control) is served.
func TestViewerChromeRouteHandsBack(t *testing.T) {
	defer clock.Reset()
	type tc struct {
		name   string
		user   *auth.SessionUser
		mutate func(s *Server, r *http.Request)
		reason string // "" = served
	}
	none := func(*Server, *http.Request) {}
	for _, p := range []struct {
		fixture                            string
		signedOut, banned, apiKey, deleted string
	}{
		{"chat-inbox-and-requests", ReasonChatUnreadCountSignedOut, ReasonChatUnreadCountBanned, ReasonChatUnreadCountAPIKey, ReasonChatUnreadCountDeleted},
		{"dismissed-red", ReasonDismissedAnnouncementsSignedOut, ReasonDismissedAnnouncementsBanned, ReasonDismissedAnnouncementsAPIKey, ReasonDismissedAnnouncementsDeleted},
	} {
		fx := viewerChromeFixtureNamed(t, p.fixture)
		freezeViewerChrome(t, fx)
		endpoint := viewerChromeEndpoint(fx.Procedure)
		viewer := &auth.SessionUser{ID: fx.UserID, Username: "viewer"}
		cases := []tc{
			{"control", viewer, none, ""},
			{"signed out", nil, none, p.signedOut},
			{"a banned session", &auth.SessionUser{ID: fx.UserID, Banned: true}, none, p.banned},
			{"an API key's user", &auth.SessionUser{ID: fx.UserID, APIKey: true}, none, p.apiKey},
			{"a deleted user", deletedUser(t, "2026-12-01T00:00:00.000Z"), none, p.deleted},
			{"a deletedAt not read", deletedUser(t, struct{}{}), none, p.deleted},
			{"a POST", viewer, func(_ *Server, r *http.Request) { r.Method = http.MethodPost }, "method"},
			{"a batch on the single route", viewer, func(_ *Server, r *http.Request) {
				r.URL.RawQuery = "batch=1&input=" + url.QueryEscape(`{"0":{"json":{}}}`)
			}, "input-envelope"},
			{"an input that is not an envelope", viewer, func(_ *Server, r *http.Request) {
				r.URL.RawQuery = "input=" + url.QueryEscape(`{"authed":true}`)
			}, "input-envelope"},
			{"a null json", viewer, func(_ *Server, r *http.Request) {
				r.URL.RawQuery = "input=" + url.QueryEscape(`{"json":null}`)
			}, "input-envelope"},
			{"the verified-crawler header", viewer, func(_ *Server, r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
			{"an API key (none configured here)", nil, func(_ *Server, r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
			{"unconfigured", viewer, func(s *Server, _ *http.Request) { s.ViewerChrome = nil }, "viewer-chrome-unconfigured"},
		}
		for _, c := range cases {
			reg := prometheus.NewRegistry()
			s, up, db := viewerChromeServer(t, reg, fx)
			r := viewerChromeRequest(fx, `{"json":{"authed":true}}`, c.user, nil)
			c.mutate(s, r)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			name := endpoint + ": " + c.name
			if c.reason == "" {
				if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody || db.used != len(fx.Statements) {
					t.Errorf("%s: code %d, proxied %d, statements %d, reasons %v; want Node's answer served here", name, w.Code, up.calls, db.used,
						endpointFallbackReasons(t, reg, endpoint))
				}
				continue
			}
			siteChromeHandedBack(t, name, endpoint, reg, w, up, c.reason)
			if db.used != 0 {
				t.Errorf("%s: %d statements sent for a hand-back", name, db.used)
			}
		}
	}
}

// chat.getUnreadCount has no `.input()`: whatever envelope it is sent, the input is never read.
// getDismissedAnnouncements reads its input as zod does: a `domain` is validated and then ignored
// (applyRequestDomainColor overwrites it with the Host's color), another key is stripped. A Host with a
// port is handed back (getRequestDomainColor matches it as sent).
func TestViewerChromeInputs(t *testing.T) {
	defer clock.Reset()
	chat := viewerChromeFixtureNamed(t, "chat-inbox-only")
	ann := viewerChromeFixtureNamed(t, "dismissed-red")
	for _, c := range []struct {
		name   string
		fx     viewerChromeFixture
		input  string
		host   string
		reason string // "" = served with the fixture's answer
	}{
		{"chat: a key it has no schema for", chat, `{"json":{"domain":"purple","limit":5}}`, "", ""},
		{"chat: a host with a port", chat, `{"json":{"authed":true}}`, "red-alias.example:443", ""},
		{"dismissed: a valid domain, ignored", ann, `{"json":{"authed":true,"domain":"green"}}`, "", ""},
		{"dismissed: domain all, ignored", ann, `{"json":{"domain":"all"}}`, "", ""},
		{"dismissed: a key the schema strips", ann, `{"json":{"limit":5}}`, "", ""},
		{"dismissed: an empty object", ann, `{"json":{}}`, "", ""},
		{"dismissed: a domain outside the enum", ann, `{"json":{"domain":"purple"}}`, "", "input-invalid"},
		{"dismissed: a domain that is not a string", ann, `{"json":{"domain":1}}`, "", "input-invalid"},
		{"dismissed: a null domain", ann, `{"json":{"domain":null}}`, "", "input-invalid"},
		{"dismissed: a host with a port", ann, `{"json":{"authed":true}}`, "red-alias.example:443", ReasonDismissedAnnouncementsHostPort},
	} {
		freezeViewerChrome(t, c.fx)
		reg := prometheus.NewRegistry()
		s, up, db := viewerChromeServer(t, reg, c.fx)
		r := viewerChromeRequest(c.fx, c.input, &auth.SessionUser{ID: c.fx.UserID}, nil)
		if c.host != "" {
			r.Host = c.host
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		endpoint := viewerChromeEndpoint(c.fx.Procedure)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != c.fx.Expect.SuperjsonBody || db.used != len(c.fx.Statements) {
				t.Errorf("%s: code %d, proxied %d, statements %d, reasons %v, body %s; want Node's answer", c.name, w.Code, up.calls, db.used,
					endpointFallbackReasons(t, reg, endpoint), w.Body.String())
			}
			continue
		}
		siteChromeHandedBack(t, c.name, endpoint, reg, w, up, c.reason)
		if db.used != 0 {
			t.Errorf("%s: %d statements sent for a hand-back", c.name, db.used)
		}
	}
}

// A failed statement is handed back under the package's reason (Node's 500), on the first statement
// and on the second; nothing is memoized, so the next call reads again.
func TestViewerChromeReadFails(t *testing.T) {
	defer clock.Reset()
	for _, c := range []struct {
		fixture, reason string
		failAt          int
	}{
		{"chat-inbox-and-requests", sitechrome.ReasonChatUnreadRead, 0},
		{"chat-inbox-and-requests", sitechrome.ReasonChatUnreadRead, 1},
		{"dismissed-no-domain", sitechrome.ReasonDismissedAnnouncementsRead, 0},
	} {
		fx := viewerChromeFixtureNamed(t, c.fixture)
		freezeViewerChrome(t, fx)
		reg := prometheus.NewRegistry()
		s, up, db := viewerChromeServer(t, reg, fx)
		inner := db.route()
		calls := 0
		s.ViewerChrome = &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
			calls++
			if calls-1 == c.failAt {
				return nil, errors.New("replica down")
			}
			return inner.SQLRows(sql, args)
		}}}}
		do := func() *httptest.ResponseRecorder {
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, viewerChromeRequest(fx, `{"json":{"authed":true}}`, &auth.SessionUser{ID: fx.UserID}, nil))
			return w
		}
		name := c.fixture + " failing statement " + strconv.Itoa(c.failAt+1)
		siteChromeHandedBack(t, name, viewerChromeEndpoint(fx.Procedure), reg, do(), up, c.reason)
		db.used, db.order = 0, nil
		if w := do(); w.Code != http.StatusOK || w.Body.String() != fx.Expect.SuperjsonBody || db.used != len(fx.Statements) {
			t.Errorf("%s: the next call: code %d, statements %d, body %s; want a fresh read served", name, w.Code, db.used, w.Body.String())
		}
	}
}

// In a batch (FEED_GO_SERVE_TRPC_BATCH), both reads ride one request, each its own element: devalue for
// a web client that reads it, and the private Cache-Control.
func TestViewerChromeBatchGolden(t *testing.T) {
	defer clock.Reset()
	chat := viewerChromeFixtureNamed(t, "chat-inbox-and-requests")
	ann := viewerChromeFixtureNamed(t, "dismissed-no-domain")
	freezeViewerChrome(t, ann)
	merged := ann
	merged.Statements = append(append([]viewerChromeStatement{}, chat.Statements...), ann.Statements...)
	reg := prometheus.NewRegistry()
	s, up, db := viewerChromeServer(t, reg, merged)
	s.ServeTRPCBatch = true
	in := `{"json":{"authed":true}}`
	q := url.Values{"batch": {"1"}, "input": {`{"0":` + in + `,"1":` + in + `}`}}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureChatUnreadCount+","+ProcedureDismissedAnnouncements+"?"+q.Encode(), nil)
	r.Host = "other.example"
	r.Header.Set("Origin", "https://site.example")
	r.Header.Set("x-client", "web")
	r.Header.Set("x-client-version", "5.1.0")
	r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: ann.UserID, Username: "viewer"}, nil))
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
	want := "[" + elem(chat.Expect.DevalueBody) + "," + elem(ann.Expect.DevalueBody) + "]"
	if got := w.Body.String(); got != want {
		t.Errorf("batch body:\n got %s\nwant %s", got, want)
	}
	if db.used != 3 {
		t.Errorf("%d statements, want 3", db.used)
	}
	if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "private") && cc != apipolicy.PrivateCacheControl() {
		t.Errorf("batch Cache-Control %q, want a private one", cc)
	}
}
