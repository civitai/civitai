package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// hiddenPrefsGolden is testdata/golden/hidden-prefs/cases.json (gen-hidden-prefs.mjs, the real
// getAllHiddenForUser over the same cache bytes), as this test reads it.
type hiddenPrefsGolden struct {
	Cases []hiddenPrefsCase `json:"cases"`
}

type hiddenPrefsCase struct {
	Name   string `json:"name"`
	Viewer *struct {
		ID          int  `json:"id"`
		IsModerator bool `json:"isModerator"`
	} `json:"viewer"`
	Compact bool `json:"compact"`
	Hash    struct {
		Key    string            `json:"key"`
		Fields map[string]string `json:"fields"`
	} `json:"hash"`
	ModeratedTags struct {
		Key    string `json:"key"`
		Packed string `json:"packed"`
	} `json:"moderatedTags"`
	SuperjsonBody string `json:"superjsonBody"`
}

// hiddenPrefsHandBacks are the golden cases Node answers and this port hands back, by reason.
var hiddenPrefsHandBacks = map[string]string{
	"compact":    ReasonHiddenPrefsCompact,
	"field-miss": hiddenprefs.ReasonFieldMiss,
}

func loadHiddenPrefsGolden(t *testing.T) []hiddenPrefsCase {
	t.Helper()
	b, err := os.ReadFile("../../testdata/golden/hidden-prefs/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var g hiddenPrefsGolden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	// Positive control: served cases signed out and in, a moderator, both hand-backs.
	served, signedOut, mod := 0, 0, 0
	for _, c := range g.Cases {
		if _, back := hiddenPrefsHandBacks[c.Name]; back {
			continue
		}
		served++
		if c.Viewer == nil {
			signedOut++
		} else if c.Viewer.IsModerator {
			mod++
		}
	}
	if served != 5 || signedOut != 1 || mod != 1 || len(g.Cases) != served+len(hiddenPrefsHandBacks) {
		t.Fatalf("%d cases, %d served (%d signed out, %d moderator); want 5 served, 1 signed out, 1 moderator and the %d hand-backs",
			len(g.Cases), served, signedOut, mod, len(hiddenPrefsHandBacks))
	}
	return g.Cases
}

// hiddenPrefsServer is a server with the SSR endpoint on over c's entries; the compact flag reads
// c.Compact.
func hiddenPrefsServer(t *testing.T, reg *prometheus.Registry, c hiddenPrefsCase) (*Server, *testkit.Redis, *stubUserFlag) {
	t.Helper()
	rdb := testkit.NewRedis()
	fields := map[string]string{}
	for f, b64 := range c.Hash.Fields {
		b, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			t.Fatal(err)
		}
		fields[f] = string(b)
	}
	rdb.SetHash(c.Hash.Key, fields)
	mod, err := base64.StdEncoding.DecodeString(c.ModeratedTags.Packed)
	if err != nil {
		t.Fatal(err)
	}
	rdb.SetString(c.ModeratedTags.Key, mod)
	flag := &stubUserFlag{on: c.Compact}
	s := &Server{
		Metrics:             NewMetrics(reg),
		Log:                 quietLog(),
		Fallback:            &proxyRecorder{},
		Resolver:            &auth.Resolver{},
		HiddenPrefs:         &hiddenprefs.Deps{Cache: rdb},
		HiddenPrefsServeSSR: true,
		HiddenPrefsCompact:  flag,
	}
	return s, rdb, flag
}

func (c hiddenPrefsCase) session() *auth.SessionUser {
	if c.Viewer == nil {
		return nil
	}
	return &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer", IsModerator: c.Viewer.IsModerator}
}

// postHiddenPrefsSSR posts the page prefetch's body (no input: the app writes an undefined input as
// an empty one) to the SSR serve endpoint on the internal mux, as user or signed out.
func postHiddenPrefsSSR(t *testing.T, s *Server, user *auth.SessionUser, input string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(ShadowRequest{Input: input, Headers: headers})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if user != nil {
		ctx = auth.WithResolved(ctx, user, nil)
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, SSRServePathPrefix+ProcedureHiddenPrefs, strings.NewReader(string(body)))
	InternalMux(s, http.NotFoundHandler(), false).ServeHTTP(w, r)
	return w
}

// The SSR serve endpoint answers a page's getHidden prefetch with exactly the superjson envelope of
// Node's answer, from the same hash and moderated-tags bytes: signed out (the civitai account's hash),
// signed in and as a moderator, a verified crawler's included. The flag is read with the entity and
// context Node's feature flags use. Nothing is proxied and nothing is written.
func TestHiddenPrefsSSRGolden(t *testing.T) {
	for _, c := range loadHiddenPrefsGolden(t) {
		if _, back := hiddenPrefsHandBacks[c.Name]; back {
			continue
		}
		t.Run(c.Name, func(t *testing.T) {
			for _, h := range []map[string]string{
				{"host": "civitai.example"},
				{"host": "civitai.example", "x-civitai-verified-bot": "googlebot"},
			} {
				reg := prometheus.NewRegistry()
				s, rdb, flag := hiddenPrefsServer(t, reg, c)
				before := homeBlockCacheState(rdb)
				w := postHiddenPrefsSSR(t, s, c.session(), "", h)
				if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
					t.Fatalf("headers %v: status %d served by %q (reason %q), want 200 go", h, w.Code,
						w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader))
				}
				if got, want := w.Body.String(), ssrEnvelope(t, c.SuperjsonBody); got != want {
					t.Errorf("headers %v body:\n got %s\nwant %s", h, got, want)
				}
				if after := homeBlockCacheState(rdb); after != before {
					t.Errorf("the cache changed:\n before %s\n after  %s", before, after)
				}
				asked := flag.asked()
				wantEntity := fliptuser.AnonymousEntityID
				if c.Viewer != nil {
					wantEntity = strconv.Itoa(c.Viewer.ID)
				}
				if len(asked) != 1 || asked[0].entityID != wantEntity {
					t.Errorf("flag asked %+v, want once for entity %q", asked, wantEntity)
				}
				if c.Viewer == nil && asked[0].ctx["isLoggedIn"] != "false" {
					t.Errorf("signed out, the flag context is %v, want the anonymous context", asked[0].ctx)
				}
				l := map[string]string{"feed_endpoint": EndpointHiddenPrefs, "mode": ModeSSR, "outcome": "served"}
				if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
					t.Errorf("requests%v = %v, want 1", l, v)
				}
			}
		})
	}
}

// The golden cases Node answers otherwise than this port are handed back by name as a 204 the page
// answers itself; with the switch off every case is `hidden-prefs-ssr-off` and nothing is read.
func TestHiddenPrefsSSRGoldenHandBacks(t *testing.T) {
	back := 0
	for _, c := range loadHiddenPrefsGolden(t) {
		reason, isBack := hiddenPrefsHandBacks[c.Name]
		for _, on := range []bool{false, true} {
			if on && !isBack {
				continue
			}
			want := reason
			if !on {
				want = "hidden-prefs-ssr-off"
			}
			reg := prometheus.NewRegistry()
			s, rdb, flag := hiddenPrefsServer(t, reg, c)
			s.HiddenPrefsServeSSR = on
			w := postHiddenPrefsSSR(t, s, c.session(), "", map[string]string{"host": "civitai.example"})
			if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode ||
				w.Header().Get(HandbackReasonHeader) != want {
				t.Errorf("%s (switch %v): %d served by %q reason %q, want 204 node %q", c.Name, on, w.Code,
					w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader), want)
			}
			if !on && (rdb.Calls != 0 || len(flag.asked()) != 0) {
				t.Errorf("%s: the switch is off but %d cache calls and %d flag reads were made", c.Name, rdb.Calls, len(flag.asked()))
			}
			if on {
				back++
			}
		}
	}
	if back != len(hiddenPrefsHandBacks) {
		t.Fatalf("%d hand-back cases on, want %d", back, len(hiddenPrefsHandBacks))
	}
}

// The other hand-backs, each by name, from the signed-in `full` case's entries with one thing changed.
func TestHiddenPrefsSSRHandBacks(t *testing.T) {
	var full hiddenPrefsCase
	for _, c := range loadHiddenPrefsGolden(t) {
		if c.Name == "full" {
			full = c
		}
	}
	cases := []struct {
		name   string
		input  string
		user   *auth.SessionUser
		mutate func(*Server, *testkit.Redis, *stubUserFlag)
		want   string
	}{
		{name: "an input", input: `{"json":{}}`, want: ReasonHiddenPrefsInput},
		{name: "banned", user: &auth.SessionUser{ID: 101, Banned: true}, want: "hidden-prefs-banned"},
		{name: "api key", user: &auth.SessionUser{ID: 101, APIKey: true}, want: "hidden-prefs-api-key"},
		{name: "no flag reader", mutate: func(s *Server, _ *testkit.Redis, _ *stubUserFlag) { s.HiddenPrefsCompact = nil },
			want: ReasonHiddenPrefsFlagUnknown},
		{name: "a failed flag read", mutate: func(_ *Server, _ *testkit.Redis, f *stubUserFlag) { f.err = errors.New("flipt down") },
			want: ReasonHiddenPrefsFlagUnknown},
		{name: "the flag on", mutate: func(_ *Server, _ *testkit.Redis, f *stubUserFlag) { f.on = true },
			want: ReasonHiddenPrefsCompact},
		{name: "no moderated tags", mutate: func(_ *Server, r *testkit.Redis, _ *stubUserFlag) { r.DelKey(full.ModeratedTags.Key) },
			want: hiddenprefs.ReasonModeratedMiss},
		{name: "no hash", mutate: func(_ *Server, r *testkit.Redis, _ *stubUserFlag) { r.DelKey(full.Hash.Key) },
			want: hiddenprefs.ReasonFieldMiss},
		{name: "a failed hash read", mutate: func(_ *Server, r *testkit.Redis, _ *stubUserFlag) {
			r.KeyErr = func(k string) error {
				if k == full.Hash.Key {
					return errors.New("shard down")
				}
				return nil
			}
		}, want: hiddenprefs.ReasonHashFailed},
		{name: "a field that is not a list", mutate: func(_ *Server, r *testkit.Redis, _ *stubUserFlag) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldHiddenModels] = "\x07" // msgpack 7
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonShape},
		{name: "a user entry that is not an object", mutate: func(_ *Server, r *testkit.Redis, _ *stubUserFlag) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldHiddenUsers] = "\x91\x07" // msgpack [7]
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonShape},
		{name: "a field that does not unpack", mutate: func(_ *Server, r *testkit.Redis, _ *stubUserFlag) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldHiddenTags] = "\xc1"
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonFieldMiss},
		{name: "a null field", mutate: func(_ *Server, r *testkit.Redis, _ *stubUserFlag) {
			h := r.Hash(full.Hash.Key)
			h[hiddenprefs.FieldBlockedUsers] = "\xc0"
			r.SetHash(full.Hash.Key, h)
		}, want: hiddenprefs.ReasonFieldMiss},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, rdb, flag := hiddenPrefsServer(t, reg, full)
			if tc.mutate != nil {
				tc.mutate(s, rdb, flag)
			}
			user := tc.user
			if user == nil {
				user = full.session()
			}
			w := postHiddenPrefsSSR(t, s, user, tc.input, map[string]string{"host": "civitai.example"})
			if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != tc.want {
				t.Fatalf("%d reason %q, want 204 %q", w.Code, w.Header().Get(HandbackReasonHeader), tc.want)
			}
		})
	}
}
