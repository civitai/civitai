package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/usercreator"
)

// userCreatorGolden is testdata/golden/user-creator/cases.json (gen-user-creator.mjs, the real
// getUserCreatorHandler over the entry its own lookup wrote; re-run in the app's tests by
// src/server/__tests__/feed-go-user-creator.test.ts), as this test reads it.
type userCreatorGolden struct {
	// Cache is the options the real createUserCreatorCache passes; CachedAt the `cachedAt` every fill
	// wrote; Statements the statements every case sent (a query names one by index).
	Cache struct {
		Key                  string `json:"key"`
		IDKey                string `json:"idKey"`
		TTL                  int    `json:"ttl"`
		StaleWhileRevalidate bool   `json:"staleWhileRevalidate"`
		CacheNotFound        bool   `json:"cacheNotFound"`
		FillIfAbsent         bool   `json:"fillIfAbsent"`
	} `json:"cache"`
	CachedAt   string            `json:"cachedAt"`
	Statements []string          `json:"statements"`
	Cases      []userCreatorCase `json:"cases"`
}

// userCreatorQuery is one statement a run sent: its index in Statements, its parameters and the rows
// the case answered it with (JSON with `{ $date }` markers, columns in the row's order).
type userCreatorQuery struct {
	Statement  int               `json:"statement"`
	Parameters json.RawMessage   `json:"parameters"`
	Rows       []json.RawMessage `json:"rows"`
}

type userCreatorCase struct {
	Name  string `json:"name"`
	Input string `json:"input"`
	// Viewer is nil for a signed-out page prefetch (the SSR serve endpoint's case, DESIGN.md §26.5).
	Viewer *struct {
		ID          int  `json:"id"`
		IsModerator bool `json:"isModerator"`
	} `json:"viewer"`
	Entry *struct {
		Key    string `json:"key"`
		Packed string `json:"packed"`
	} `json:"entry"`
	// Fill is the run on an empty cache: the statements sent, the entry written (Packed, base64; empty
	// when none) and the answer (or Error).
	Fill struct {
		Queries       []userCreatorQuery `json:"queries"`
		Packed        string             `json:"packed"`
		Error         string             `json:"error"`
		SuperjsonBody string             `json:"superjsonBody"`
		DevalueBody   string             `json:"devalueBody"`
	} `json:"fill"`
	// Hit is the run on the entry the fill wrote (a username lookup reads the database again).
	Hit struct {
		Queries []userCreatorQuery `json:"queries"`
	} `json:"hit"`
	Error         string `json:"error"`
	SuperjsonBody string `json:"superjsonBody"`
	DevalueBody   string `json:"devalueBody"`
}

// isUsername reports whether c's input names a username (getUserCreator's uncached lookup).
func (c userCreatorCase) isUsername() bool { return strings.Contains(c.Input, `"username"`) }

// userCreatorHandBack is the reason the public route hands c back with the fill switches as given, or
// "" when it serves c: a moderator, a signed-out request, a username lookup with its switch off, an id
// lookup with no entry while the fill is off (the `deleted` case's), a creator not found.
func userCreatorHandBack(c userCreatorCase, fill, username, ssr bool) string {
	switch {
	case c.Viewer != nil && c.Viewer.IsModerator:
		return ReasonUserCreatorModerator
	case c.Viewer == nil && !ssr:
		return ReasonUserCreatorSignedOut
	case c.isUsername() && !username:
		return usercreator.ReasonUsername
	case c.isUsername() && c.Error != "":
		return usercreator.ReasonFillNotFound
	case !c.isUsername() && c.Entry == nil && c.SuperjsonBody != `{"result":{"data":{"json":null}}}`:
		if !fill {
			return usercreator.ReasonCacheMiss
		}
		return usercreator.ReasonFillNotFound
	}
	return ""
}

// sessionOf is c's viewer as a resolved session, or nil signed out.
func (c userCreatorCase) sessionOf() *auth.SessionUser {
	if c.Viewer == nil {
		return nil
	}
	return &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer", IsModerator: c.Viewer.IsModerator}
}

func loadUserCreatorGolden(t *testing.T) []userCreatorCase {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/user-creator/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var g userCreatorGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	// Positive control: the file holds the cases each test needs: entries the route serves, misses the
	// fill writes (packed), the system user's null by id and by name, a signed-out page prefetch, a
	// moderator, username lookups (one with an id, one not found) and a deleted creator.
	var entries, packed, nulls, signedOut, moderators, usernames, notFound int
	for _, c := range g.Cases {
		if c.Entry != nil && userCreatorHandBack(c, false, false, false) == "" {
			entries++
		}
		if c.Fill.Packed != "" {
			packed++
		}
		if c.SuperjsonBody == `{"result":{"data":{"json":null}}}` {
			nulls++
		}
		if c.Viewer == nil {
			signedOut++
		}
		if c.Viewer != nil && c.Viewer.IsModerator {
			moderators++
		}
		if c.isUsername() {
			usernames++
		}
		if c.Error == "NOT_FOUND" && c.Fill.Error == "NOT_FOUND" {
			notFound++
		}
	}
	if entries < 15 || packed < 17 || nulls != 2 || signedOut != 1 || moderators != 1 || usernames != 4 || notFound != 2 {
		t.Fatalf("%d cases: %d served from an entry, %d packed fills, %d nulls, %d signed out, %d moderators, %d usernames, %d not found;"+
			" want >= 15, >= 17, 2, 1, 1, 4, 2", len(g.Cases), entries, packed, nulls, signedOut, moderators, usernames, notFound)
	}
	return g.Cases
}

// loadUserCreatorGoldenFile is the whole golden file (statements, cache options).
func loadUserCreatorGoldenFile(t *testing.T) userCreatorGolden {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/user-creator/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var g userCreatorGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	loadUserCreatorGolden(t) // its positive control
	return g
}

// userCreatorServer is a server with the route on over c's entry.
func userCreatorServer(t *testing.T, reg *prometheus.Registry, c userCreatorCase) (*Server, *testkit.Redis, *proxyRecorder) {
	t.Helper()
	rdb := testkit.NewRedis()
	if c.Entry != nil {
		b, err := base64.StdEncoding.DecodeString(c.Entry.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(c.Entry.Key, b)
	}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:          NewMetrics(reg),
		Log:              quietLog(),
		AllowedOrigins:   allowed,
		Fallback:         up,
		Resolver:         &auth.Resolver{},
		ServeUserCreator: true,
		WriteDevalue:     true,
		UserCreator:      &usercreator.Deps{Cache: rdb},
	}
	return s, rdb, up
}

// userCreatorRequest is a browser's GET of the procedure with input, signed in as user when set.
func userCreatorRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureUserCreator+"?input="+url.QueryEscape(input), nil)
	r.Header.Set("Origin", "https://site.example")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if user != nil {
		r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
	}
	return r
}

// The public route answers what Node answers, byte for byte, from the entry Node's own lookup wrote:
// superjson for a client that does not read devalue, devalue for a signed-in web client. The answer is
// never edge-cacheable here (no tagged-URL record is written), and the entry is never written.
func TestUserCreatorGolden(t *testing.T) {
	for _, c := range loadUserCreatorGolden(t) {
		if userCreatorHandBack(c, false, false, false) != "" {
			continue
		}
		t.Run(c.Name, func(t *testing.T) {
			viewer := c.sessionOf()
			for _, f := range []struct {
				name    string
				headers map[string]string
				want    string
			}{
				{"superjson", nil, c.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, c.DevalueBody},
			} {
				reg := prometheus.NewRegistry()
				s, rdb, up := userCreatorServer(t, reg, c)
				before := homeBlockCacheState(rdb)
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, viewer, f.headers))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: status %d (served by %q, reasons %v), want 200", f.name, w.Code,
						w.Header().Get(ServedByHeader), fallbackReasonsOf(t, reg, EndpointUserCreator))
				}
				body, _ := io.ReadAll(w.Body)
				if string(body) != f.want {
					t.Errorf("%s body:\n got %s\nwant %s", f.name, body, f.want)
				}
				if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
					t.Errorf("%s: Cache-Control %q, want the private %q", f.name, cc, apipolicy.PrivateCacheControl())
				}
				if w.Header().Get("Cache-Tag") != "" {
					t.Errorf("%s: Cache-Tag %q, want none", f.name, w.Header().Get("Cache-Tag"))
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
					t.Errorf("%s: served by %q, proxied %d times; want go and 0", f.name, w.Header().Get(ServedByHeader), up.calls)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("%s: the cache changed:\n before %s\n after  %s", f.name, before, after)
				}
				l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": "serve", "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("%s: requests%v = %v, want 1", f.name, l, v)
				}
			}
		})
	}
}

// The golden cases Node answers differently for this viewer or from the database are handed back, by
// name, and proxied as they came.
func TestUserCreatorGoldenHandBacks(t *testing.T) {
	seen := 0
	for _, c := range loadUserCreatorGolden(t) {
		reason := userCreatorHandBack(c, false, false, false)
		if reason == "" {
			continue
		}
		seen++
		reg := prometheus.NewRegistry()
		s, _, up := userCreatorServer(t, reg, c)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, c.sessionOf(), nil))
		if up.calls != 1 {
			t.Errorf("%s: proxied %d times, want 1", c.Name, up.calls)
		}
		l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": "serve", "reason": reason}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 {
			t.Errorf("%s: fallback%v = %v (reasons %v), want 1", c.Name, l, v, fallbackReasonsOf(t, reg, EndpointUserCreator))
		}
	}
	// moderator, signed-out, the four username lookups, deleted.
	if seen != 7 {
		t.Fatalf("%d hand-back cases in the golden, want 7", seen)
	}
}

// postUserCreatorSSR posts c's input to the SSR serve endpoint on the internal mux as the Node app's
// page prefetch does (the shadow-shaped body), signed in as c's viewer or signed out.
func postUserCreatorSSR(t *testing.T, s *Server, c userCreatorCase, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(ShadowRequest{Input: c.Input, Headers: headers})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if v := c.sessionOf(); v != nil {
		ctx = auth.WithResolved(ctx, v, nil)
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, SSRServePathPrefix+ProcedureUserCreator, strings.NewReader(string(body)))
	InternalMux(s, http.NotFoundHandler(), false).ServeHTTP(w, r)
	return w
}

// ssrEnvelope is the superjson envelope inside a golden tRPC body (`{"result":{"data":<envelope>}}`),
// byte for byte: what the SSR serve endpoint answers.
func ssrEnvelope(t *testing.T, trpcBody string) string {
	t.Helper()
	var b struct {
		Result struct {
			Data json.RawMessage `json:"data"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(trpcBody), &b); err != nil || len(b.Result.Data) == 0 {
		t.Fatalf("golden body %q: %v", trpcBody, err)
	}
	return string(b.Result.Data)
}

// The SSR serve endpoint (FEED_GO_USER_CREATOR_SERVE_SSR on) answers a page's user.getCreator prefetch
// with exactly the superjson envelope of Node's answer, from the entry Node's own lookup wrote: for a
// signed-in viewer who is not a moderator, and for a signed-out page (Node's answer to it is the same
// entry with the same mask), a verified crawler's included. It never proxies, never writes the entry,
// and counts under mode ssr.
func TestUserCreatorSSRGolden(t *testing.T) {
	seen := 0
	cases := loadUserCreatorGolden(t)
	for _, c := range cases {
		if userCreatorHandBack(c, false, false, true) != "" {
			continue
		}
		seen++
		t.Run(c.Name, func(t *testing.T) {
			for _, h := range []map[string]string{
				{"host": "civitai.example"},
				{"host": "civitai.example", "x-civitai-verified-bot": "googlebot"},
			} {
				reg := prometheus.NewRegistry()
				s, rdb, up := userCreatorServer(t, reg, c)
				s.UserCreatorServeSSR = true
				s.ServeUserCreator = false // the public route's switch is not this endpoint's
				before := homeBlockCacheState(rdb)
				w := postUserCreatorSSR(t, s, c, h)
				if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
					t.Fatalf("headers %v: status %d served by %q (reason %q), want 200 go", h, w.Code,
						w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader))
				}
				if got, want := w.Body.String(), ssrEnvelope(t, c.SuperjsonBody); got != want {
					t.Errorf("headers %v body:\n got %s\nwant %s", h, got, want)
				}
				if up.calls != 0 {
					t.Errorf("proxied %d times, want 0", up.calls)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("the cache changed:\n before %s\n after  %s", before, after)
				}
				l := map[string]string{"feed_endpoint": EndpointUserCreator, "mode": ModeSSR, "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("requests%v = %v, want 1", l, v)
				}
			}
		})
	}
	// Positive control: the signed-out case is among those served (the reason this endpoint exists):
	// every case but the moderator, the four username lookups and the deleted creator.
	if seen != len(cases)-6 {
		t.Fatalf("%d cases served on the SSR endpoint, want %d", seen, len(cases)-6)
	}
}

// The SSR serve endpoint hands back, by name and as a 204 the page answers itself: every case while
// FEED_GO_USER_CREATOR_SERVE_SSR is off (nothing read), and the moderator and username cases while on.
func TestUserCreatorSSRGoldenHandBacks(t *testing.T) {
	back := 0
	for _, c := range loadUserCreatorGolden(t) {
		reason := userCreatorHandBack(c, false, false, true)
		isBack := reason != ""
		for _, on := range []bool{false, true} {
			if on && !isBack {
				continue
			}
			want := reason
			if !on {
				want = "user-creator-ssr-off"
			}
			reg := prometheus.NewRegistry()
			s, rdb, up := userCreatorServer(t, reg, c)
			s.UserCreatorServeSSR = on
			s.ServeUserCreator = true // the public route's switch does not open this endpoint
			w := postUserCreatorSSR(t, s, c, map[string]string{"host": "civitai.example"})
			if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode ||
				w.Header().Get(HandbackReasonHeader) != want {
				t.Errorf("%s (switch %v): %d served by %q reason %q, want 204 node %q", c.Name, on, w.Code,
					w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader), want)
			}
			if up.calls != 0 {
				t.Errorf("%s (switch %v): proxied %d times, want 0", c.Name, on, up.calls)
			}
			if !on && rdb.Calls != 0 {
				t.Errorf("%s: the switch is off but the cache was read (%d calls)", c.Name, rdb.Calls)
			}
			if on {
				back++
			}
		}
	}
	if back != 6 {
		t.Fatalf("%d hand-back cases on, want 6", back)
	}
}
