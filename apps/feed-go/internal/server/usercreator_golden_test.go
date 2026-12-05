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
	Cases []userCreatorCase `json:"cases"`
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
	Error         string `json:"error"`
	SuperjsonBody string `json:"superjsonBody"`
	DevalueBody   string `json:"devalueBody"`
}

// userCreatorHandBacks are the golden cases Node answers and the public route hands back, by reason.
var userCreatorHandBacks = map[string]string{
	"moderator":  ReasonUserCreatorModerator,
	"username":   usercreator.ReasonUsername,
	"signed-out": ReasonUserCreatorSignedOut,
}

// userCreatorSSRHandBacks are the golden cases the SSR serve endpoint hands back, by reason: the
// public route's but the signed-out page prefetch, which it serves.
var userCreatorSSRHandBacks = map[string]string{
	"moderator": ReasonUserCreatorModerator,
	"username":  usercreator.ReasonUsername,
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
	// Positive control: the file holds the served cases (entries among them), the system user's null,
	// the hand-backs and a signed-out case.
	served, withEntry, null, signedOut := 0, 0, 0, 0
	for _, c := range g.Cases {
		if c.Viewer == nil {
			signedOut++
		}
	}
	if signedOut != 1 {
		t.Fatalf("%d signed-out cases, want 1", signedOut)
	}
	for _, c := range g.Cases {
		if _, back := userCreatorHandBacks[c.Name]; back || c.Error != "" {
			continue
		}
		served++
		if c.Entry != nil {
			withEntry++
		}
		if c.SuperjsonBody == `{"result":{"data":{"json":null}}}` {
			null++
		}
	}
	if served < 6 || withEntry < 5 || null != 1 || len(g.Cases) != served+len(userCreatorHandBacks) {
		t.Fatalf("%d cases, %d served (%d from an entry, %d null); want at least 6 served, 5 from an entry, 1 null, and the %d hand-backs",
			len(g.Cases), served, withEntry, null, len(userCreatorHandBacks))
	}
	return g.Cases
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
		if _, back := userCreatorHandBacks[c.Name]; back {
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
		reason, back := userCreatorHandBacks[c.Name]
		if !back {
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
	if seen != len(userCreatorHandBacks) {
		t.Fatalf("%d hand-back cases in the golden, want %d", seen, len(userCreatorHandBacks))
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
	for _, c := range loadUserCreatorGolden(t) {
		if _, back := userCreatorSSRHandBacks[c.Name]; back {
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
	// Positive control: the signed-out case is among those served (the reason this endpoint exists).
	if seen != 8 {
		t.Fatalf("%d cases served on the SSR endpoint, want 8 (the 7 signed-in non-moderator cases and the signed-out one)", seen)
	}
}

// The SSR serve endpoint hands back, by name and as a 204 the page answers itself: every case while
// FEED_GO_USER_CREATOR_SERVE_SSR is off (nothing read), and the moderator and username cases while on.
func TestUserCreatorSSRGoldenHandBacks(t *testing.T) {
	back := 0
	for _, c := range loadUserCreatorGolden(t) {
		reason, isBack := userCreatorSSRHandBacks[c.Name]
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
	if back != len(userCreatorSSRHandBacks) {
		t.Fatalf("%d hand-back cases on, want %d", back, len(userCreatorSSRHandBacks))
	}
}
