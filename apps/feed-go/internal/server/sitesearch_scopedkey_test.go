package server

import (
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_SEARCH_SERVE_SCOPED_KEY: a key the principal cache holds that is not a full-scope personal key
// (`bearer-scoped-key`: a scoped `User` key, a `System` key, a `User` key holding Full plus another bit)
// on `POST /api/search/[...path]`. Node (src/pages/api/search/[...path].ts) is
// MixedAuthEndpoint(handler, ['POST']) with no `scope`:
//
//   - getSessionFromBearerToken stands the key for its user (getBearerTokenUser), or for no one (a banned
//     user's key, a client-credentials key);
//   - getApiAuthSession -> applySessionScope with `scope` undefined (session-scope.ts): the key must hold
//     every TokenScope.Full bit. Under REST_SCOPE_ENFORCE=off nothing is checked; under `report` a short
//     key is only logged; under `enforce` a short key's session is null and, `insufficient` defaulting
//     to 'anonymous' (api-auth-session.ts), the search runs SIGNED OUT: never refused. A key holding Full
//     has a moderator's flag withheld there (withholdsModerator: it is no full-scope personal key; the
//     one exception, the system user -1 on its own keys, never reaches this: readPrincipal refuses a
//     userId below 1);
//   - the handler: rate window `user?.id`; the features and browsing level read the session user as
//     resolved (a moderator under off / report keeps the real flag there); restModeratorViewer withholds
//     the moderator flag and restOwnerOrModeratorViewer reads no one (rest-viewer.ts), so the viewer has
//     no id and is no moderator.
//
// No write is made but the hourly lastUsedAt update every key read makes (FEED_GO_BEARER_LAST_USED_WRITE).
//
// Red before the change: every such key was the `bearer-scoped-key` hand-back.

// Scope values of the cached keys below, as literals.
const (
	scopedMediaRead = 32               // MediaRead alone
	scopedReadOnly  = 10701093         // TokenScopePresets.ReadOnly
	scopedFull      = 33554431         // TokenScope.Full
	scopedFullPlus  = 33554431 | 1<<26 // Full plus a bit above it
)

// searchScopedResolver is a Resolver with API keys on over an in-memory cache holding, for user 42
// (`viewer-a`), user 43 (banned) and user 44 (a moderator), the keys named below; every key was used a
// minute ago (no lastUsedAt write due) but `s-due`, used two hours ago.
func searchScopedResolver(t *testing.T) *auth.Resolver {
	t.Helper()
	cache := testkit.NewRedis()
	now := time.Now()
	put := func(key string, v any) {
		b, err := msgpack.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		cache.SetString(key, b)
	}
	key := func(name, typ string, id, userID, scope int, lastUsed time.Time) {
		sum := sha512.Sum512([]byte(name + searchKeySecret))
		put(auth.APIKeyPrincipalKey+":"+hex.EncodeToString(sum[:]), map[string]any{"apiKey": map[string]any{
			"id": id, "userId": userID, "tokenScope": scope, "tokenScopeWide": scope, "lastUsedAt": lastUsed,
			"buzzLimit": nil, "clientId": nil, "type": typ, "expiresAt": nil,
		}})
	}
	recent := now.Add(-time.Minute)
	key("s-media", "User", 101, 42, scopedMediaRead, recent)
	key("s-readonly", "User", 102, 42, scopedReadOnly, recent)
	key("s-system", "System", 103, 42, scopedFull, recent)
	key("s-fullplus", "User", 104, 42, scopedFullPlus, recent)
	key("s-full", "User", 105, 42, scopedFull, recent) // a full-scope personal key: never scoped
	key("s-mod-media", "User", 106, 44, scopedMediaRead, recent)
	key("s-mod-system", "System", 107, 44, scopedFull, recent)
	key("s-mod-fullplus", "User", 108, 44, scopedFullPlus, recent)
	key("s-mod-full", "User", 109, 44, scopedFull, recent) // a moderator's full-scope personal key
	key("s-banned", "User", 110, 43, scopedMediaRead, recent)
	key("s-clientcreds", "User", 111, 42, 1<<28|1<<30, recent)
	key("s-due", "User", 112, 42, scopedMediaRead, now.Add(-2*time.Hour))
	key("s-system-user", "User", 113, -1, scopedMediaRead, recent) // the system user (-1)
	put("session:data2:42", map[string]any{"id": 42, "username": "viewer-a"})
	put("session:data2:43", map[string]any{"id": 43, "username": "banned-b", "bannedAt": "2026-01-01T00:00:00.000Z"})
	put("session:data2:44", map[string]any{"id": 44, "username": "mod-c", "isModerator": true})
	packed := &hydrate.PackedReader{Redis: cache}
	return &auth.Resolver{
		Sessions:    packed,
		CookieNames: auth.FixedCookieNames("__Secure-civ-token"),
		APIKeys:     &auth.APIKeys{Cache: packed, Secret: searchKeySecret, Now: func() time.Time { return now }},
	}
}

func TestServeSearchScopedKey(t *testing.T) {
	const (
		ip       = searchEdgeWindow
		user42   = "site-search:rate-limit:user:42"
		user44   = "site-search:rate-limit:user:44"
		poi      = `"poi != true"`
		owner42  = "user.id = 42"
		owner44  = "user.id = 44"
		private  = `"availability != Private"`
		sfwCap   = `nsfwLevel=1 OR nsfwLevel=2`
		pgCap    = `"nsfwLevel=1"`
		anyLevel = `nsfwLevel=`
	)
	gb := map[string]string{"cf-ipcountry": "GB"}
	for _, c := range []struct {
		name       string
		key        string
		enforce    string            // REST_SCOPE_ENFORCE as the app reads it
		off        bool              // FEED_GO_SEARCH_SERVE_SCOPED_KEY off
		credOff    bool              // FEED_GO_SEARCH_SERVE_CREDENTIAL off
		restricted bool              // the request's region restricts NSFW (RegionRules)
		headers    map[string]string // beside the Authorization line
		reason     string            // the hand-back's reason; "" = answered
		window     string            // the rate window an answer is counted in
		has, lacks []string          // in / not in the backend call
	}{
		// The switch off: today's hand-back, in every mode.
		{name: "off, enforce: a scoped key is handed back", key: "s-media", enforce: "enforce", off: true, reason: "bearer-scoped-key"},
		{name: "off, off: a System key is handed back", key: "s-system", enforce: "off", off: true, reason: "bearer-scoped-key"},
		{name: "off, report: a Full-plus key is handed back", key: "s-fullplus", enforce: "report", off: true, reason: "bearer-scoped-key"},
		{name: "on, but FEED_GO_SEARCH_SERVE_CREDENTIAL off: inert, no key read", key: "s-media", enforce: "off", credOff: true, reason: "bearer-token"},

		// REST_SCOPE_ENFORCE=off: nothing is checked; every class is its user with neither view.
		{name: "off: MediaRead key, user 42 with neither view", key: "s-media", enforce: "off",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},
		{name: "off: ReadOnly key, user 42 with neither view", key: "s-readonly", enforce: "off",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},
		{name: "off: System key, user 42 with neither view", key: "s-system", enforce: "off",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},
		{name: "off: Full-plus key, user 42 with neither view", key: "s-fullplus", enforce: "off",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},

		// REST_SCOPE_ENFORCE=report: a short key is only logged; the same answers.
		{name: "report: MediaRead key, user 42 with neither view", key: "s-media", enforce: "report",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},
		{name: "report: ReadOnly key, user 42 with neither view", key: "s-readonly", enforce: "report",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},
		{name: "report: System key, user 42 with neither view", key: "s-system", enforce: "report",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},
		{name: "report: Full-plus key, user 42 with neither view", key: "s-fullplus", enforce: "report",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},

		// REST_SCOPE_ENFORCE=enforce: short of Full is signed out (never refused); holding Full is the user.
		{name: "enforce: MediaRead key, signed out", key: "s-media", enforce: "enforce",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{owner42}},
		{name: "enforce: ReadOnly key, signed out", key: "s-readonly", enforce: "enforce",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{owner42}},
		{name: "enforce: System key holding Full, user 42 with neither view", key: "s-system", enforce: "enforce",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},
		{name: "enforce: Full-plus key, user 42 with neither view", key: "s-fullplus", enforce: "enforce",
			window: user42, has: []string{poi, private}, lacks: []string{owner42, anyLevel}},

		// A moderator (44). Under off / report the session keeps the real flag (the features read a
		// moderator: no cap in a restricted region) while the viewer withholds it (POI clauses kept).
		{name: "moderator, off, restricted: MediaRead key, real flag for the features, none for the viewer", key: "s-mod-media", enforce: "off",
			restricted: true, headers: gb, window: user44, has: []string{poi, private}, lacks: []string{owner44, anyLevel}},
		{name: "moderator, report, restricted: System key, real flag for the features, none for the viewer", key: "s-mod-system", enforce: "report",
			restricted: true, headers: gb, window: user44, has: []string{poi, private}, lacks: []string{owner44, anyLevel}},
		{name: "moderator, off, restricted: Full-plus key, real flag for the features, none for the viewer", key: "s-mod-fullplus", enforce: "off",
			restricted: true, headers: gb, window: user44, has: []string{poi, private}, lacks: []string{owner44, anyLevel}},
		// Under enforce, holding Full: the flag is withheld on the session too (SFW cap in a restricted region).
		{name: "moderator, enforce, restricted: Full-plus key, flag withheld everywhere", key: "s-mod-fullplus", enforce: "enforce",
			restricted: true, headers: gb, window: user44, has: []string{poi, private, sfwCap}, lacks: []string{owner44}},
		{name: "moderator, enforce, restricted: System key, flag withheld everywhere", key: "s-mod-system", enforce: "enforce",
			restricted: true, headers: gb, window: user44, has: []string{poi, private, sfwCap}, lacks: []string{owner44}},
		// Under enforce, short of Full: signed out.
		{name: "moderator, enforce: MediaRead key, signed out", key: "s-mod-media", enforce: "enforce",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{owner44}},

		// Positive controls: a full-scope personal key keeps both views (the owner clause, a moderator's
		// skipped POI clauses), with the switch off as on.
		{name: "control: user 42's full personal key reads as the owner", key: "s-full", enforce: "enforce", off: true,
			window: user42, has: []string{`"poi != true OR user.id = 42"`, `"availability != Private OR user.id = 42"`}, lacks: []string{poi, private}},
		{name: "control: the moderator's full personal key reads as a moderator", key: "s-mod-full", enforce: "enforce",
			window: user44, lacks: []string{"poi != true"}}, // neither the bare clause nor the owner's form

		// Keys the switch does not change.
		{name: "a banned user's key: no session, signed out", key: "s-banned", enforce: "off",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{"user.id"}},
		{name: "a client-credentials key: no session, signed out", key: "s-clientcreds", enforce: "off",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{"user.id"}},
		{name: "a due lastUsedAt write without the writer: handed back", key: "s-due", enforce: "off", reason: "bearer-last-used"},
		{name: "the system user's key never reaches the decision", key: "s-system-user", enforce: "off", reason: "bearer-key-cache-shape"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, rate, node := searchServer(t, reg, true)
			up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
			s.Resolver = searchScopedResolver(t)
			s.SearchServeCredential, s.SearchServeScopedKey, s.RestScopeEnforce = !c.credOff, !c.off, c.enforce
			if c.restricted {
				s.RegionRules = []browsing.RegionRule{{Region: "GB", Effective: time.Unix(0, 0)}}
			}
			headers := map[string]string{"Authorization": "Bearer " + c.key}
			for k, v := range c.headers {
				headers[k] = v
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, searchRequest(searchModelsPath, searchToolsBody, headers))
			if c.reason != "" {
				if w.Code != http.StatusTeapot || node.calls != 1 || node.bodies[0] != searchToolsBody || len(up.calls) != 0 || rate.charged() != 0 {
					t.Fatalf("code %d proxied %d backend %d charged %d, want handed back as it came, nothing called or counted",
						w.Code, node.calls, len(up.calls), rate.charged())
				}
				if got := fallbackCount(t, reg, c.reason); got != 1 {
					t.Fatalf("%s = %v, want 1", c.reason, got)
				}
				return
			}
			if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 {
				t.Fatalf("code %d proxied %d backend %d, want answered: 200, 0, 1", w.Code, node.calls, len(up.calls))
			}
			for k, v := range map[string]string{
				"Vary":          "Authorization, Cookie",
				"Cache-Control": "private, no-store",
				"Content-Type":  "application/json; charset=utf-8",
				ServedByHeader:  ServedByGo,
			} {
				if got := w.Header().Get(k); got != v {
					t.Errorf("%s: %q, want %q", k, got, v)
				}
			}
			if rate.count(c.window) != 1 || rate.charged() != 1 {
				t.Errorf("window %s: %d (all windows %d), want the one request counted there", c.window, rate.count(c.window), rate.charged())
			}
			call := string(up.calls[0].Body)
			for _, frag := range c.has {
				if !strings.Contains(call, frag) {
					t.Errorf("backend call lacks %q:\n%s", frag, call)
				}
			}
			for _, frag := range c.lacks {
				if strings.Contains(call, frag) {
					t.Errorf("backend call holds %q:\n%s", frag, call)
				}
			}
		})
	}
}

// FEED_GO_SEARCH_SERVE_SCOPED_KEY and FEED_GO_SEARCH_SERVE_OAUTH_KEY decide disjoint keys: each switch
// answers only its own (a cached scoped key; a key the cache never holds), and the other stays handed
// back with its own reason.
func TestServeSearchScopedKeyIndependentOfOAuthKey(t *testing.T) {
	for _, c := range []struct {
		name          string
		scoped, oauth bool
		key           string
		reason        string // "" = answered
	}{
		{"scoped on, OAuth off: the cached scoped key is answered", true, false, "k-scoped", ""},
		{"scoped on, OAuth off: the OAuth key stays handed back", true, false, "k-oauth", "bearer-key-uncacheable"},
		{"scoped off, OAuth on: the cached scoped key stays handed back", false, true, "k-scoped", "bearer-scoped-key"},
		{"scoped off, OAuth on: the OAuth key is answered", false, true, "k-oauth", ""},
		{"both on: the cached scoped key is answered", true, true, "k-scoped", ""},
		{"both on: the OAuth key is answered", true, true, "k-oauth", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, rate, node := searchServer(t, reg, true)
			up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
			s.Resolver = searchOAuthResolver(t, searchOAuthRow(81, 42, auth.ScopeReadOnly, "client-1", "Access"))
			s.SearchServeCredential, s.SearchServeScopedKey, s.SearchServeOAuthKey, s.RestScopeEnforce = true, c.scoped, c.oauth, "off"
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, searchRequest(searchModelsPath, searchToolsBody, map[string]string{"Authorization": "Bearer " + c.key}))
			if c.reason != "" {
				if w.Code != http.StatusTeapot || node.calls != 1 || len(up.calls) != 0 || fallbackCount(t, reg, c.reason) != 1 {
					t.Fatalf("code %d proxied %d backend %d %s %v, want handed back once as %s",
						w.Code, node.calls, len(up.calls), c.reason, fallbackCount(t, reg, c.reason), c.reason)
				}
				return
			}
			if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 || rate.count("site-search:rate-limit:user:42") != 1 {
				t.Fatalf("code %d proxied %d backend %d user-42 window %d, want answered as user 42",
					w.Code, node.calls, len(up.calls), rate.count("site-search:rate-limit:user:42"))
			}
		})
	}
}

// X-Feed-Go-No-Handback grants nothing: with the switch off the scoped key is still not answered (the
// header only turns the hand-back into the 503), and with it on the answer is the one given without the
// header.
func TestServeSearchScopedKeyNoHandbackGrantsNothing(t *testing.T) {
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, up, rate, node := searchServer(t, reg, true)
		up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
		s.Resolver = searchScopedResolver(t)
		s.SearchServeCredential, s.SearchServeScopedKey, s.RestScopeEnforce = true, on, "enforce"
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchRequest(searchModelsPath, searchToolsBody, map[string]string{"Authorization": "Bearer s-media", NoHandbackHeader: "1"}))
		if !on {
			if w.Code != http.StatusServiceUnavailable || node.calls != 0 || len(up.calls) != 0 || rate.charged() != 0 {
				t.Fatalf("off: code %d proxied %d backend %d charged %d, want the 503, nothing called or counted", w.Code, node.calls, len(up.calls), rate.charged())
			}
			if got := w.Header().Get(HandbackReasonHeader); got != "bearer-scoped-key" {
				t.Fatalf("off: hand-back reason %q, want bearer-scoped-key", got)
			}
			continue
		}
		if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 || rate.count(searchEdgeWindow) != 1 {
			t.Fatalf("on: code %d proxied %d backend %d ip window %d, want the signed-out answer", w.Code, node.calls, len(up.calls), rate.count(searchEdgeWindow))
		}
	}
}

// The switch defaults off, on the server and in the config.
func TestServeSearchScopedKeyDefaultsOff(t *testing.T) {
	if (&Server{}).SearchServeScopedKey || config.LoadV1Models().SearchServeScopedKey {
		t.Fatal("FEED_GO_SEARCH_SERVE_SCOPED_KEY is on by default")
	}
}
