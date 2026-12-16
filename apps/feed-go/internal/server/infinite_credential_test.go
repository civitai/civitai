package server

import (
	"context"
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// keyScopeMessage is enforceTokenScope's FORBIDDEN message (src/server/services/oauth/enforce-token-scope.ts).
const keyScopeMessage = "Your API key does not have the required scope for this action"

// credentialResolver is a Resolver with API keys on over an in-memory principal cache holding one key
// per case below, and the session entries of their users: 42 (viewer-a), 77 (a moderator) and 66 (a
// banned user). Every scope is a literal TokenScope value (packages/civitai-auth/src/token-scope.ts).
func credentialResolver(t *testing.T) *auth.Resolver {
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
	key := func(name string, id, userID, scope int, typ string, clientID any) {
		sum := sha512.Sum512([]byte(name + bearerTestSecret))
		put("packed:caches:api-key-principal:"+hex.EncodeToString(sum[:]), map[string]any{"apiKey": map[string]any{
			"id": id, "userId": userID, "tokenScope": scope, "tokenScopeWide": scope, "lastUsedAt": now.Add(-time.Minute),
			"buzzLimit": nil, "clientId": clientID, "type": typ, "expiresAt": nil,
		}})
	}
	key("k-full-user", 1, 42, 33554431, "User", nil)      // TokenScope.Full: the one key with a session's views
	key("k-media-read", 2, 42, 32, "User", nil)           // MediaRead alone
	key("k-read-only", 3, 42, 10701093, "User", nil)      // TokenScopePresets.ReadOnly (holds MediaRead)
	key("k-system-full", 4, 42, 33554431, "System", nil)  // a System key holding Full
	key("k-full-plus", 5, 42, 67108863, "User", nil)      // Full | AppBlocksSubmit: not exactly Full
	key("k-models-read", 6, 42, 4, "User", nil)           // ModelsRead alone: no MediaRead
	key("k-ai-services", 7, 42, 16384, "User", nil)       // AIServicesRead alone (the REST images route's other scope)
	key("k-read-no-media", 8, 42, 261, "User", nil)       // UserRead | ModelsRead | ArticlesRead
	key("k-mod-media", 9, 77, 32, "User", nil)            // a moderator's MediaRead key
	key("k-mod-models", 10, 77, 4, "User", nil)           // a moderator's key without MediaRead
	key("k-banned-models", 11, 66, 4, "User", nil)        // a banned user's key without MediaRead
	key("k-oauth", 12, 42, 32, "User", "client-1")        // an OAuth client's key (never cached by the app)
	key("k-client-creds", 13, 42, 268435488, "User", nil) // a client-credentials bit (1<<28) | MediaRead: no session
	key("k-runner", 14, 42, 8589934624, "User", nil)      // RUNNER_ONLY_SCOPES (1<<33) | MediaRead: no session
	key("k-mod-full", 15, 77, 33554431, "User", nil)      // a moderator's full-scope personal key: the session's views
	put("session:data2:42", map[string]any{"id": 42, "username": "viewer-a"})
	put("session:data2:77", map[string]any{"id": 77, "username": "mod-b", "isModerator": true})
	put("session:data2:66", map[string]any{"id": 66, "username": "banned-c", "bannedAt": "2026-01-01T00:00:00.000Z"})
	packed := &hydrate.PackedReader{Redis: cache}
	return &auth.Resolver{
		Sessions:    packed,
		CookieNames: auth.FixedCookieNames("__Secure-civ-token"),
		APIKeys:     &auth.APIKeys{Cache: packed, Secret: bearerTestSecret, Now: func() time.Time { return now }},
	}
}

func infiniteKeyRequest(authorization string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/api/trpc/"+ProcedureInfinite+"?input="+url.QueryEscape(`{"json":{"limit":10}}`), nil)
	r.Header.Set("Authorization", authorization)
	return r
}

// FEED_GO_INFINITE_SERVE_CREDENTIAL: image.getInfinite decides every cached API key as the app does.
// createContext resolves the key's user (getServerAuthSession, scope 'defer': no REST scope), then
// enforceTokenScope lets TokenScope.Full through and refuses any other key without MediaRead (the
// procedure's requiredScope) with a FORBIDDEN, and the handler reads with credentialViews: the owner's
// and moderator's views only for a full-scope personal key. So:
//   - a full-scope personal key: its user as the viewer (the session's views);
//   - any other key holding MediaRead (MediaRead alone, the ReadOnly preset, a System key holding Full,
//     Full plus an opt-in bit): its user as KeyUser, Viewer nil;
//   - any other key without MediaRead: the FORBIDDEN, whoever its user is (a moderator too), except a
//     key that is no session (a banned user's: signed out, as tRPC never sees a token scope then);
//   - a moderator's key holding MediaRead: its user without moderator rights (withModeratorRightsFor;
//     its system-account exception is id -1, which no cached key reaches);
//   - an OAuth client's key: still `bearer-key-uncacheable` (Node writes its scope-usage audit row).
//
// With the switch off every key but the full one stays `bearer-scoped-key`.
func TestInfiniteServeCredentialViewer(t *testing.T) {
	key42 := &feed.Viewer{ID: 42, IsModerator: false, CanSeeSongs: true}
	forbidden := nodeanswer.Answer{Kind: nodeanswer.InfiniteKeyScope, Status: 403, TRPCCode: "FORBIDDEN", TRPCMessage: keyScopeMessage}
	for _, c := range []struct {
		name, key string
		on        bool
		viewer    *feed.Viewer // want req.Viewer
		username  string       // want req.ViewerUsername
		keyUser   *feed.Viewer // want req.KeyUser
		reason    string       // want fallback reason ("" = none)
		answer    *nodeanswer.Answer
	}{
		{"full-scope personal key", "k-full-user", true, key42, "viewer-a", nil, "", nil},
		{"MediaRead alone", "k-media-read", true, nil, "", key42, "", nil},
		{"ReadOnly preset", "k-read-only", true, nil, "", key42, "", nil},
		{"System key holding Full", "k-system-full", true, nil, "", key42, "", nil},
		{"Full plus AppBlocksSubmit", "k-full-plus", true, nil, "", key42, "", nil},
		{"ModelsRead alone", "k-models-read", true, nil, "", nil, "infinite-key-scope", &forbidden},
		{"AIServicesRead alone", "k-ai-services", true, nil, "", nil, "infinite-key-scope", &forbidden},
		{"read scopes without MediaRead", "k-read-no-media", true, nil, "", nil, "infinite-key-scope", &forbidden},
		{"moderator, MediaRead", "k-mod-media", true, nil, "", &feed.Viewer{ID: 77, IsModerator: false, CanSeeSongs: true}, "", nil},
		{"moderator, no MediaRead", "k-mod-models", true, nil, "", nil, "infinite-key-scope", &forbidden},
		{"banned user, no MediaRead", "k-banned-models", true, nil, "", nil, "", nil},
		{"OAuth client key", "k-oauth", true, nil, "", nil, "bearer-key-uncacheable", nil},
		{"switch off: MediaRead alone", "k-media-read", false, nil, "", nil, "bearer-scoped-key", nil},
		{"switch off: ModelsRead alone", "k-models-read", false, nil, "", nil, "bearer-scoped-key", nil},
		{"switch off: full-scope personal key", "k-full-user", false, key42, "viewer-a", nil, "", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := &Server{Resolver: credentialResolver(t), Infinite: &feed.InfiniteDeps{}, Music: &stubUserFlag{on: true},
				InfiniteServeCredential: c.on}
			req, _, _, err := s.prepareInfiniteViewer(context.Background(), infiniteKeyRequest("Bearer "+c.key))
			if got := fallback.Reason(err); got != c.reason {
				t.Fatalf("reason %q (%v), want %q", got, err, c.reason)
			}
			if c.reason == "" && err != nil {
				t.Fatalf("err %v, want none", err)
			}
			a, marked := nodeanswer.From(err)
			if (c.answer != nil) != marked || (c.answer != nil && !reflect.DeepEqual(a, *c.answer)) {
				t.Fatalf("answer %+v (marked %v), want %+v", a, marked, c.answer)
			}
			if err != nil {
				return
			}
			if !reflect.DeepEqual(req.Viewer, c.viewer) || req.ViewerUsername != c.username || !reflect.DeepEqual(req.KeyUser, c.keyUser) {
				t.Fatalf("viewer %+v %q, key user %+v; want %+v %q, %+v", req.Viewer, req.ViewerUsername, req.KeyUser,
					c.viewer, c.username, c.keyUser)
			}
		})
	}
}

// The FORBIDDEN is written as the app's tRPC route writes it for one unbatched query (the envelope,
// status 403, code -32003) and never proxied; with the switch off the key is the `bearer-scoped-key`
// hand-back.
func TestInfiniteServeCredentialForbiddenAnswered(t *testing.T) {
	rt := malformedRoute{EndpointInfinite, ProcedureInfinite, func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeInfiniteHTTP(w, r) }}
	for _, c := range []struct {
		name string
		key  string
		on   bool
	}{
		{"ModelsRead alone", "k-models-read", true},
		{"switch off", "k-models-read", false},
	} {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s := malformedServer(reg, false, up)
		s.Resolver = credentialResolver(t)
		s.InfiniteServeCredential = c.on
		r := methodRequest(http.MethodGet, "/api/trpc/"+ProcedureInfinite+"?input="+url.QueryEscape(`{"json":{"limit":10}}`), nil,
			map[string]string{"Origin": "https://site.example", "Authorization": "Bearer " + c.key})
		w := httptest.NewRecorder()
		rt.serve(s, w, r)
		if c.on {
			checkFixed(t, c.name, reg, rt, w, up, 403, trpcErrorBody(keyScopeMessage, -32003, "FORBIDDEN", 403, ProcedureInfinite))
		} else {
			checkHandedBack(t, c.name, reg, rt, w, up, "bearer-scoped-key")
		}
	}
}
