package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_SEARCH_SERVE_OAUTH_KEY: a key the principal cache never holds (an OAuth client's key, an
// `Access` token) on `POST /api/search/[...path]`. Node (src/pages/api/search/[...path].ts) is
// MixedAuthEndpoint(handler, ['POST']) with no `scope`:
//
//   - getSessionFromBearerToken reads the row from the primary on every request (bearer-token.ts) and
//     stands it for its user (getBearerTokenUser), or for no one;
//   - getApiAuthSession -> applySessionScope with `scope` undefined (session-scope.ts): the key must hold
//     every TokenScope.Full bit. Under REST_SCOPE_ENFORCE=off nothing is checked; under `report` a short
//     key is only logged; under `enforce` a short key's session is null and, `insufficient` defaulting
//     to 'anonymous' (api-auth-session.ts), the search runs SIGNED OUT: Node never refuses it (no 401,
//     no 403). In every mode a session that stays has its moderator flag withheld (withholdsModerator:
//     it is no full-scope personal key);
//   - the handler: rate window `user?.id`; features and browsing level read the session user as
//     resolved, a non-moderator; restModeratorViewer withholds the moderator flag and restOwnerOrModeratorViewer reads no
//     one (rest-viewer.ts), so the viewer has no id and is no moderator.
//
// Nothing on this path writes an OAuth scope-usage audit row: that write (maybeRecordOauthScopeUsage) is
// made only by tRPC's enforceTokenScope, which this REST route never runs. The one write is the hourly
// lastUsedAt update every key read makes, decided here exactly as for any key (FEED_GO_BEARER_LAST_USED_WRITE).
//
// Red before the change: every such key was the `bearer-key-uncacheable` hand-back.

// searchOAuthResolver is searchKeyResolver with the principal-cache miss fill on over a primary whose
// ApiKey read returns row for any key the cache does not hold.
func searchOAuthResolver(t *testing.T, row []any) *auth.Resolver {
	t.Helper()
	r, _ := searchKeyResolver(t)
	r.APIKeys.Primary = &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(apiKeyColumns, row), nil
	}}}}
	return r
}

// searchOAuthRow is an ApiKey row as the miss read returns it, used 10 minutes ago (no lastUsedAt write due).
func searchOAuthRow(id, userID int, scope int64, clientID any, typ string) []any {
	return []any{id, userID, scope, nil, time.Now().Add(-10 * time.Minute), nil, clientID, typ, nil}
}

func TestServeSearchOAuthKey(t *testing.T) {
	const (
		ip       = searchEdgeWindow
		user42   = "site-search:rate-limit:user:42"
		user44   = "site-search:rate-limit:user:44"
		poi      = `"poi != true"`
		private  = `"availability != Private"`
		sfwCap   = `nsfwLevel=1 OR nsfwLevel=2`
		pgCap    = `"nsfwLevel=1"`
		anyLevel = `nsfwLevel=`
	)
	access := searchOAuthRow(81, 42, auth.ScopeReadOnly, "client-1", "Access")
	fullOAuth := searchOAuthRow(82, 42, auth.ScopeFull, "client-1", "User")
	modAccess := searchOAuthRow(83, 44, auth.ScopeReadOnly, "client-1", "Access")
	modFull := searchOAuthRow(84, 44, auth.ScopeFull, "client-1", "User")
	bannedAccess := searchOAuthRow(85, 43, auth.ScopeReadOnly, "client-1", "Access")
	gb := map[string]string{"cf-ipcountry": "GB"}
	for _, c := range []struct {
		name       string
		row        []any
		enforce    string            // REST_SCOPE_ENFORCE as the app reads it
		off        bool              // FEED_GO_SEARCH_SERVE_OAUTH_KEY off
		credOff    bool              // FEED_GO_SEARCH_SERVE_CREDENTIAL off
		restricted bool              // the request's region restricts NSFW (RegionRules)
		headers    map[string]string // beside the Authorization line
		reason     string            // the hand-back's reason; "" = answered
		window     string            // the rate window an answer is counted in
		has, lacks []string          // in / not in the backend call
	}{
		{name: "off: an OAuth access token is today's hand-back", row: access, enforce: "enforce", off: true, reason: "bearer-key-uncacheable"},
		{name: "off: a full-scope OAuth User key is today's hand-back", row: fullOAuth, enforce: "off", off: true, reason: "bearer-key-uncacheable"},
		{name: "on, but FEED_GO_SEARCH_SERVE_CREDENTIAL off: inert, no key read", row: access, enforce: "off", credOff: true, reason: "bearer-token"},
		{name: "REST_SCOPE_ENFORCE=off: its user, with neither the owner's nor the moderator's view", row: access, enforce: "off",
			window: user42, has: []string{poi, private}, lacks: []string{"user.id", anyLevel}},
		{name: "REST_SCOPE_ENFORCE=report: the same (a short key is only logged)", row: access, enforce: "report",
			window: user42, has: []string{poi, private}, lacks: []string{"user.id", anyLevel}},
		{name: "REST_SCOPE_ENFORCE=enforce, short of Full: signed out, never refused", row: access, enforce: "enforce",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{"user.id"}},
		{name: "REST_SCOPE_ENFORCE=enforce, holding Full: its user, neither view", row: fullOAuth, enforce: "enforce",
			window: user42, has: []string{poi, private}, lacks: []string{"user.id", anyLevel}},
		{name: "a full-scope Access token with no client, enforce: its user, neither view", row: searchOAuthRow(86, 42, auth.ScopeFull, nil, "Access"), enforce: "enforce",
			window: user42, has: []string{poi, private}, lacks: []string{"user.id", anyLevel}},
		{name: "a moderator's token, report: no moderator view (POI clauses kept)", row: modAccess, enforce: "report",
			window: user44, has: []string{poi, private}, lacks: []string{"user.id"}},
		{name: "a moderator's token, off, restricted region: the session's flag withheld too (SFW cap)", row: modAccess, enforce: "off",
			restricted: true, headers: gb, window: user44, has: []string{poi, private, sfwCap}, lacks: []string{"user.id"}},
		{name: "a moderator's full token, enforce, restricted region: the session's flag withheld too (SFW cap)", row: modFull, enforce: "enforce",
			restricted: true, headers: gb, window: user44, has: []string{poi, private, sfwCap}, lacks: []string{"user.id"}},
		{name: "a moderator's short token, enforce: signed out", row: modAccess, enforce: "enforce",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{"user.id"}},
		{name: "a banned user's token: no session, signed out", row: bannedAccess, enforce: "off",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{"user.id"}},
		{name: "a client-credentials token: no session, signed out", row: searchOAuthRow(87, 42, auth.ScopeClientCredentialsOnly, "client-1", "Access"), enforce: "off",
			window: ip, has: []string{poi, private, pgCap}, lacks: []string{"user.id"}},
		{name: "a due lastUsedAt write without the writer: handed back", row: []any{88, 42, auth.ScopeReadOnly, nil, nil, nil, "client-1", "Access", nil}, enforce: "off",
			reason: "bearer-last-used"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, rate, node := searchServer(t, reg, true)
			up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
			s.Resolver = searchOAuthResolver(t, c.row)
			s.SearchServeCredential, s.SearchServeOAuthKey, s.RestScopeEnforce = !c.credOff, !c.off, c.enforce
			if c.restricted {
				s.RegionRules = []browsing.RegionRule{{Region: "GB", Effective: time.Unix(0, 0)}}
			}
			headers := map[string]string{"Authorization": "Bearer k-oauth"}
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

// The OAuth key's answer is the same search as its user's signed-in request with the owner's and the
// moderator's views withheld, and differs from the full-scope personal key's (which reads as the owner).
func TestServeSearchOAuthKeyIsNotTheOwner(t *testing.T) {
	calls := map[string]string{}
	for _, key := range []string{"k-full", "k-oauth"} {
		reg := prometheus.NewRegistry()
		s, up, _, _ := searchServer(t, reg, true)
		up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
		s.Resolver = searchOAuthResolver(t, searchOAuthRow(81, 42, auth.ScopeFull, "client-1", "User"))
		s.SearchServeCredential, s.SearchServeOAuthKey, s.RestScopeEnforce = true, true, "off"
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchRequest(searchModelsPath, searchToolsBody, map[string]string{"Authorization": "Bearer " + key}))
		if w.Code != http.StatusOK || len(up.calls) != 1 {
			t.Fatalf("%s: code %d backend %d, want answered", key, w.Code, len(up.calls))
		}
		calls[key] = string(up.calls[0].Body)
	}
	if !strings.Contains(calls["k-full"], "poi != true OR user.id = 42") || strings.Contains(calls["k-oauth"], "user.id") {
		t.Fatalf("full key's call\n  %s\nOAuth key's call\n  %s\nwant the owner's clause on the first only", calls["k-full"], calls["k-oauth"])
	}
}

// X-Feed-Go-No-Handback grants nothing: with the switch off the OAuth key is still not answered (the
// header only turns the hand-back into the 503), and with it on the answer is the one given without the
// header.
func TestServeSearchOAuthKeyNoHandbackGrantsNothing(t *testing.T) {
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, up, rate, node := searchServer(t, reg, true)
		up.res = &sitesearch.Response{Status: http.StatusOK, Body: []byte(searchModelsHits)}
		s.Resolver = searchOAuthResolver(t, searchOAuthRow(81, 42, auth.ScopeReadOnly, "client-1", "Access"))
		s.SearchServeCredential, s.SearchServeOAuthKey, s.RestScopeEnforce = true, on, "enforce"
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchRequest(searchModelsPath, searchToolsBody, map[string]string{"Authorization": "Bearer k-oauth", NoHandbackHeader: "1"}))
		if !on {
			if w.Code != http.StatusServiceUnavailable || node.calls != 0 || len(up.calls) != 0 || rate.charged() != 0 {
				t.Fatalf("off: code %d proxied %d backend %d charged %d, want the 503, nothing called or counted", w.Code, node.calls, len(up.calls), rate.charged())
			}
			if got := w.Header().Get(HandbackReasonHeader); got != "bearer-key-uncacheable" {
				t.Fatalf("off: hand-back reason %q, want bearer-key-uncacheable", got)
			}
			continue
		}
		if w.Code != http.StatusOK || node.calls != 0 || len(up.calls) != 1 || rate.count(searchEdgeWindow) != 1 {
			t.Fatalf("on: code %d proxied %d backend %d ip window %d, want the signed-out answer", w.Code, node.calls, len(up.calls), rate.count(searchEdgeWindow))
		}
	}
}

// A blocked region's request with an OAuth key: the wrapper resolves its session (never refused), then
// the handler's first statement writes the 451 with the credentialed headers. Off: `region-blocked`.
func TestServeSearchRegionBlockedOAuthKey(t *testing.T) {
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, up, rate, node := searchServer(t, reg, true)
		s.Resolver = searchOAuthResolver(t, searchOAuthRow(81, 42, auth.ScopeReadOnly, "client-1", "Access"))
		s.RegionBlockRules = blockRules(t)
		s.SearchServeCredential, s.SearchAnswerRegionBlocked, s.SearchServeOAuthKey, s.RestScopeEnforce = true, true, on, "enforce"
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, map[string]string{"cf-ipcountry": "GB", "Authorization": "Bearer k-oauth"}))
		if len(up.calls) != 0 || rate.charged() != 0 {
			t.Fatalf("on=%v: backend %d charged %d, want nothing called or counted", on, len(up.calls), rate.charged())
		}
		if on {
			checkAnswer(t, "on", w, http.StatusUnavailableForLegalReasons, searchRegionBlockedCredentialedHeaders, searchRegionBlockedBody)
			if node.calls != 0 || fallbackCount(t, reg, "region-blocked") != 0 {
				t.Fatalf("on: proxied %d, region-blocked %v; want neither", node.calls, fallbackCount(t, reg, "region-blocked"))
			}
			continue
		}
		if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "region-blocked") != 1 {
			t.Fatalf("off: code %d proxied %d region-blocked %v, want handed back once as region-blocked", w.Code, node.calls, fallbackCount(t, reg, "region-blocked"))
		}
	}
}

// The switch defaults off, on the server and in the config.
func TestServeSearchOAuthKeyDefaultsOff(t *testing.T) {
	if (&Server{}).SearchServeOAuthKey || config.LoadV1Models().SearchServeOAuthKey {
		t.Fatal("FEED_GO_SEARCH_SERVE_OAUTH_KEY is on by default")
	}
}
