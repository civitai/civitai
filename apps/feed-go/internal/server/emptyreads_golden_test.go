package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/contestdetails"
	"github.com/civitai/civitai/apps/feed-go/internal/followedannouncements"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The fixtures of announcement.getFollowedAnnouncements and image.getContestCollectionDetails, written by
// testdata/golden/gen-empty-reads.mjs and checked against the real Node code by
// src/server/services/__tests__/empty-reads.feed-go-golden.test.ts.
const (
	followedAnnouncementsGoldenDir = "../../testdata/golden/followed-announcements"
	contestDetailsGoldenDir        = "../../testdata/golden/contest-details"
)

type emptyReadStatement struct {
	Name string           `json:"name"`
	SQL  string           `json:"sql"`
	Args []any            `json:"args"`
	Rows []map[string]any `json:"rows"`
}

type emptyReadFixture struct {
	Name          string `json:"name"`
	Procedure     string `json:"procedure"`
	Now           string `json:"now"`
	UserID        int    `json:"userId"`
	ServerDomains map[string]struct {
		Primary string   `json:"primary"`
		Aliases []string `json:"aliases"`
	} `json:"serverDomains"`
	Host       string               `json:"host"`
	Domain     string               `json:"domain"`
	Input      map[string]any       `json:"input"`
	Statements []emptyReadStatement `json:"statements"`
	HandBack   string               `json:"handBack"`
	Expect     goldenExpect         `json:"expect"`
}

// loadEmptyReadFixtures reads dir, with a positive control: at least minServed served fixtures and one
// hand-back, every one with exactly one statement.
func loadEmptyReadFixtures(t *testing.T, dir string, minServed int) []emptyReadFixture {
	t.Helper()
	out := loadGoldenDir[emptyReadFixture](t, dir)
	served, handBacks := 0, 0
	for _, fx := range out {
		if len(fx.Statements) != 1 {
			t.Fatalf("%s: %d statements, want 1", fx.Name, len(fx.Statements))
		}
		if fx.HandBack != "" {
			handBacks++
			continue
		}
		served++
	}
	if served < minServed || handBacks < 1 {
		t.Fatalf("%s: %d served fixtures, %d hand-backs; want at least %d, 1", dir, served, handBacks, minServed)
	}
	return out
}

func emptyReadFixtureNamed(t *testing.T, dir, name string) emptyReadFixture {
	t.Helper()
	for _, fx := range loadEmptyReadFixtures(t, dir, 1) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no %s fixture %q", dir, name)
	return emptyReadFixture{}
}

// input is the fixture's input as the web client sends it from a signed-in browser (`authed` added when
// authed), "" for a fixture with no input.
func (fx emptyReadFixture) input(t *testing.T, authed bool) string {
	t.Helper()
	if fx.Input == nil {
		return ""
	}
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

// emptyReadDB answers the fixture's one statement, matched by its exact text after checking its
// arguments; used counts sends.
type emptyReadDB struct {
	t    *testing.T
	fx   emptyReadFixture
	mu   sync.Mutex
	used int
}

func (d *emptyReadDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.used++
		st := d.fx.Statements[0]
		if sql != st.SQL {
			d.t.Errorf("%s: a statement the fixture does not hold:\n%q", d.fx.Name, sql)
			return nil, errors.New("unexpected statement")
		}
		js := make([]any, len(args))
		for k, a := range args {
			js[k] = jsArg(a)
		}
		if a, w := jsonOf(d.t, js), jsonOf(d.t, st.Args); !reflect.DeepEqual(a, w) {
			d.t.Errorf("%s: args %v, want %v", d.fx.Name, a, w)
		}
		var cols []string
		if len(st.Rows) > 0 {
			for c := range st.Rows[0] {
				cols = append(cols, c)
			}
			sort.Strings(cols)
		}
		rows := testkit.NewRows(cols)
		for _, r := range st.Rows {
			row := make([]any, len(cols))
			for k, c := range cols {
				row[k] = r[c]
			}
			rows.Data = append(rows.Data, row)
		}
		return rows, nil
	}}
}

func emptyReadsServer(t *testing.T, reg *prometheus.Registry, fx emptyReadFixture, flag *stubUserFlag) (*Server, *proxyRecorder, *emptyReadDB) {
	t.Helper()
	up := &proxyRecorder{}
	db := &emptyReadDB{t: t, fx: fx}
	hosts, primaries := siteChromeHostsOf(t, siteChromeFixture{ServerDomains: fx.ServerDomains})
	s := &Server{
		Metrics:                    NewMetrics(reg),
		Log:                        quietLog(),
		AllowedOrigins:             allowed,
		Fallback:                   up,
		Resolver:                   &auth.Resolver{},
		Hosts:                      hosts,
		HostPrimaries:              primaries,
		WriteDevalue:               true,
		ServeFollowedAnnouncements: true,
		FollowedAnnouncements:      &testkit.DB{Routes: []testkit.Route{db.route()}},
		CreatorAnnouncementsReader: flag,
		ServeContestDetails:        true,
		ContestDetails:             &testkit.DB{Routes: []testkit.Route{db.route()}},
	}
	return s, up, db
}

func emptyReadRequest(fx emptyReadFixture, input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := siteChromeRequest(fx.Procedure, input, user, headers)
	r.Host = fx.Host
	if r.Host == "" {
		r.Host = "other.example"
	}
	return r
}

func emptyReadEndpoint(procedure string) string {
	if procedure == ProcedureFollowedAnnouncements {
		return EndpointFollowedAnnouncements
	}
	return EndpointContestDetails
}

func freezeEmptyRead(t *testing.T, fx emptyReadFixture) {
	t.Helper()
	if fx.Now == "" {
		return
	}
	now, err := time.Parse(time.RFC3339Nano, fx.Now)
	if err != nil {
		t.Fatal(err)
	}
	clock.Freeze(now)
	t.Cleanup(clock.Reset)
}

type emptyReadViewer struct {
	name string
	user *auth.SessionUser
}

// runEmptyReadGolden holds the public route to every fixture in dir for each viewer: Node's bytes,
// superjson and devalue (for a web client that reads it), with the private Cache-Control, exactly the
// fixture's one statement and nothing proxied; a fixture marked handBack is handed back by name after
// its statement.
func runEmptyReadGolden(t *testing.T, fixtures []emptyReadFixture, viewers func(emptyReadFixture) []emptyReadViewer) {
	t.Helper()
	for _, fx := range fixtures {
		t.Run(fx.Name, func(t *testing.T) {
			freezeEmptyRead(t, fx)
			endpoint := emptyReadEndpoint(fx.Procedure)
			for _, v := range viewers(fx) {
				for _, authed := range []bool{true, false} {
					for _, f := range []struct {
						name string
						hdr  map[string]string
						want string
					}{
						{"superjson", nil, fx.Expect.SuperjsonBody},
						{"devalue", webClient, fx.Expect.DevalueBody},
					} {
						name := v.name + " " + f.name
						if !authed {
							name += " (no authed key)"
						}
						reg := prometheus.NewRegistry()
						flag := &stubUserFlag{on: true}
						s, up, db := emptyReadsServer(t, reg, fx, flag)
						w := httptest.NewRecorder()
						PublicMux(s).ServeHTTP(w, emptyReadRequest(fx, fx.input(t, authed), v.user, f.hdr))
						if db.used != 1 {
							t.Errorf("%s: %d statements, want 1", name, db.used)
						}
						if fx.HandBack != "" {
							siteChromeHandedBack(t, name, endpoint, reg, w, up, fx.HandBack)
							continue
						}
						if w.Code != http.StatusOK {
							t.Fatalf("%s: status %d (reasons %v), want 200", name, w.Code, endpointFallbackReasons(t, reg, endpoint))
						}
						if got := w.Body.String(); got != f.want {
							t.Errorf("%s body:\n got %s\nwant %s", name, got, f.want)
						}
						if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
							t.Errorf("%s: Cache-Control %q, want the private one", name, cc)
						}
						if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
							t.Errorf("%s: served by %q, proxied %d", name, w.Header().Get(ServedByHeader), up.calls)
						}
					}
				}
			}
		})
	}
}

// announcement.getFollowedAnnouncements: a signed-in viewer whose flag is on is answered Node's bytes
// when the statement finds no live followed announcement, on each fixture's host color.
func TestFollowedAnnouncementsGolden(t *testing.T) {
	fixtures := loadEmptyReadFixtures(t, followedAnnouncementsGoldenDir, 5)
	// Positive control on the host walk: no color, and the walk's cases.
	colors := map[string]bool{}
	for _, fx := range fixtures {
		colors[fx.Domain] = true
	}
	if !colors[""] || !colors["green"] || !colors["blue"] || !colors["red"] {
		t.Fatalf("fixture colors %v, want none, green, blue and red", colors)
	}
	runEmptyReadGolden(t, fixtures, func(fx emptyReadFixture) []emptyReadViewer {
		return []emptyReadViewer{{"signed in", &auth.SessionUser{ID: fx.UserID, Username: "viewer"}}}
	})
}

// image.getContestCollectionDetails: a signed-in viewer, a moderator and the viewer's own image alike are
// answered Node's bytes when the image has no contest entry.
func TestContestDetailsGolden(t *testing.T) {
	runEmptyReadGolden(t, loadEmptyReadFixtures(t, contestDetailsGoldenDir, 3), func(fx emptyReadFixture) []emptyReadViewer {
		return []emptyReadViewer{
			{"signed in", &auth.SessionUser{ID: fx.UserID, Username: "viewer"}},
			{"moderator", &auth.SessionUser{ID: fx.UserID + 100, Username: "mod", IsModerator: true}},
		}
	})
}

// Off (the default), nothing is read: every request is `<route>-off`, proxied as it came.
func TestEmptyReadsOffHandBack(t *testing.T) {
	if s := (&Server{}); s.ServeFollowedAnnouncements || s.ServeContestDetails {
		t.Fatal("a serve switch is on in a zero Server")
	}
	for _, c := range []struct {
		dir, name, reason string
		off               func(*Server)
	}{
		{followedAnnouncementsGoldenDir, "none-green", "followed-announcements-off", func(s *Server) { s.ServeFollowedAnnouncements = false }},
		{contestDetailsGoldenDir, "no-entries", "contest-details-off", func(s *Server) { s.ServeContestDetails = false }},
	} {
		fx := emptyReadFixtureNamed(t, c.dir, c.name)
		freezeEmptyRead(t, fx)
		reg := prometheus.NewRegistry()
		flag := &stubUserFlag{on: true}
		s, up, db := emptyReadsServer(t, reg, fx, flag)
		c.off(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, emptyReadRequest(fx, fx.input(t, true), &auth.SessionUser{ID: fx.UserID}, nil))
		siteChromeHandedBack(t, c.reason, emptyReadEndpoint(fx.Procedure), reg, w, up, c.reason)
		if db.used != 0 || len(flag.asked()) != 0 {
			t.Errorf("%s: %d statements, %d flag reads; want none", c.reason, db.used, len(flag.asked()))
		}
	}
}

// The followed-announcements route's hand-backs, each from a servable request with one thing changed,
// before any statement; the unchanged request (the control) is served.
func TestFollowedAnnouncementsRouteHandsBack(t *testing.T) {
	fx := emptyReadFixtureNamed(t, followedAnnouncementsGoldenDir, "none-green")
	freezeEmptyRead(t, fx)
	viewer := &auth.SessionUser{ID: fx.UserID, Username: "viewer"}
	none := func(*Server, *http.Request, *stubUserFlag) {}
	setInput := func(in string) func(*Server, *http.Request, *stubUserFlag) {
		return func(_ *Server, r *http.Request, _ *stubUserFlag) { r.URL.RawQuery = "input=" + url.QueryEscape(in) }
	}
	for _, c := range []struct {
		name   string
		user   *auth.SessionUser
		mutate func(*Server, *http.Request, *stubUserFlag)
		reason string // "" = served
	}{
		{"control", viewer, none, ""},
		{"no input (the schema's default)", viewer, func(_ *Server, r *http.Request, _ *stubUserFlag) { r.URL.RawQuery = "" }, ""},
		{"a domain sent (overwritten by the host's)", viewer, setInput(`{"json":{"limit":20,"domain":"red","authed":true}}`), ""},
		{"limit 1", viewer, setInput(`{"json":{"limit":1}}`), ""},
		{"signed out", nil, none, ReasonFollowedAnnouncementsSignedOut},
		{"a banned session", &auth.SessionUser{ID: fx.UserID, Banned: true}, none, ReasonFollowedAnnouncementsBanned},
		{"an API key's user", &auth.SessionUser{ID: fx.UserID, APIKey: true}, none, ReasonFollowedAnnouncementsAPIKey},
		{"a moderator", &auth.SessionUser{ID: fx.UserID, IsModerator: true}, none, ReasonFollowedAnnouncementsModerator},
		{"the flag off", viewer, func(_ *Server, _ *http.Request, f *stubUserFlag) { f.on = false }, ReasonFollowedAnnouncementsFlagOff},
		{"the flag unreadable", viewer, func(_ *Server, _ *http.Request, f *stubUserFlag) { f.err = errors.New("flipt down") }, ReasonFollowedAnnouncementsFlagUnknown},
		{"no flag reader", viewer, func(s *Server, _ *http.Request, _ *stubUserFlag) { s.CreatorAnnouncementsReader = nil }, ReasonFollowedAnnouncementsFlagUnknown},
		{"a host with a port", viewer, func(_ *Server, r *http.Request, _ *stubUserFlag) { r.Host = "www.green.example:443" }, ReasonFollowedAnnouncementsHostPort},
		{"a POST", viewer, func(_ *Server, r *http.Request, _ *stubUserFlag) { r.Method = http.MethodPost }, "method"},
		{"an input that is not an envelope", viewer, setInput(`{"limit":20}`), "input-envelope"},
		{"limit 0", viewer, setInput(`{"json":{"limit":0}}`), "input-invalid"},
		{"limit 51", viewer, setInput(`{"json":{"limit":51}}`), "input-invalid"},
		{"a string limit", viewer, setInput(`{"json":{"limit":"20"}}`), "input-invalid"},
		{"a null limit", viewer, setInput(`{"json":{"limit":null}}`), "input-invalid"},
		{"a fractional limit", viewer, setInput(`{"json":{"limit":2.5}}`), followedannouncements.ReasonLimit},
		{"a cursor", viewer, setInput(`{"json":{"limit":20,"cursor":120}}`), followedannouncements.ReasonCursor},
		{"a null cursor", viewer, setInput(`{"json":{"limit":20,"cursor":null}}`), "input-invalid"},
		{"an unknown domain", viewer, setInput(`{"json":{"limit":20,"domain":"purple"}}`), "input-invalid"},
		{"an unknown key", viewer, setInput(`{"json":{"limit":20,"x":1}}`), "input-unknown-key"},
		{"the verified-crawler header", viewer, func(_ *Server, r *http.Request, _ *stubUserFlag) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
		{"an API key (none configured here)", nil, func(_ *Server, r *http.Request, _ *stubUserFlag) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
		{"unconfigured", viewer, func(s *Server, _ *http.Request, _ *stubUserFlag) { s.FollowedAnnouncements = nil }, "followed-announcements-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		flag := &stubUserFlag{on: true}
		s, up, db := emptyReadsServer(t, reg, fx, flag)
		r := emptyReadRequest(fx, fx.input(t, true), c.user, nil)
		c.mutate(s, r, flag)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody || db.used != 1 {
				t.Errorf("%s: code %d, proxied %d, statements %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls, db.used,
					endpointFallbackReasons(t, reg, EndpointFollowedAnnouncements))
			}
			if asked := flag.asked(); len(asked) != 1 || asked[0].entityID != "7001" {
				t.Errorf("%s: flag reads %v, want one for the viewer", c.name, asked)
			}
			continue
		}
		siteChromeHandedBack(t, c.name, EndpointFollowedAnnouncements, reg, w, up, c.reason)
		if db.used != 0 {
			t.Errorf("%s: %d statements sent for a hand-back", c.name, db.used)
		}
	}
}

// The contest-details route's hand-backs, each from a servable request with one thing changed, before
// any statement; the unchanged request (the control) is served.
func TestContestDetailsRouteHandsBack(t *testing.T) {
	fx := emptyReadFixtureNamed(t, contestDetailsGoldenDir, "no-entries")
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
		{"a moderator", &auth.SessionUser{ID: fx.UserID, IsModerator: true}, none, ""},
		{"signed out", nil, none, ReasonContestDetailsSignedOut},
		{"a banned session", &auth.SessionUser{ID: fx.UserID, Banned: true}, none, ReasonContestDetailsBanned},
		{"an API key's user", &auth.SessionUser{ID: fx.UserID, APIKey: true}, none, ReasonContestDetailsAPIKey},
		{"a POST", viewer, func(_ *Server, r *http.Request) { r.Method = http.MethodPost }, "method"},
		{"no input", viewer, func(_ *Server, r *http.Request) { r.URL.RawQuery = "" }, "input-invalid"},
		{"an input that is not an envelope", viewer, setInput(`{"id":9101}`), "input-envelope"},
		{"no id", viewer, setInput(`{"json":{}}`), "input-invalid"},
		{"a string id", viewer, setInput(`{"json":{"id":"9101"}}`), "input-invalid"},
		{"a null id", viewer, setInput(`{"json":{"id":null}}`), "input-invalid"},
		{"a fractional id", viewer, setInput(`{"json":{"id":1.5}}`), contestdetails.ReasonID},
		{"an id past int4", viewer, setInput(`{"json":{"id":2147483648}}`), contestdetails.ReasonID},
		{"an id below int4", viewer, setInput(`{"json":{"id":-2147483649}}`), contestdetails.ReasonID},
		{"an unknown key", viewer, setInput(`{"json":{"id":9101,"x":1}}`), "input-unknown-key"},
		{"the verified-crawler header", viewer, func(_ *Server, r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
		{"an API key (none configured here)", nil, func(_ *Server, r *http.Request) { r.Header.Set("Authorization", "Bearer abc") }, "bearer-token"},
		{"unconfigured", viewer, func(s *Server, _ *http.Request) { s.ContestDetails = nil }, "contest-details-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, up, db := emptyReadsServer(t, reg, fx, &stubUserFlag{on: true})
		r := emptyReadRequest(fx, fx.input(t, true), c.user, nil)
		c.mutate(s, r)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody || db.used != 1 {
				t.Errorf("%s: code %d, proxied %d, statements %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls, db.used,
					endpointFallbackReasons(t, reg, EndpointContestDetails))
			}
			continue
		}
		siteChromeHandedBack(t, c.name, EndpointContestDetails, reg, w, up, c.reason)
		if db.used != 0 {
			t.Errorf("%s: %d statements sent for a hand-back", c.name, db.used)
		}
	}
}

// A failed statement is handed back (Node's 500), never an answer.
func TestEmptyReadsReadFails(t *testing.T) {
	failing := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		return nil, errors.New("replica down")
	}}}}
	for _, c := range []struct {
		dir, name, reason string
		set               func(*Server)
	}{
		{followedAnnouncementsGoldenDir, "none-green", followedannouncements.ReasonRead, func(s *Server) { s.FollowedAnnouncements = failing }},
		{contestDetailsGoldenDir, "no-entries", contestdetails.ReasonRead, func(s *Server) { s.ContestDetails = failing }},
	} {
		fx := emptyReadFixtureNamed(t, c.dir, c.name)
		freezeEmptyRead(t, fx)
		reg := prometheus.NewRegistry()
		s, up, _ := emptyReadsServer(t, reg, fx, &stubUserFlag{on: true})
		c.set(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, emptyReadRequest(fx, fx.input(t, true), &auth.SessionUser{ID: fx.UserID}, nil))
		siteChromeHandedBack(t, c.reason, emptyReadEndpoint(fx.Procedure), reg, w, up, c.reason)
	}
}
