package server

import (
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The public images route's key ports (DESIGN.md §13.8.1), each behind its own default-off switch:
// FEED_GO_V1_IMAGES_SERVE_KEY_NONE (an Authorization header with no token part), _KEY_SCOPE (a key
// short of the route's scope, under the app's REST_SCOPE_ENFORCE) and _OAUTH_KEY (a key the app never
// caches). Every answered row pins the status, the body and the headers literally; every off row is the
// pre-change hand-back, proxied once under its reason.

// emptyV1Body is the route's answer to a feed page with no ids (res.status(200).json({items, metadata})).
const emptyV1Body = `{"items":[],"metadata":{}}`

// putShortKey adds `k-user-read` (UserRead alone: short of MediaRead and AIServicesRead) of user 42 to
// bearerResolver's principal cache.
func putShortKey(t *testing.T, r *auth.Resolver) {
	t.Helper()
	sum := sha512.Sum512([]byte("k-user-read" + bearerTestSecret))
	b, err := msgpack.Marshal(map[string]any{"apiKey": map[string]any{
		"id": 9, "userId": 42, "tokenScope": 1, "tokenScopeWide": 1, "lastUsedAt": time.Now().Add(-time.Minute),
		"buzzLimit": nil, "clientId": nil, "type": "User", "expiresAt": nil,
	}})
	if err != nil {
		t.Fatal(err)
	}
	r.APIKeys.Cache.Redis.(*testkit.Redis).SetString("packed:caches:api-key-principal:"+hex.EncodeToString(sum[:]), b)
}

// oauthKeyDB is the primary answering getSessionFromBearerToken's findFirst with an OAuth client's
// ReadOnly access token of user 42 (sqlAPIKeyByHash's columns).
func oauthKeyDB() *testkit.DB {
	cols := []string{"id", "userId", "tokenScope", "tokenScopeWide", "lastUsedAt", "buzzLimit", "clientId", "type", "expiresAt"}
	return &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(cols, []any{81, 42, auth.ScopeReadOnly, nil, time.Now().Add(-10 * time.Minute), nil, "client-1", "Access", nil}), nil
	}}}}
}

func keyPortCount(t *testing.T, reg *prometheus.Registry, port, outcome string) float64 {
	t.Helper()
	v, found := metricValue(t, reg, "feed_go_v1_images_key_port_total", map[string]string{"feed_endpoint": EndpointV1Images, "port": port, "outcome": outcome})
	if !found {
		t.Fatalf("feed_go_v1_images_key_port_total{%s,%s} not exported", port, outcome)
	}
	return v
}

func TestServeV1ImagesKeyPorts(t *testing.T) {
	type sw struct {
		keyNone, keyScope, oauth bool
		enforce                  string
	}
	for _, c := range []struct {
		name    string
		authz   string
		sw      sw
		query   string // the feed query of the answered page; "" = handed back
		reason  string // the hand-back reason
		port    string // the key port counted decided ("" = none)
		primary bool   // the primary answers k-cold with an OAuth token
	}{
		// FEED_GO_V1_IMAGES_SERVE_KEY_NONE: no token part, no cookie: signed out.
		{"key-none on: Bearer", "Bearer", sw{keyNone: true}, anonFeedQuery, "", V1ImagesKeyPortNone, false},
		{"key-none on: Bearer and a space", "Bearer ", sw{keyNone: true}, anonFeedQuery, "", V1ImagesKeyPortNone, false},
		{"key-none off", "Bearer", sw{}, "", "v1-images-key-none", "", false},
		// FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE.
		{"key-scope on, report: the key's user, neither view", "Bearer k-user-read", sw{keyScope: true, enforce: "report"}, scopedFeedQuery, "", V1ImagesKeyPortScope, false},
		{"key-scope on, off: the key's user, neither view", "Bearer k-user-read", sw{keyScope: true, enforce: "off"}, scopedFeedQuery, "", V1ImagesKeyPortScope, false},
		{"key-scope on, enforce: signed out", "Bearer k-user-read", sw{keyScope: true, enforce: "enforce"}, anonFeedQuery, "", V1ImagesKeyPortScope, false},
		{"key-scope off", "Bearer k-user-read", sw{enforce: "report"}, "", "v1-images-key-scope", "", false},
		// FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY.
		{"oauth on: the token's user, neither view", "Bearer k-cold", sw{oauth: true}, scopedFeedQuery, "", V1ImagesKeyPortOAuth, true},
		{"oauth off", "Bearer k-cold", sw{}, "", "bearer-key-uncacheable", "", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil // the real port
			resolver, _ := bearerResolver(t)
			putShortKey(t, resolver)
			if c.primary {
				resolver.APIKeys.Primary = oauthKeyDB()
			}
			rec := &recordingFeed{}
			s.Resolver, s.V1, s.ServeV1ImagesBearer = resolver, keyedV1Deps(rec), true
			s.ServeV1ImagesKeyNone, s.ServeV1ImagesKeyScope, s.ServeV1ImagesOAuthKey = c.sw.keyNone, c.sw.keyScope, c.sw.oauth
			s.RestScopeEnforce = c.sw.enforce
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, v1Request("/api/v1/images?userId=42", map[string]string{"Authorization": c.authz}))
			if c.reason != "" {
				if up.count() != 1 || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": c.reason}) != 1 {
					t.Fatalf("proxied %d, want 1 under %s", up.count(), c.reason)
				}
				for _, p := range V1ImagesKeyPorts {
					if n := keyPortCount(t, reg, p, V1ImagesKeyPortDecided) + keyPortCount(t, reg, p, V1ImagesKeyPortHandedBack); n != 0 {
						t.Fatalf("%s counted %v with its switch off, want 0", p, n)
					}
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || w.Body.String() != emptyV1Body || rec.last() != c.query {
				t.Fatalf("code %d proxied %d body %q feed query %q, want 200 0 %q %q", w.Code, up.count(), w.Body.String(), rec.last(), emptyV1Body, c.query)
			}
			for name, want := range map[string]string{
				// PublicEndpoint's credentialed arm: the header is there, whatever it resolved to.
				"Cache-Control": "max-age=0, private, no-cache",
				"Vary":          "Authorization, Cookie",
				"Content-Type":  "application/json; charset=utf-8",
				ServedByHeader:  ServedByGo,
			} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s %q, want %q", name, got, want)
				}
			}
			if n := keyPortCount(t, reg, c.port, V1ImagesKeyPortDecided); n != 1 {
				t.Fatalf("%s decided %v, want 1", c.port, n)
			}
		})
	}
}

// A port still hands back what it cannot decide, counted handed-back: here a key short of the scope
// under report whose session user the cache does not hold (`session-cache-miss`).
func TestServeV1ImagesKeyPortsCountHandBacks(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, _ := serveV1ImagesServer(t, reg, true)
	s.computeV1Fn = nil
	resolver, _ := bearerResolver(t)
	s.Resolver, s.V1, s.ServeV1ImagesBearer = resolver, keyedV1Deps(&recordingFeed{}), true
	s.ServeV1ImagesKeyScope, s.RestScopeEnforce = true, "report"
	putShortKey(t, resolver)
	resolver.Sessions.Redis.(*testkit.Redis).DelKey("session:data2:42")
	s.ServeV1ImagesHTTP(httptest.NewRecorder(), v1Request("/api/v1/images?userId=42", map[string]string{"Authorization": "Bearer k-user-read"}))
	if up.count() != 1 || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": "session-cache-miss"}) != 1 {
		t.Fatalf("proxied %d, want 1 under session-cache-miss", up.count())
	}
	if n := keyPortCount(t, reg, V1ImagesKeyPortScope, V1ImagesKeyPortHandedBack); n != 1 {
		t.Fatalf("key-scope handed-back %v, want 1", n)
	}
}

// Regression: a moderator's key that is not a full-scope personal key was handed back
// (`v1-images-key-scoped-moderator`, `v1-images-key-scope-moderator` under the key-scope port), and with
// the route's hand-back off (its Node implementation deleted) that was the 503 on every such request.
// applySessionScope withholds the moderator flag from such a key, so it is answered here as the plain
// user: the page a non-moderator's scoped key reads (scopedFeedQuery: no owner's view, no moderator's),
// with the hand-back off and nothing proxied.
func TestServeV1ImagesScopedModeratorKeyServedAsPlainUser(t *testing.T) {
	for _, c := range []struct {
		name, key, enforce string
		keyScope           bool
		port               string // the key port counted decided ("" = none)
	}{
		{"a MediaRead key", "k-media-read", "", false, ""},
		{"a key short of the scope, report", "k-user-read", "report", true, V1ImagesKeyPortScope},
		{"a key short of the scope, off", "k-user-read", "off", true, V1ImagesKeyPortScope},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			s.HandBackOff = map[string]bool{EndpointV1Images: true}
			resolver, _ := bearerResolver(t)
			putShortKey(t, resolver)
			// User 42, whose keys these are, is a moderator.
			resolver.Sessions.Redis.(*testkit.Redis).SetString("session:data2:42", mustMsgpack(t, map[string]any{"id": 42, "username": "mod-a", "isModerator": true}))
			rec := &recordingFeed{}
			s.Resolver, s.V1, s.ServeV1ImagesBearer = resolver, keyedV1Deps(rec), true
			s.ServeV1ImagesKeyScope, s.RestScopeEnforce = c.keyScope, c.enforce
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, v1Request("/api/v1/images?userId=42", map[string]string{"Authorization": "Bearer " + c.key}))
			if w.Code != http.StatusOK || up.count() != 0 || w.Body.String() != emptyV1Body {
				t.Fatalf("code %d proxied %d body %q (hand-back reason %q), want 200 0 %q", w.Code, up.count(), w.Body.String(), w.Header().Get("X-Feed-Go-Handback-Reason"), emptyV1Body)
			}
			if got := rec.last(); got != scopedFeedQuery {
				t.Fatalf("feed query %q, want the plain scoped viewer's %q", got, scopedFeedQuery)
			}
			if c.port != "" {
				if n := keyPortCount(t, reg, c.port, V1ImagesKeyPortDecided); n != 1 {
					t.Fatalf("%s decided %v, want 1", c.port, n)
				}
			}
		})
	}
}

func mustMsgpack(t *testing.T, v any) []byte {
	t.Helper()
	b, err := msgpack.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
