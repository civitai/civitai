package server

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/stickercosmetics"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// stickerCosmeticsGoldenDir holds Node's answers to cosmetic.getSticker and the cache entries it reads,
// written by testdata/golden/gen-sticker-cosmetics.mjs and checked against the running service by
// src/server/services/__tests__/sticker-cosmetics.feed-go-golden.test.ts.
const stickerCosmeticsGoldenDir = "../../testdata/golden/sticker-cosmetics"

// stickerCosmeticsNow is an hour after the fixtures' cachedAt, inside the entries' one-day TTL.
var stickerCosmeticsNow = time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)

type stickerCosmeticsFixture struct {
	Name    string `json:"name"`
	Request struct {
		Input string `json:"input"`
	} `json:"request"`
	Redis map[string]struct {
		Packed string `json:"packed"`
	} `json:"redis"`
	Expect struct {
		SuperjsonBody string `json:"superjsonBody"`
		DevalueBody   string `json:"devalueBody"`
	} `json:"expect"`
}

func loadStickerCosmeticsFixtures(t *testing.T) []stickerCosmeticsFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(stickerCosmeticsGoldenDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]stickerCosmeticsFixture, 0, len(paths))
	entries := 0
	for _, p := range paths {
		b, err := os.ReadFile(p) //nolint:gosec // G304: a fixture of this package's testdata
		if err != nil {
			t.Fatal(err)
		}
		var fx stickerCosmeticsFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		entries += len(fx.Redis)
		out = append(out, fx)
	}
	// Positive control: the glob found the fixtures and their entries.
	if len(out) < 6 || entries < 15 {
		t.Fatalf("%d sticker-cosmetics fixtures, %d entries; want at least 6 and 15", len(out), entries)
	}
	return out
}

func stickerCosmeticsFixtureNamed(t *testing.T, name string) stickerCosmeticsFixture {
	t.Helper()
	for _, fx := range loadStickerCosmeticsFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no sticker-cosmetics fixture %q", name)
	return stickerCosmeticsFixture{}
}

// stickerCosmeticsServer is a server with the route on over the fixture's cache entries, with the clock
// at stickerCosmeticsNow until the test ends.
func stickerCosmeticsServer(t *testing.T, reg *prometheus.Registry, fx stickerCosmeticsFixture) (*Server, *testkit.Redis, *proxyRecorder) {
	t.Helper()
	clock.Freeze(stickerCosmeticsNow)
	t.Cleanup(clock.Reset)
	rdb := testkit.NewRedis()
	for k, v := range fx.Redis {
		b, err := base64.StdEncoding.DecodeString(v.Packed)
		if err != nil {
			t.Fatal(err)
		}
		rdb.SetString(k, b)
	}
	up := &proxyRecorder{}
	s := &Server{
		Metrics:               NewMetrics(reg),
		Log:                   quietLog(),
		AllowedOrigins:        allowed,
		Fallback:              up,
		Resolver:              &auth.Resolver{},
		ServeStickerCosmetics: true,
		WriteDevalue:          true,
		StickerCosmetics:      &stickercosmetics.Deps{Cache: &hydrate.PackedReader{Redis: rdb}},
	}
	return s, rdb, up
}

func stickerCosmeticsRequest(input string, user *auth.SessionUser, headers map[string]string) *http.Request {
	r := siteChromeRequest(ProcedureStickerCosmetics, input, user, headers)
	return r
}

// The public route answers what Node answers, byte for byte, for a viewer and a moderator: superjson,
// and devalue for a web client that reads it, with the private Cache-Control a session's answer carries.
// Nothing is proxied, the cache is never written, and it is read in one round trip.
func TestStickerCosmeticsGolden(t *testing.T) {
	for _, fx := range loadStickerCosmeticsFixtures(t) {
		t.Run(fx.Name, func(t *testing.T) {
			for _, f := range []struct {
				name    string
				headers map[string]string
				want    string
			}{
				{"superjson", nil, fx.Expect.SuperjsonBody},
				{"devalue", map[string]string{"x-client": "web", "x-client-version": "5.1.0"}, fx.Expect.DevalueBody},
			} {
				for _, user := range []*auth.SessionUser{{ID: 7001, Username: "viewer"}, {ID: 7002, Username: "mod", IsModerator: true}} {
					reg := prometheus.NewRegistry()
					s, rdb, up := stickerCosmeticsServer(t, reg, fx)
					before := homeBlockCacheState(rdb)
					w := httptest.NewRecorder()
					PublicMux(s).ServeHTTP(w, stickerCosmeticsRequest(fx.Request.Input, user, f.headers))
					if w.Code != http.StatusOK {
						t.Fatalf("%s %s: status %d (reasons %v), want 200", f.name, user.Username, w.Code,
							endpointFallbackReasons(t, reg, EndpointStickerCosmetics))
					}
					body, _ := io.ReadAll(w.Body)
					if string(body) != f.want {
						t.Errorf("%s %s body:\n got %s\nwant %s", f.name, user.Username, body, f.want)
					}
					if cc := w.Header().Get("Cache-Control"); cc != apipolicy.PrivateCacheControl() {
						t.Errorf("%s: Cache-Control %q, want the private one", f.name, cc)
					}
					if w.Header().Get(ServedByHeader) != ServedByGo || up.calls != 0 {
						t.Errorf("%s: served by %q, proxied %d", f.name, w.Header().Get(ServedByHeader), up.calls)
					}
					if after := homeBlockCacheState(rdb); after != before {
						t.Errorf("%s: the cache changed", f.name)
					}
					if rdb.Calls != 1 {
						t.Errorf("%s: %d cache round trips, want 1", f.name, rdb.Calls)
					}
				}
			}
		})
	}
}

// packCosmetic is a cosmetic cache entry as msgpack (the Go oracle encoder; ordered maps are not
// needed: the answer reads members by name).
func packCosmetic(t *testing.T, v map[string]any) []byte {
	t.Helper()
	b, err := msgpack.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The route's hand-backs, each from the one-sticker fixture's servable request with one thing changed.
func TestStickerCosmeticsHandsBack(t *testing.T) {
	fx := stickerCosmeticsFixtureNamed(t, "one-sticker")
	viewer := &auth.SessionUser{ID: 7001, Username: "viewer"}
	in := func(s string) func(*Server, *testkit.Redis, *http.Request) {
		return func(_ *Server, _ *testkit.Redis, r *http.Request) { r.URL.RawQuery = "input=" + url.QueryEscape(s) }
	}
	const key = "packed:caches:cosmetics2:11"
	set := func(v map[string]any) func(*Server, *testkit.Redis, *http.Request) {
		return func(_ *Server, rdb *testkit.Redis, _ *http.Request) { rdb.SetString(key, packCosmetic(t, v)) }
	}
	sticker := func(data map[string]any) map[string]any {
		return map[string]any{"id": 11, "name": "n", "type": "Sticker", "data": data, "cachedAt": nil}
	}
	cases := []struct {
		name   string
		user   *auth.SessionUser
		mutate func(*Server, *testkit.Redis, *http.Request)
		reason string // "" = served with the fixture's answer
	}{
		{"control", viewer, func(*Server, *testkit.Redis, *http.Request) {}, ""},
		{"signed out", nil, func(*Server, *testkit.Redis, *http.Request) {}, ReasonStickerCosmeticsSignedOut},
		{"banned", &auth.SessionUser{ID: 7003, Banned: true}, func(*Server, *testkit.Redis, *http.Request) {}, ReasonStickerCosmeticsBanned},
		{"API key's user", &auth.SessionUser{ID: 7004, APIKey: true}, func(*Server, *testkit.Redis, *http.Request) {}, ReasonStickerCosmeticsAPIKey},
		{"unconfigured", viewer, func(s *Server, _ *testkit.Redis, _ *http.Request) { s.StickerCosmetics = nil }, "sticker-cosmetics-unconfigured"},
		{"a POST", viewer, func(_ *Server, _ *testkit.Redis, r *http.Request) { r.Method = http.MethodPost }, "method"},
		{"no ids", viewer, in(`{"json":{}}`), "input-invalid"},
		{"empty ids", viewer, in(`{"json":{"ids":[]}}`), "input-invalid"},
		{"a fractional id", viewer, in(`{"json":{"ids":[1.5]}}`), "input-invalid"},
		{"a zero id", viewer, in(`{"json":{"ids":[0]}}`), "input-invalid"},
		{"an unknown key", viewer, in(`{"json":{"ids":[11],"limit":2}}`), "input-unknown-key"},
		{"an id past int4", viewer, in(`{"json":{"ids":[2147483648]}}`), stickercosmetics.ReasonID},
		{"an id the cache does not answer", viewer, in(`{"json":{"ids":[11,999]}}`), stickercosmetics.ReasonMiss},
		{"a debounce marker", viewer, set(map[string]any{"id": 11, "debounce": true}), stickercosmetics.ReasonMiss},
		{"an entry past the day's TTL", viewer, set(map[string]any{"id": 11, "type": "Sticker", "data": map[string]any{"slug": "s", "url": "u"},
			"cachedAt": stickerCosmeticsNow.Add(-25 * time.Hour)}), stickercosmetics.ReasonMiss},
		{"an entry under another id", viewer, set(map[string]any{"id": 12, "type": "Sticker", "data": map[string]any{}}), stickercosmetics.ReasonCacheID},
		{"a slug that is a number", viewer, set(sticker(map[string]any{"slug": 5, "url": "u"})), stickercosmetics.ReasonValue},
		{"animated that is a string", viewer, set(sticker(map[string]any{"slug": "s", "url": "u", "animated": "yes"})), stickercosmetics.ReasonValue},
		{"an anchor at negative zero", viewer, set(sticker(map[string]any{"slug": "s", "url": "u", "anchor": map[string]any{"x": negZero(), "y": 0.25}})), stickercosmetics.ReasonValue},
		{"the verified-crawler header", viewer, func(_ *Server, _ *testkit.Redis, r *http.Request) { r.Header.Set(verifiedBotHeader, "googlebot") }, "verified-bot"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, rdb, up := stickerCosmeticsServer(t, reg, fx)
		r := stickerCosmeticsRequest(fx.Request.Input, c.user, nil)
		c.mutate(s, rdb, r)
		before := homeBlockCacheState(rdb)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if c.reason == "" {
			if w.Code != http.StatusOK || up.calls != 0 || w.Body.String() != fx.Expect.SuperjsonBody {
				t.Errorf("%s: code %d, proxied %d, reasons %v; want Node's answer served here", c.name, w.Code, up.calls,
					endpointFallbackReasons(t, reg, EndpointStickerCosmetics))
			}
			continue
		}
		if w.Code != http.StatusTeapot || up.calls != 1 {
			t.Errorf("%s: code %d, proxied %d; want handed back once", c.name, w.Code, up.calls)
		}
		if got := endpointFallbackReasons(t, reg, EndpointStickerCosmetics); !slices.Equal(got, []string{c.reason}) {
			t.Errorf("%s: reasons %v, want [%s]", c.name, got, c.reason)
		}
		if after := homeBlockCacheState(rdb); after != before {
			t.Errorf("%s: the cache changed", c.name)
		}
	}
}

func negZero() float64 {
	z := 0.0
	return -z
}
