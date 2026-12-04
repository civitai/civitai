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
	Name   string `json:"name"`
	Input  string `json:"input"`
	Viewer struct {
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

// userCreatorHandBacks are the golden cases Node answers and this port hands back, by reason.
var userCreatorHandBacks = map[string]string{
	"moderator": ReasonUserCreatorModerator,
	"username":  usercreator.ReasonUsername,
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
	// Positive control: the file holds the served cases (entries among them), the system user's null
	// and both hand-backs.
	served, withEntry, null := 0, 0, 0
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
			viewer := &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer"}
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
		viewer := &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer", IsModerator: c.Viewer.IsModerator}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, userCreatorRequest(c.Input, viewer, nil))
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
