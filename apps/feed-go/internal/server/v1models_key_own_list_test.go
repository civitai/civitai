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
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION: a public list request whose API credential stands
// for no session (a key with no ApiKey row decided as signed out, FEED_GO_V1_ANSWER_UNKNOWN_KEY; a
// banned user's full key; a token getSessionFromBearerToken answers with no session) and whose query
// names an own list. MixedAuthEndpoint's getApiAuthSession gives the handler no user, so:
//
//   - `favorites` or `hidden` named, whatever the value (authedOnlyOptions over Object.keys(req.query),
//     src/pages/api/v1/models/index.ts:74-80): the 401 `{"error":"Unauthorized"}`;
//   - `followed` alone: not an authedOnlyOption, so the handler searches signed out.
//
// A credential that stands for a user (a scoped key, an OAuth client's key) is not decided here: its
// 401 depends on the user's scope. Off, each is the `v1-models-key-own-list` hand-back it always was.
// The live shape is `limit=1&favorites=…&token=<unknown>`, which Node answers 401 (sampled traces).

// setServerSwitch turns on the Server field named name, when it exists (read by name, so this file
// compiles where the switch does not exist yet: the request is then handed back as before).
func setServerSwitch(s *Server, name string, on bool) {
	if f := reflect.ValueOf(s).Elem().FieldByName(name); f.IsValid() && f.Kind() == reflect.Bool {
		f.SetBool(on)
	}
}

func TestServeV1ModelsKeyOwnListNoSession(t *testing.T) {
	const list = "/api/v1/models?limit=1"
	// An OAuth client's Access token: its ApiKey row exists, so it stands for a user (class uncacheable
	// with FEED_GO_V1_MODELS_SERVE_OAUTH_KEY).
	access := []any{81, 62, auth.ScopeReadOnly, nil, time.Now().Add(-10 * time.Minute), nil, "client-1", "Access", time.Now().Add(time.Hour)}
	type keyRow = []any
	for _, c := range []struct {
		name, target, auth string
		on, ownList        bool
		status             int    // 401 answered here, 200 computed signed out, 418 handed back
		reason             string // the fallback counted (401 and 418)
		// row is the primary's ApiKey row for a key the principal cache does not hold (nil: none);
		// oauth and provider are FEED_GO_V1_MODELS_SERVE_OAUTH_KEY and _SERVE_KEY_PROVIDER.
		row             keyRow
		oauth, provider bool
	}{
		{"unknown key in the header, favorites", list + "&favorites=true", "k-unknown", true, false, 401, "v1-models-own-list-key-no-session", nil, false, false},
		{"unknown ?token=, favorites (the live shape)", list + "&favorites=true&token=k-unknown", "", true, false, 401, "v1-models-own-list-key-no-session", nil, false, false},
		{"unknown key, hidden=false: the key is named", list + "&hidden=false", "k-unknown", true, false, 401, "v1-models-own-list-key-no-session", nil, false, false},
		{"unknown key, followed alone: signed out", list + "&followed=true", "k-unknown", true, false, 200, "", nil, false, false},
		{"a banned user's full key, hidden", list + "&hidden=true", "k-banned", true, false, 401, "v1-models-own-list-key-no-session", nil, false, false},
		{"own lists on beside it: the same 401", list + "&favorites=1", "k-unknown", true, true, 401, "v1-models-own-list-key-no-session", nil, false, false},
		// Controls: a key that stands for a user is not decided here; off, nothing changes.
		{"a scoped key (a user), own lists off: still handed back", list + "&hidden=true", "k-read", true, false, 418, "v1-models-key-own-list", nil, false, false},
		{"off: unknown key, favorites", list + "&favorites=true", "k-unknown", false, false, 418, "v1-models-key-own-list", nil, false, false},
		{"off: unknown key, followed", list + "&followed=true", "k-unknown", false, false, 418, "v1-models-key-own-list", nil, false, false},
		{"off: a banned user's full key", list + "&hidden=true", "k-banned", false, false, 418, "v1-models-key-own-list", nil, false, false},
		// A per-provider download token (`:`): no session without a lookup (class other).
		{"a provider token as ?token=, favorites", list + "&token=prov:secret&favorites=true", "", true, false, 401, "v1-models-own-list-key-no-session", nil, false, true},
		{"off: a provider token, favorites", list + "&token=prov:secret&favorites=true", "", false, false, 418, "v1-models-key-own-list", nil, false, true},
		// Control: an OAuth client's key stands for a user, whose scope decides Node's 401.
		{"an OAuth Access token, favorites: still handed back", list + "&favorites=true", "k-oauth", true, false, 418, "v1-models-key-own-list", access, true, false},
		{"an OAuth Access token, hidden=false: still handed back", list + "&hidden=false", "k-oauth", true, false, 418, "v1-models-key-own-list", access, true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			resolver, _ := v1BearerResolver(t)
			resolver.APIKeys.Primary = noKeyRows(&atomic.Int32{})
			if c.row != nil {
				resolver = oauthKeyResolver(t, c.row)
			}
			s.Resolver, s.V1ModelsServeCredential, s.V1AnswerUnknownKey, s.V1ListSignedIn = resolver, true, true, true
			s.V1ModelsServeOAuthKey, s.V1ModelsServeKeyProvider = c.oauth, c.provider
			s.V1ModelsServeOwnList, s.RestScopeEnforce = c.ownList, "enforce"
			setServerSwitch(s, "V1ModelsAnswerKeyOwnListNoSession", c.on)
			// The route's own parse of the query (after the stubbed compute) reads `followed` alone from a
			// caller with no user under its own switch, on here.
			cfg := v1models.Config{BaseURL: "https://s.example"}
			withV1Switch(&cfg, "ServeFollowedSignedOut")
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: cfg}}
			var signedOut []bool
			inner := s.computeV1ModelsFn
			s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
				signedOut = append(signedOut, listSignedOut(ctx) && !listOwnList(ctx) && listViewer(ctx) == nil)
				return inner(ctx, r)
			}
			req := v1Request(c.target, nil)
			if c.auth != "" {
				req.Header.Set("Authorization", "Bearer "+c.auth)
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, req)
			switch c.status {
			case http.StatusUnauthorized:
				if w.Code != http.StatusUnauthorized || up.count() != 0 || *computes != 0 || w.Body.String() != `{"error":"Unauthorized"}` {
					t.Fatalf("code=%d body=%q proxied=%d computes=%d, want Node's 401 answered here", w.Code, w.Body.String(), up.count(), *computes)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || w.Header().Get("Vary") != "Authorization, Cookie" || w.Header().Get("Cache-Control") != privateCacheControl {
					t.Fatalf("served-by %q Vary %q Cache-Control %q, want Go's, with the credentialed headers",
						w.Header().Get(ServedByHeader), w.Header().Get("Vary"), w.Header().Get("Cache-Control"))
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_requests_total", map[string]string{"mode": "serve", "outcome": OutcomeFixedAnswer}); n != 1 {
					t.Fatalf("requests{fixed_answer} = %v, want 1", n)
				}
			case http.StatusTeapot:
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
					t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": c.reason}); n != 1 {
					t.Fatalf("fallback{%s} = %v, want 1", c.reason, n)
				}
			default:
				if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 || len(signedOut) != 1 || !signedOut[0] {
					t.Fatalf("code=%d proxied=%d computes=%d signedOut=%v, want 200, 0, 1, [true] (no viewer, no own-list mark)",
						w.Code, up.count(), *computes, signedOut)
				}
			}
		})
	}
}
