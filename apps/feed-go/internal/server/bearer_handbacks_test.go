package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The API-key hand-backs the public image feed and `/api/v1/models/{id}` still made with every earlier
// switch on: an unknown key and a key the app never caches on image.getInfinite
// (FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY, FEED_GO_INFINITE_SERVE_OAUTH_KEY), and a latin-1 bearer and a
// key the app never caches on `[id]` (FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1,
// FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY).

const allowedOrigin = "https://site.example"

// infiniteUnknownKeyServer is pathsServer (both credential switches on, as live) over a primary that
// has no ApiKey row for any key, with FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY as on.
func infiniteUnknownKeyServer(t *testing.T, reg *prometheus.Registry, on bool, up http.Handler) (*Server, *pathsCapture, *atomic.Int32) {
	t.Helper()
	s, got := pathsServer(t, reg, true, true, up)
	reads := &atomic.Int32{}
	s.Resolver.APIKeys.Primary = noKeyRows(reads)
	s.InfiniteAnswerUnknownKey = on
	return s, got, reads
}

// FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY: an API key with no ApiKey row is no session in the app
// (getSessionFromBearerToken's null; resolveSession reads no cookie after it; createContext's
// isBearerAuth is false), so on an allowed Origin the request is the signed-out one, and on a foreign
// Origin or none it is isAcceptableOrigin's 401. Off: today's `bearer-key-unknown` hand-back. Red before
// the change: `bearer-key-unknown` with the switch on too.
func TestInfiniteAnswerUnknownKeyRoute(t *testing.T) {
	signedOut := pathsWant{status: 200}
	refused := pathsWant{status: 401, body: infiniteOriginBody}
	unknown := pathsWant{status: 418, reason: "bearer-key-unknown"}
	for _, c := range []struct {
		name    string
		headers map[string]string
		on, off pathsWant
	}{
		{"allowed Origin", map[string]string{"Origin": allowedOrigin}, signedOut, unknown},
		{"allowed Origin, session cookie: the bearer's null is final", map[string]string{"Origin": allowedOrigin, "Cookie": "__Secure-civ-token=x"}, signedOut, unknown},
		{"foreign Origin", map[string]string{"Origin": "https://elsewhere.example"}, refused, unknown},
		{"no Origin", map[string]string{}, refused, unknown},
	} {
		for _, on := range []bool{true, false} {
			want := c.off
			if on {
				want = c.on
			}
			name := c.name + map[bool]string{true: " / on", false: " / off"}[on]
			t.Run(name, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				up := &proxyRecorder{}
				s, got, reads := infiniteUnknownKeyServer(t, reg, on, up)
				headers := map[string]string{"Authorization": "Bearer k-unknown"}
				for k, v := range c.headers {
					headers[k] = v
				}
				r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil, headers)
				w := httptest.NewRecorder()
				infiniteRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
				if reads.Load() == 0 {
					t.Fatalf("%s: the primary was never read: not the miss fill's decision", name)
				}
			})
		}
	}
}

// The request an unknown key is computed as is exactly the no-credential request's: the same prepared
// feed request and no session user. Off, the hand-back. A different key failure stays its own.
func TestInfiniteUnknownKeyIsTheSignedOutRequest(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _ := infiniteUnknownKeyServer(t, reg, true, &proxyRecorder{})
	keyReq, keyUser, keyIsKeyUser, err := s.prepareInfiniteViewer(context.Background(), infiniteKeyRequest("Bearer k-unknown"))
	if err != nil {
		t.Fatalf("unknown key: %v (%q)", err, fallback.Reason(err))
	}
	plain := infiniteKeyRequest("")
	plain.Header.Del("Authorization")
	plainReq, plainUser, plainIsKeyUser, err := s.prepareInfiniteViewer(context.Background(), plain)
	if err != nil {
		t.Fatalf("no credential: %v", err)
	}
	if keyUser != nil || plainUser != nil || keyIsKeyUser || plainIsKeyUser {
		t.Fatalf("users %+v %v, %+v %v; want none", keyUser, keyIsKeyUser, plainUser, plainIsKeyUser)
	}
	if !reflect.DeepEqual(keyReq, plainReq) {
		t.Fatalf("unknown key's request %+v, the no-credential one %+v", keyReq, plainReq)
	}
	s.InfiniteAnswerUnknownKey = false
	if _, _, _, err := s.prepareInfiniteViewer(context.Background(), infiniteKeyRequest("Bearer k-unknown")); fallback.Reason(err) != "bearer-key-unknown" {
		t.Fatalf("off: %v, want bearer-key-unknown", err)
	}
	// Each route's own switch: model.getAll's does not decide image.getInfinite's key, nor the reverse.
	s.GetAllAnswerUnknownKey = true
	if _, _, err := s.keyScopeViewer(context.Background(), infiniteKeyRequest("Bearer k-unknown"), EndpointInfinite); fallback.Reason(err) != "bearer-key-unknown" {
		t.Fatalf("getAll's switch on image.getInfinite: %v, want bearer-key-unknown", err)
	}
	s.GetAllAnswerUnknownKey, s.InfiniteAnswerUnknownKey = false, true
	if _, _, err := s.keyScopeViewer(context.Background(), getAllKeyRequest("Bearer k-unknown"), EndpointModelGetAll); fallback.Reason(err) != "bearer-key-unknown" {
		t.Fatalf("image.getInfinite's switch on model.getAll: %v, want bearer-key-unknown", err)
	}
	// A key never read (no primary) is not an unknown key.
	s.Resolver.APIKeys.Primary = nil
	if _, _, _, err := s.prepareInfiniteViewer(context.Background(), infiniteKeyRequest("Bearer k-unknown")); fallback.Reason(err) != "bearer-key-cache-miss" {
		t.Fatalf("no primary: %v, want bearer-key-cache-miss", err)
	}
}

// oauthRowDB is a primary whose ApiKey read returns row for any key the principal cache does not hold.
func oauthRowDB(row []any) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(apiKeyColumns, row), nil
	}}}}
}

// FEED_GO_INFINITE_SERVE_OAUTH_KEY (with FEED_GO_INFINITE_SERVE_CREDENTIAL): a key the app never caches,
// read from its primary row as getSessionFromBearerToken reads it, then decided as createContext and
// enforceTokenScope decide it:
//   - without MediaRead: enforceTokenScope's 403, thrown before the audit emit (a refused call records
//     nothing), on an allowed Origin and a foreign one (the key stands for a session: isBearerAuth);
//   - an OAuth client's key holding MediaRead: handed back `infinite-oauth-audit` (the app writes the
//     external-OAuth scope-usage audit row after the call), on any Origin;
//   - an `Access` token with no client holding MediaRead: subject `apiKey`, no audit row: served as a
//     key user (neither the owner's nor the moderator's view);
//   - a key that stands for no session (a banned user's, a client-credentials token): signed out on an
//     allowed Origin, as Node's null session is.
//
// Off, or with the credential switch off: today's `bearer-key-uncacheable`. Red before the change:
// `bearer-key-uncacheable` in every case.
func TestInfiniteServeOAuthKeyRoute(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	key42 := &feed.Viewer{ID: 42, IsModerator: false, CanSeeSongs: true}
	forbidden := pathsWant{status: 403, body: infiniteForbiddenBody}
	audit := pathsWant{status: 418, reason: ReasonInfiniteOAuthAudit}
	uncacheable := pathsWant{status: 418, reason: "bearer-key-uncacheable"}
	for _, c := range []struct {
		name                  string
		row                   []any
		allowed, foreign, off pathsWant
	}{
		{"OAuth client, MediaRead", []any{91, 42, auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil},
			audit, audit, uncacheable},
		{"OAuth client, ReadOnly preset (holds MediaRead)", []any{92, 42, auth.ScopeReadOnly, nil, fresh, nil, "client-1", "Access", nil},
			audit, audit, uncacheable},
		{"OAuth client, Full", []any{93, 42, auth.ScopeFull, nil, fresh, nil, "client-1", "User", nil},
			audit, audit, uncacheable},
		{"OAuth client, ModelsRead alone", []any{94, 42, int64(4), nil, fresh, nil, "client-1", "Access", nil},
			forbidden, forbidden, uncacheable},
		{"OAuth client of a moderator, ModelsRead alone", []any{95, 77, int64(4), nil, fresh, nil, "client-1", "Access", nil},
			forbidden, forbidden, uncacheable},
		{"Access token, no client, MediaRead", []any{96, 42, auth.ScopeMediaRead, nil, fresh, nil, nil, "Access", nil},
			pathsWant{status: 200, keyUser: key42}, pathsWant{status: 200, keyUser: key42}, uncacheable},
		{"Access token of a moderator, no client, MediaRead: no moderator rights", []any{97, 77, auth.ScopeMediaRead, nil, fresh, nil, nil, "Access", nil},
			pathsWant{status: 200, keyUser: &feed.Viewer{ID: 77, IsModerator: false, CanSeeSongs: true}},
			pathsWant{status: 200, keyUser: &feed.Viewer{ID: 77, IsModerator: false, CanSeeSongs: true}}, uncacheable},
		{"OAuth client of a banned user, ModelsRead: no session", []any{98, 66, int64(4), nil, fresh, nil, "client-1", "Access", nil},
			pathsWant{status: 200}, pathsWant{status: 401, body: infiniteOriginBody}, uncacheable},
		{"OAuth client-credentials token: no session", []any{99, 42, auth.ScopeClientCredentialsOnly | auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil},
			pathsWant{status: 200}, pathsWant{status: 401, body: infiniteOriginBody}, uncacheable},
	} {
		for _, sw := range []struct {
			label       string
			cred, oauth bool
			origin      string
		}{
			{"allowed Origin", true, true, allowedOrigin},
			{"foreign Origin", true, true, "https://elsewhere.example"},
			{"switch off", true, false, allowedOrigin},
			{"credential switch off", false, true, allowedOrigin},
		} {
			want := c.off
			switch {
			case !sw.cred || !sw.oauth:
			case sw.origin == allowedOrigin:
				want = c.allowed
			default:
				want = c.foreign
			}
			name := c.name + " / " + sw.label
			t.Run(name, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				up := &proxyRecorder{}
				s, got := pathsServer(t, reg, sw.cred, true, up)
				db := oauthRowDB(c.row)
				s.Resolver.APIKeys.Primary = db
				s.InfiniteServeOAuthKey = sw.oauth
				r := methodRequest(http.MethodGet, infiniteTarget(`{"json":{"limit":10}}`), nil,
					map[string]string{"Origin": sw.origin, "Authorization": "Bearer k-cold-oauth"})
				w := httptest.NewRecorder()
				infiniteRoute.serve(s, w, r)
				want.check(t, name, reg, w, up, got)
				if len(db.Calls) == 0 {
					t.Fatalf("%s: the primary was never read", name)
				}
			})
		}
	}
}

// keyScopeViewer reads a key the app never caches only on image.getInfinite: on model.getAll the same
// key stays `bearer-key-uncacheable` with every switch on.
func TestInfiniteServeOAuthKeyOnlyOnItsRoute(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _ := pathsServer(t, reg, true, true, &proxyRecorder{})
	s.GetAllServeCredential, s.InfiniteServeOAuthKey = true, true
	s.Resolver.APIKeys.Primary = oauthRowDB([]any{96, 42, auth.ScopeFull, nil, time.Now().Add(-10 * time.Minute), nil, nil, "Access", nil})
	if _, _, err := s.keyScopeViewer(context.Background(), getAllKeyRequest("Bearer k-cold-oauth"), EndpointModelGetAll); fallback.Reason(err) != "bearer-key-uncacheable" {
		t.Fatalf("model.getAll: %v, want bearer-key-uncacheable", err)
	}
	// Positive control: the same key on image.getInfinite is decided.
	if _, keyUser, err := s.keyScopeViewer(context.Background(), infiniteKeyRequest("Bearer k-cold-oauth"), EndpointInfinite); err != nil || !keyUser {
		t.Fatalf("image.getInfinite: key user %v, %v; want a key user", keyUser, err)
	}
}

// v1IDResponse is one `[id]` request's answer through the public route, FEED_GO_V1_BEARER_AUTH on.
func v1IDResponse(t *testing.T, s *Server, authorization string) *httptest.ResponseRecorder {
	t.Helper()
	req := v1Request("/api/v1/models/42", map[string]string{"Authorization": authorization})
	w := httptest.NewRecorder()
	v1Handler(s, "/api/v1/models/42")(w, req)
	return w
}

// v1IDServer is serveV1Server with the `[id]` credential read on over v1BearerResolver, a primary
// answering every key the cache does not hold with row (nil: no row), and the unknown-key answer on.
func v1IDServer(t *testing.T, reg *prometheus.Registry, row []any) (*Server, *v1Upstream, *testkit.DB) {
	t.Helper()
	s, up, _ := serveV1Server(t, reg, true)
	resolver, _ := v1BearerResolver(t)
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
			if row == nil {
				return testkit.NewRows(apiKeyColumns), nil
			}
			return testkit.NewRows(apiKeyColumns, row), nil
		}},
		{Match: `FROM "app_blocks"`, Rows: func(args []any) (*testkit.Rows, error) {
			if len(args) == 1 && args[0] == "client-with-block" {
				return testkit.NewRows([]string{"?column?"}, []any{1}), nil
			}
			return testkit.NewRows([]string{"?column?"}), nil
		}},
	}}
	resolver.APIKeys.Primary = db
	s.Resolver, s.V1BearerAuth, s.V1AnswerUnknownKey, s.V1ModelsIDServeBearerSpace = resolver, true, true, true
	return s, up, db
}

// FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1 and FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY on the public `[id]`
// route: a request withBlockScope hands to PublicEndpoint (Node then forwards it to this service as the
// anonymous request) is answered here with exactly the answer a decided credential already gets (a
// cached read-only key's: the same status, body and every header), and the rest is handed back under
// its reason. Off, today's hand-backs. Red before the change: every on case was handed back.
func TestServeV1ModelsIDLatin1AndOAuthKey(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	noBlock := []any{81, 62, auth.ScopeReadOnly, nil, fresh, nil, "client-no-block", "Access", nil}
	withBlock := []any{82, 62, auth.ScopeReadOnly, nil, fresh, nil, "client-with-block", "Access", nil}
	devClient := []any{83, 62, auth.ScopeReadOnly, nil, fresh, nil, "appdev-62-my-app", "Access", nil}
	for _, c := range []struct {
		name          string
		authorization string
		row           []any
		latin1, oauth bool
		reason        string // "" = the decided credential's answer
	}{
		{"a trailing NBSP on a cached key", "Bearer k-read\xa0", nil, true, false, ""},
		{"a latin-1 byte no key holds: the unknown key", "Bearer k-r\xe9ad", nil, true, false, ""},
		{"latin-1 off", "Bearer k-read\xa0", nil, false, false, "bearer-malformed"},
		{"an OAuth client with no AppBlock", "Bearer k-cold", noBlock, false, true, ""},
		{"an OAuth client with an AppBlock", "Bearer k-cold", withBlock, false, true, "v1-models-block-oauth-app"},
		{"a dev-tunnel client", "Bearer k-cold", devClient, false, true, "v1-models-block-oauth-dev"},
		{"OAuth key off", "Bearer k-cold", noBlock, false, false, "bearer-key-uncacheable"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := v1IDServer(t, reg, c.row)
			s.V1ModelsIDServeBearerLatin1, s.V1ModelsIDServeOAuthKey = c.latin1, c.oauth
			w := v1IDResponse(t, s, c.authorization)
			if c.reason != "" {
				if w.Code != http.StatusTeapot || up.count() != 1 ||
					v1Count(t, reg, EndpointV1ModelsID, "feed_go_fallback_total", map[string]string{"reason": c.reason}) != 1 {
					t.Fatalf("code %d proxied %d, want handed back once as %s", w.Code, up.count(), c.reason)
				}
				return
			}
			ref, refUp, _ := v1IDServer(t, prometheus.NewRegistry(), nil)
			want := v1IDResponse(t, ref, "Bearer k-read")
			if want.Code != 200 || refUp.count() != 0 {
				t.Fatalf("reference: code %d proxied %d, want a served 200", want.Code, refUp.count())
			}
			if w.Code != want.Code || up.count() != 0 || w.Body.String() != want.Body.String() || !headersEqual(w.Header(), want.Header()) {
				t.Fatalf("code %d proxied %d body %q headers %v; want the decided credential's %d %q %v",
					w.Code, up.count(), w.Body, w.Header(), want.Code, want.Body, want.Header())
			}
		})
	}
}
