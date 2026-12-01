package server

import (
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_SEARCH_SERVE_CREDENTIAL: `/api/search/[...path]` is MixedAuthEndpoint(handler, ['POST'])
// (src/pages/api/search/[...path].ts:198) with no `scope`. The wrapper (src/server/utils/
// endpoint-helpers.ts:816-887) sets the credentialed Vary (`Authorization, Cookie`), the CORS headers,
// `Cache-Control: max-age=0, private, no-cache` (PRIVATE_CACHE_CONTROL) for a credential, then
// getApiAuthSession({ whenBanned: 'refuse' }); the handler applies the region policy, then writes
// `Cache-Control: private, no-store`, rate-limits by `user?.id`, and builds the viewer with
// restModeratorViewer / restOwnerOrModeratorViewer. A bearer's session is getSessionFromBearerToken's
// alone (get-server-auth-session.ts:67-85): a full-scope personal key is its user with a cookie
// session's views (full-user-credential.ts:18-24, rest-viewer.ts), a banned user's key is no session
// (bearer-token.ts:50; so never the wrapper's banned 403), a provider token is no session without a
// lookup. A scoped key's answer depends on REST_SCOPE_ENFORCE (session-scope.ts:225-238: no session
// under enforce, the user without owner or moderator views otherwise), which this service does not
// read: handed back. Red before the change: every credentialed request was handed back as
// `bearer-token` (and a blocked region's as `region-blocked`).

const (
	searchKeySecret = "search-key-secret" //nolint:gosec // G101: a test secret
	// searchModelsPath is the models index: its viewer clauses name the viewer's id
	// (sitesearch.Clauses: `poi != true OR user.id = <id>`), and a moderator skips them.
	searchModelsPath = "/api/search/indexes/models_v9/search"
	searchModelsHits = `{"hits":[{"id":1,"images":[{"id":2,"nsfwLevel":1}]}]}`
	searchEdgeWindow = "site-search:rate-limit:ip:192.0.2.7"
)

// searchKeyResolver is a Resolver with API keys on over an in-memory cache: full-scope personal keys
// for user 42 (`k-full`), a banned user 43 (`k-banned`) and a moderator 44 (`k-moderator`); a
// MediaRead-only key of user 42 (`k-scoped`) and a full-scope System key of user 42 (`k-system`).
// reads counts the principal-cache reads.
func searchKeyResolver(t *testing.T) (*auth.Resolver, *atomic.Int32) {
	t.Helper()
	cache := testkit.NewRedis()
	reads := &atomic.Int32{}
	cache.KeyErr = func(key string) error {
		if strings.Contains(key, auth.APIKeyPrincipalKey) {
			reads.Add(1)
		}
		return nil
	}
	now := time.Now()
	put := func(key string, v any) {
		b, err := msgpack.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		cache.SetString(key, b)
	}
	key := func(name, typ string, id, userID, scope int) {
		sum := sha512.Sum512([]byte(name + searchKeySecret))
		put(auth.APIKeyPrincipalKey+":"+hex.EncodeToString(sum[:]), map[string]any{"apiKey": map[string]any{
			"id": id, "userId": userID, "tokenScope": scope, "tokenScopeWide": scope, "lastUsedAt": now.Add(-time.Minute),
			"buzzLimit": nil, "clientId": nil, "type": typ, "expiresAt": nil,
		}})
	}
	key("k-full", "User", 1, 42, 33554431)
	key("k-banned", "User", 2, 43, 33554431)
	key("k-moderator", "User", 3, 44, 33554431)
	key("k-scoped", "User", 4, 42, 32) // MediaRead alone
	key("k-system", "System", 5, 42, 33554431)
	put("session:data2:42", map[string]any{"id": 42, "username": "viewer-a"})
	put("session:data2:43", map[string]any{"id": 43, "username": "banned-b", "bannedAt": "2026-01-01T00:00:00.000Z"})
	put("session:data2:44", map[string]any{"id": 44, "username": "mod-c", "isModerator": true})
	packed := &hydrate.PackedReader{Redis: cache}
	return &auth.Resolver{
		Sessions:    packed,
		CookieNames: auth.FixedCookieNames("__Secure-civ-token"),
		APIKeys:     &auth.APIKeys{Cache: packed, Secret: searchKeySecret, Now: func() time.Time { return now }},
	}, reads
}

// Off (the default), an API credential is the `bearer-token` hand-back, as before: no key is read.
func TestServeSearchCredentialOffKeepsTheHandBack(t *testing.T) {
	if config.LoadSiteSearch().ServeCredential || (&Server{}).SearchServeCredential {
		t.Fatal("FEED_GO_SEARCH_SERVE_CREDENTIAL is on by default")
	}
	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, true)
	resolver, reads := searchKeyResolver(t)
	s.Resolver = resolver
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchModelsPath, searchToolsBody, map[string]string{"Authorization": "Bearer k-full"}))
	if w.Code != http.StatusTeapot || node.calls != 1 || len(up.calls) != 0 || rate.charged() != 0 {
		t.Fatalf("off: code %d proxied %d backend %d charged %d, want 418, 1, 0, 0", w.Code, node.calls, len(up.calls), rate.charged())
	}
	if got := fallbackCount(t, reg, "bearer-token"); got != 1 {
		t.Fatalf("off: bearer-token %v, want 1", got)
	}
	if got := reads.Load(); got != 0 {
		t.Fatalf("off: %d principal-cache reads, want 0", got)
	}
}

func TestServeSearchCredential(t *testing.T) {
	const ip = searchEdgeWindow
	for _, c := range []struct {
		name    string
		target  string
		headers map[string]string
		multi   []string // several Authorization lines
		keysOff bool     // FEED_GO_BEARER_AUTH off (Resolver.APIKeys nil)
		reason  string   // the hand-back's reason; "" = answered
		window  string   // the rate window an answer is counted in
		has     []string // in the backend call
		lacks   []string // not in the backend call
		reads   int32    // principal-cache reads
	}{
		{name: "a full-scope personal key: its user", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer k-full"},
			window: "site-search:rate-limit:user:42", has: []string{"poi != true OR user.id = 42", "availability != Private OR user.id = 42"}, reads: 1},
		{name: "a moderator's full-scope key keeps moderator rights", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer k-moderator"},
			window: "site-search:rate-limit:user:44", lacks: []string{"poi != true", "availability != Private"}, reads: 1},
		{name: "a banned user's key is no session: signed out", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer k-banned"},
			window: ip, has: []string{`"poi != true"`, `"availability != Private"`}, lacks: []string{"user.id"}, reads: 1},
		{name: "a provider token is no session, unread", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer github:secret"},
			window: ip, has: []string{`"poi != true"`}, lacks: []string{"user.id"}, reads: 0},
		{name: "a header with no token reads the cookies: none, signed out", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer"},
			window: ip, has: []string{`"poi != true"`}, lacks: []string{"user.id"}, reads: 0},
		{name: "a scoped key (REST_SCOPE_ENFORCE decides it)", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer k-scoped"},
			reason: "bearer-scoped-key", reads: 1},
		{name: "a System key", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer k-system"},
			reason: "bearer-scoped-key", reads: 1},
		{name: "a key the cache does not hold", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer k-unknown"},
			reason: "bearer-key-cache-miss", reads: 1},
		{name: "a token query", target: searchModelsPath + "?token=k-full", reason: "bearer-query-token", reads: 0},
		{name: "a header and a token query: the header decides", target: searchModelsPath + "?token=k-scoped", headers: map[string]string{"Authorization": "Bearer k-full"},
			window: "site-search:rate-limit:user:42", has: []string{"poi != true OR user.id = 42"}, reads: 1},
		{name: "a header with no token beside a token query: the cookies, the query unread", target: searchModelsPath + "?token=k-full", headers: map[string]string{"Authorization": "Bearer"},
			window: searchEdgeWindow, has: []string{`"poi != true"`}, lacks: []string{"user.id"}, reads: 0},
		{name: "two Authorization lines", target: searchModelsPath, multi: []string{"Bearer k-full", "Bearer k-scoped"},
			reason: "bearer-multiple-headers", reads: 0},
		{name: "API keys not configured", target: searchModelsPath, headers: map[string]string{"Authorization": "Bearer k-full"}, keysOff: true,
			reason: "bearer-token", reads: 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, rate, node := searchServer(t, reg, true)
			up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
			resolver, reads := searchKeyResolver(t)
			if c.keysOff {
				resolver.APIKeys = nil
			}
			s.Resolver, s.SearchServeCredential = resolver, true
			r := searchRequest(c.target, searchToolsBody, c.headers)
			for _, v := range c.multi {
				r.Header.Add("Authorization", v)
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			if got := reads.Load(); got != c.reads {
				t.Errorf("principal-cache reads %d, want %d", got, c.reads)
			}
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

// A full-scope key's search is the same call as its user's cookie session: the viewer is the user's
// (rest-viewer.ts: a session and a full-access key read alike).
func TestServeSearchCredentialFullKeyIsTheSessionsViewer(t *testing.T) {
	calls := map[string]string{}
	for _, viaKey := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _, _ := searchServer(t, reg, true)
		up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
		resolver, _ := searchKeyResolver(t)
		s.Resolver, s.SearchServeCredential = resolver, true
		r := searchRequest(searchModelsPath, searchToolsBody, nil)
		name := "session"
		if viaKey {
			name = "key"
			r.Header.Set("Authorization", "Bearer k-full")
		} else {
			user, err := auth.SessionUserFrom(42, map[string]any{"id": int64(42), "username": "viewer-a"})
			if err != nil {
				t.Fatal(err)
			}
			r = r.WithContext(auth.WithResolved(r.Context(), user, nil))
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		if w.Code != http.StatusOK || len(up.calls) != 1 {
			t.Fatalf("%s: code %d backend %d, want answered", name, w.Code, len(up.calls))
		}
		calls[name] = string(up.calls[0].Body)
	}
	if calls["key"] != calls["session"] || !strings.Contains(calls["key"], "user.id = 42") {
		t.Fatalf("the key's call\n  %s\nis not the session's\n  %s", calls["key"], calls["session"])
	}
}

// A blocked region's request with an API key: the wrapper resolves the key's session (never refused:
// a bearer session is never banned, and with no `scope` a short one is anonymous, session-scope.ts
// via api-auth-session.ts:56-63), then the handler's first statement writes the 451
// ([...path].ts:109). The headers are the wrapper's credentialed ones: Vary `Authorization, Cookie`,
// the CORS headers, and PRIVATE_CACHE_CONTROL (src/server/middleware/middleware-utils.ts:14).
var searchRegionBlockedCredentialedHeaders = searchCORS(map[string]string{
	"vary":          "Authorization, Cookie",
	"cache-control": "max-age=0, private, no-cache",
	"content-type":  "application/json",
})

func TestServeSearchRegionBlockedCredential(t *testing.T) {
	gb := func(extra map[string]string) map[string]string {
		h := map[string]string{"cf-ipcountry": "GB"}
		for k, v := range extra {
			h[k] = v
		}
		return h
	}
	full := map[string]string{"Authorization": "Bearer k-full"}
	for _, c := range []struct {
		name          string
		target, body  string
		headers       map[string]string
		credentialOff bool
		regionOff     bool
		answered      bool
		reads         int32
	}{
		{name: "a full-scope key", target: searchToolsPath, body: searchToolsBody, headers: gb(full), answered: true, reads: 1},
		{name: "a full-scope key and a session cookie", target: searchToolsPath, body: searchToolsBody,
			headers: gb(map[string]string{"Authorization": "Bearer k-full", "Cookie": "__Secure-civ-token=x"}), answered: true, reads: 1},
		{name: "a scoped key", target: searchToolsPath, body: searchToolsBody, headers: gb(map[string]string{"Authorization": "Bearer k-scoped"}), answered: true, reads: 1},
		{name: "a banned user's key", target: searchToolsPath, body: searchToolsBody, headers: gb(map[string]string{"Authorization": "Bearer k-banned"}), answered: true, reads: 1},
		{name: "a provider token", target: searchToolsPath, body: searchToolsBody, headers: gb(map[string]string{"Authorization": "Bearer github:secret"}), answered: true, reads: 0},
		{name: "a key the cache does not hold", target: searchToolsPath, body: searchToolsBody, headers: gb(map[string]string{"Authorization": "Bearer k-unknown"}), reads: 1},
		{name: "a header with no token (the cookies are read)", target: searchToolsPath, body: searchToolsBody, headers: gb(map[string]string{"Authorization": "Bearer"}), reads: 0},
		{name: "a token query", target: searchToolsPath + "?token=k-full", body: searchToolsBody, headers: gb(nil), reads: 0},
		{name: "a key and an etag query", target: searchToolsPath + "?etag=1", body: searchToolsBody, headers: gb(full), reads: 0},
		{name: "a key and a verified-crawler header", target: searchToolsPath, body: searchToolsBody,
			headers: gb(map[string]string{"Authorization": "Bearer k-full", verifiedBotHeader: "googlebot"}), reads: 0},
		{name: "a key and a malformed body", target: searchToolsPath, body: `{"q":`, headers: gb(full), reads: 0},
		{name: "a key with FEED_GO_SEARCH_SERVE_CREDENTIAL off", target: searchToolsPath, body: searchToolsBody, headers: gb(full), credentialOff: true, reads: 0},
		{name: "a key with FEED_GO_SEARCH_ANSWER_REGION_BLOCKED off", target: searchToolsPath, body: searchToolsBody, headers: gb(full), regionOff: true, reads: 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, rate, node := searchServer(t, reg, true)
			resolver, reads := searchKeyResolver(t)
			s.Resolver, s.RegionBlockRules = resolver, blockRules(t)
			s.SearchServeCredential, s.SearchAnswerRegionBlocked = !c.credentialOff, !c.regionOff
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, searchRequest(c.target, c.body, c.headers))
			if got := reads.Load(); got != c.reads {
				t.Errorf("principal-cache reads %d, want %d", got, c.reads)
			}
			if len(up.calls) != 0 || rate.charged() != 0 {
				t.Errorf("backend %d charged %d, want nothing called or counted", len(up.calls), rate.charged())
			}
			if c.answered {
				checkAnswer(t, c.name, w, http.StatusUnavailableForLegalReasons, searchRegionBlockedCredentialedHeaders, searchRegionBlockedBody)
				if node.calls != 0 || fallbackCount(t, reg, "region-blocked") != 0 {
					t.Errorf("proxied %d, region-blocked %v; want neither", node.calls, fallbackCount(t, reg, "region-blocked"))
				}
				return
			}
			if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "region-blocked") != 1 {
				t.Errorf("code %d proxied %d region-blocked %v, want handed back once as region-blocked", w.Code, node.calls,
					fallbackCount(t, reg, "region-blocked"))
			}
		})
	}
}

// A shadow sample never resolves a key for the region check (the sampler sends no credential, and a
// sample's is redacted): its servable probe stays `region-blocked`.
func TestSearchRegionCredentialSkipsSamples(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _, _ := searchServer(t, reg, true)
	resolver, reads := searchKeyResolver(t)
	s.Resolver, s.RegionBlockRules = resolver, blockRules(t)
	s.SearchServeCredential, s.SearchAnswerRegionBlocked = true, true
	r := searchRequest(searchToolsPath, searchToolsBody, map[string]string{"cf-ipcountry": "GB", "Authorization": "Bearer k-full"})
	r = r.WithContext(withSearchBody(withSampled(r.Context()), []byte(searchToolsBody)))
	err := s.searchPreCompute(r)
	if searchRegionDecided(err) || reads.Load() != 0 {
		t.Fatalf("sample: %v decided=%v reads=%d, want the region-blocked hand-back, no read", err, searchRegionDecided(err), reads.Load())
	}
}
