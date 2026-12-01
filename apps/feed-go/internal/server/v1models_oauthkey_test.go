package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// apiKeyColumns are the principal-cache miss read's columns (auth's sqlAPIKeyByHash), in order.
var apiKeyColumns = []string{"id", "userId", "tokenScope", "tokenScopeWide", "lastUsedAt", "buzzLimit", "clientId", "type", "expiresAt"}

// oauthKeyResolver is v1BearerResolver with the principal-cache miss fill on (FEED_GO_BEARER_KEY_MISS_FILL)
// over a primary whose ApiKey read returns row for any key the cache does not hold.
func oauthKeyResolver(t *testing.T, row []any) (*auth.Resolver, *testkit.DB) {
	t.Helper()
	r, _ := v1BearerResolver(t)
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(apiKeyColumns, row), nil
	}}}}
	r.APIKeys.Primary = db
	return r, db
}

// FEED_GO_V1_MODELS_SERVE_OAUTH_KEY on the public list: a key the app never caches (an OAuth client's
// key, an Access token), read from the primary as getSessionFromBearerToken reads it, is answered with
// the signed-out body and the credentialed headers, as Node's searchViewer gives a non-full credential
// no viewer: even a full-scope User key issued to an OAuth client, with FEED_GO_V1_MODELS_SERVE_SIGNED_IN
// on. An own list is still handed back. Off: every one is today's `bearer-key-uncacheable` hand-back,
// class other. Each case pins the status, the body, the headers, the reason and the class counts.
func TestServeV1ModelsListOAuthKey(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	fresh := time.Now().Add(-10 * time.Minute)
	access := []any{81, 62, auth.ScopeReadOnly, nil, fresh, nil, "client-1", "Access", time.Now().Add(time.Hour)}
	fullOAuth := []any{82, 61, auth.ScopeFull, nil, fresh, nil, "client-1", "User", nil}
	cases := []struct {
		name    string
		row     []any
		target  string
		headers [][2]string
		on      bool
		reason  string // "" = served
		class   string
		cc      string
	}{
		{"an OAuth access token", access, list, [][2]string{{"Authorization", "Bearer k-oauth"}}, true, "", auth.ListKeyUncacheable, "max-age=0, private, no-cache"},
		{"?token= an OAuth access token", access, list + "&token=k-oauth", nil, true, "", auth.ListKeyUncacheable, "max-age=0, private, no-cache"},
		{"a full-scope User key issued to an OAuth client: signed out, never its user", fullOAuth, list, [][2]string{{"Authorization", "Bearer k-oauth"}}, true, "", auth.ListKeyUncacheable, "max-age=0, private, no-cache"},
		{"nsfw: the handler's own Cache-Control", access, list + "&nsfw=true", [][2]string{{"Authorization", "Bearer k-oauth"}}, true, "", auth.ListKeyUncacheable, "private, no-store"},
		{"own list: hidden, still handed back", access, list + "&hidden=true", [][2]string{{"Authorization", "Bearer k-oauth"}}, true, "v1-models-key-own-list", auth.ListKeyUncacheable, ""},
		{"own list: favorites, still handed back", fullOAuth, list + "&favorites=true", [][2]string{{"Authorization", "Bearer k-oauth"}}, true, "v1-models-key-own-list", auth.ListKeyUncacheable, ""},
		{"off: an OAuth access token", access, list, [][2]string{{"Authorization", "Bearer k-oauth"}}, false, "bearer-key-uncacheable", auth.ListKeyOther, ""},
		{"off: a full-scope OAuth User key", fullOAuth, list, [][2]string{{"Authorization", "Bearer k-oauth"}}, false, "bearer-key-uncacheable", auth.ListKeyOther, ""},
		{"off: ?token=", access, list + "&token=k-oauth", nil, false, "bearer-key-uncacheable", auth.ListKeyOther, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			s.Resolver, _ = oauthKeyResolver(t, tc.row)
			s.V1ModelsServeCredential = true
			s.V1ListSignedIn = true
			s.V1ModelsServeOAuthKey = tc.on
			var signedOut []bool
			var viewers int
			inner := s.computeV1ModelsFn
			s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
				signedOut = append(signedOut, listSignedOut(ctx))
				if listViewer(ctx) != nil {
					viewers++
				}
				return inner(ctx, r)
			}
			req := v1Request(tc.target, nil)
			for _, h := range tc.headers {
				req.Header.Add(h[0], h[1])
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, req)
			for _, c := range auth.ListKeyClasses {
				want := 0.0
				if c == tc.class {
					want = 1
				}
				if n := listKeyCount(t, reg, c); n != want {
					t.Fatalf("class %s = %v, want %v", c, n, want)
				}
			}
			if tc.reason != "" {
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || up.paths[0] != tc.target {
					t.Fatalf("code=%d proxied=%d computes=%d paths=%v, want 418, 1, 0, the request as it came", w.Code, up.count(), *computes, up.paths)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
					t.Fatalf("%s = %v, want 1", tc.reason, n)
				}
				return
			}
			if w.Code != 200 || up.count() != 0 || *computes != 1 || len(signedOut) != 1 || !signedOut[0] || viewers != 0 {
				t.Fatalf("code=%d proxied=%d computes=%d signedOut=%v viewers=%d, want 200, 0, 1, [true], 0", w.Code, up.count(), *computes, signedOut, viewers)
			}
			if w.Body.String() != `{"items":[{"id":1}],"metadata":{}}` {
				t.Fatalf("body %q, want the signed-out body", w.Body)
			}
			for name, want := range map[string]string{
				ServedByHeader:  "go",
				"Vary":          "Authorization, Cookie",
				"Cache-Control": tc.cc,
				"ETag":          `"vi1v4hbjily"`,
			} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s = %q, want %q", name, got, want)
				}
			}
		})
	}
}

// Serve-parity replays a list answer served for an OAuth key with that key, as it replays any key
// answered signed out (V1ModelsViewerAPIKeySignedOut): Node's own reading of the OAuth key is what the
// signed-out body is held to.
func TestServeParityV1ModelsListReplaysOAuthKeys(t *testing.T) {
	reg := prometheus.NewRegistry()
	node := restAnswer(http.StatusOK, v1ListBody, "max-age=0, private, no-cache", v1ListETag)
	s, trpcNode := v1ParitySrv(t, reg, node)
	s.Resolver, _ = oauthKeyResolver(t, []any{81, 62, auth.ScopeReadOnly, nil, time.Now().Add(-10 * time.Minute), nil, "client-1", "Access", nil})
	s.V1ModelsServeCredential = true
	s.V1ModelsServeOAuthKey = true
	r := v1Request("/api/v1/models?limit=2", nil)
	r.Header.Set("Authorization", "Bearer k-oauth")
	w := httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, r)
	s.shadows.Wait()
	if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
		t.Fatalf("precondition: code=%d served-by=%q, want Go's 200", w.Code, w.Header().Get(ServedByHeader))
	}
	if node.callCount() != 1 || trpcNode.callCount() != 0 || node.headers[0].Get("Authorization") != "Bearer k-oauth" {
		t.Fatalf("replays %d (v1) %d (tRPC), Authorization %q; want 1, 0, the key", node.callCount(), trpcNode.callCount(), node.headers)
	}
	if v := v1ParityOutcome(t, reg, EndpointV1Models, ParityCompared); v != 1 {
		t.Fatalf("serve_parity{compared} = %v, want 1", v)
	}
}
