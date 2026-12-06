package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// API credentials on `POST /api/search/[...path]` (FEED_GO_SEARCH_SERVE_CREDENTIAL, default off).
//
// The route is MixedAuthEndpoint(handler, ['POST']) with no `scope` (src/pages/api/search/[...path].ts,
// src/server/utils/endpoint-helpers.ts). The wrapper picks the credentialed Vary and, for a credential,
// PRIVATE_CACHE_CONTROL, then resolves the session with getApiAuthSession({ whenBanned: 'refuse' }).
// A request with a bearer (readRequestBearerToken) gets its session from getSessionFromBearerToken
// alone, the cookies unread (get-server-auth-session.ts:67-85), which is what Resolver.Resolve does with
// API keys on (auth.resolveBearer):
//
//   - a full-scope personal key not issued to an OAuth client is its user, with a cookie session's
//     views: applySessionScope passes it (it holds TokenScope.Full) and withholds nothing, and
//     restModeratorViewer / restOwnerOrModeratorViewer keep the user and the moderator flag
//     (src/server/auth/rest-viewer.ts, full-user-credential.ts). The search runs as for that user's
//     cookie session: the same rate window (`user?.id`), viewer and browsing level;
//   - a banned or memorialized user's key, the moderation account's, a provider (`:`) or orchestrator
//     token, and a client-credentials or runner key are no session (bearer-token.ts): the search runs
//     signed out. A bearer session is never banned, so the wrapper's banned 403 never follows a key
//     (api-auth-session.ts:22);
//   - any other key (scoped, System, Full plus an opt-in bit) is `bearer-scoped-key`: with no `scope`
//     a key short of Full is anonymous under REST_SCOPE_ENFORCE=enforce and its user otherwise, and a
//     non-full key's user reads with no owner or moderator view while still keying the user's rate
//     window and browsing level. Handed back, unless FEED_GO_SEARCH_SERVE_SCOPED_KEY decides it under
//     REST_SCOPE_ENFORCE (searchResolve);
//   - a key with no ApiKey row (`bearer-key-unknown`) is signed out with
//     FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY (searchUnknownKey), else handed back;
//   - every key the resolver cannot decide keeps its own `bearer-*` hand-back (a cache miss, a revoked
//     or expiring key, a due lastUsedAt write without FEED_GO_BEARER_LAST_USED_WRITE, a system
//     account's write key, ...); with FEED_GO_BEARER_AUTH off every one is `bearer-token`;
//   - a key the principal cache never holds (an OAuth client's key, an `Access` token) is
//     `bearer-key-uncacheable`, unless FEED_GO_SEARCH_SERVE_OAUTH_KEY reads it from the primary and
//     decides it under REST_SCOPE_ENFORCE (searchResolve).
//
// An Authorization header with no token (no second space-separated part) is no bearer: Node reads the
// cookies, as Resolve does, and a `?token=` beside a header is never read. A `?token=` alone stays handed
// back (`bearer-query-token`): readRequestBearerToken skips the webhook token, which this service does
// not hold. tRPC's enforceTokenScope does not run on
// this REST route.

// searchPrivateCacheControl is MixedAuthEndpoint's Cache-Control for a credentialed request
// (PRIVATE_CACHE_CONTROL, src/server/middleware/middleware-utils.ts).
const searchPrivateCacheControl = "max-age=0, private, no-cache"

// searchCredential is the compute's credential check: nil for a request with no Authorization line and
// no `?token=`, or, on the public route with SearchServeCredential, for one whose Authorization header
// the compute's Resolve decides (above), a `?token=` beside it included. Otherwise the hand-back:
// `bearer-token` (the switch off, or a shadow sample, whose credential is redacted),
// `bearer-multiple-headers`, `bearer-query-token` (a `?token=` with no Authorization line).
func (s *Server) searchCredential(r *http.Request, serving bool) error {
	lines := len(r.Header.Values("Authorization"))
	query := auth.AnyQueryToken(r.URL.RawQuery)
	switch {
	case lines == 0 && !query:
		return nil
	case !serving || !s.SearchServeCredential:
		return fallback.New("bearer-token")
	case lines > 1:
		// Node keeps the first and discards the rest; a proxy in between may not. Not decided here.
		return fallback.New("bearer-multiple-headers")
	case lines == 0:
		// Only a `?token=`: readRequestBearerToken reads it unless it is the webhook token.
		return fallback.New("bearer-query-token")
	}
	// One Authorization line: readRequestBearerToken returns from the header branch (its token, or
	// none and the cookies) and never reads a `?token=` beside it.
	return nil
}

// searchRegionCredential decides a blocked region's request that searchRegionUndecided stopped at
// `credential`: errRegionBlocked when the wrapper passes it to the handler unchanged, whose 451 is then
// the answer (with the credentialed headers: writeSearchRegionBlocked); else the `region-blocked`
// hand-back, its safe detail naming why. Decided only on the public route with SearchServeCredential and
// SearchAnswerRegionBlocked, for one Authorization line carrying a bearer and no `?token=` (a header
// with no token reads the cookies, and a cookie session may be rolled or be a banned one's 403), when
// every other check searchRegionUndecided makes passes as for the request without its credential, and
// when the key's session resolves here: to a user who is not banned, to nobody, or to a key short of
// a cookie session's views (`bearer-scoped-key`: getApiAuthSession answers it anonymous or as its user,
// never refuses it, so the 451 follows either way). The key is read as the wrapper reads it (Resolve:
// with FEED_GO_BEARER_LAST_USED_WRITE a due lastUsedAt write is made, as getSessionFromBearerToken makes
// it). A shadow sample never resolves one.
func (s *Server) searchRegionCredential(r *http.Request) error {
	handBack := fallback.Safef("region-blocked", "%s", "credential")
	if !s.SearchServeCredential || !s.SearchAnswerRegionBlocked || isSampled(r.Context()) || s.Resolver == nil {
		return handBack
	}
	if len(r.Header.Values("Authorization")) != 1 || auth.AnyQueryToken(r.URL.RawQuery) || !auth.CarriesBearer(r) {
		return handBack
	}
	// The wrapper's other checks, read as for the request without its credential (a bearer's session
	// never reads the cookies).
	bare := r.Clone(r.Context())
	bare.Header.Del("Authorization")
	bare.Header.Del("Cookie")
	if why := searchRegionUndecided(bare); why != "" {
		return fallback.Safef("region-blocked", "%s", why)
	}
	// With SearchServeOAuthKey a key the app never caches is read too: its session resolves (to its user,
	// or to nobody under REST_SCOPE_ENFORCE=enforce), never refused, so the 451 follows (`bearer-scoped-key`).
	user, err := s.Resolver.ResolveWith(r.Context(), r, auth.ResolveOptions{Uncacheable: s.SearchServeOAuthKey})
	if auth.UnknownKey(err) {
		// No ApiKey row: getSessionFromBearerToken's null, so the wrapper passes the request on and the
		// 451 follows, with SearchAnswerUnknownKey (searchUnknownKey).
		if s.searchUnknownKey(err) == nil {
			return errRegionBlocked
		}
		return handBack
	}
	switch {
	case err == nil && (user == nil || !user.Banned):
		return errRegionBlocked
	case fallback.Reason(err) == "bearer-scoped-key":
		return errRegionBlocked
	}
	return handBack
}

// An API key with no ApiKey row (FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY; DESIGN.md §16.15). A
// principal-cache miss filled from the primary (FEED_GO_BEARER_KEY_MISS_FILL) that finds no row
// (auth.UnknownKey: an unknown key, a deleted one, an expired one) is a key getSessionFromBearerToken
// resolves to null (bearer-token.ts: `if (!apiKey) return null`). resolveSession returns that null
// without reading a cookie (get-server-auth-session.ts), getApiAuthSession passes it through
// (api-auth-session.ts: no `scope`, nothing banned), and the handler searches as a signed-out visitor.
// The wrapper's Vary and Cache-Control come from requestCarriesCallerCredentials, a header read that
// does not ask whether the key resolved, so the answer is the signed-out search with the credentialed
// headers (searchResponseHeaders), and for a blocked region the 451 with them (searchRegionCredential).
// Never a 401 or 403. A `?token=` never gets here: searchCredential hands it back unread
// (`bearer-query-token`), as it may be the webhook token, after which Node reads the cookies. A
// revocation tombstone (`bearer-key-revoked`), an expired cached entry (`bearer-key-expiry`), a key the
// app never caches (`bearer-key-uncacheable`), a miss never read (`bearer-key-cache-miss`) and a failed
// read (`bearer-key-miss-failed`) are not marked, and stay handed back.

// searchUnknownKey decides err, an API key with no ApiKey row (auth.UnknownKey), for
// FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY: nil (the request is signed out) with the switch on, err (handed
// back as before) off. Each is counted once (feed_go_v1_unknown_key_total{feed_endpoint="site-search"}:
// signed-out or off); any other err is returned untouched and not counted.
func (s *Server) searchUnknownKey(err error) error {
	if !auth.UnknownKey(err) {
		return err
	}
	outcome, out := V1UnknownKeySignedOut, error(nil)
	if !s.SearchAnswerUnknownKey {
		outcome, out = V1UnknownKeyOff, err
	}
	if s.Metrics != nil && s.Metrics.V1UnknownKey != nil {
		s.Metrics.V1UnknownKey.WithLabelValues(EndpointSearch, outcome).Inc()
	}
	return out
}

// searchResolve is the compute's session: the resolver's answer, and on the public route a key short of
// a full-scope personal key (the `bearer-scoped-key` hand-back carrying the key) decided as
// MixedAuthEndpoint and the handler decide it, when its switch is on:
//
//   - SearchServeOAuthKey: a key the app never caches (an OAuth client's key, an `Access` token), read
//     from its primary row (auth.ResolveOptions.Uncacheable) and marked Uncacheable;
//   - SearchServeScopedKey: a key the principal cache holds (a scoped key, a `System` key, a `User`
//     key holding Full plus another bit).
//
// Such a key is never isFullScopeUserKey, and the route passes no `scope`, so applySessionScope holds it
// to TokenScope.Full under the app's REST_SCOPE_ENFORCE (session-scope.ts, api-auth-session.ts):
//
//   - `enforce` and short of Full: the session is null and, `insufficient` defaulting to 'anonymous',
//     the search runs signed out (nil). Never refused;
//   - otherwise (`enforce` holding Full; `off` / `report`, where a short key is only logged): its user
//     with the moderator flag withheld (withholdsModerator, in every mode), on the session itself, so
//     the features and browsing level read a non-moderator too.
//
// Either user is a key user (keyUser): restOwnerOrModeratorViewer reads no one and restModeratorViewer
// withholds the moderator flag (sitesearch.Session.KeyUser). withholdsModerator's one exception, the
// system user (-1) on its own keys, never reaches this: the principal read refuses a userId below 1
// (`bearer-key-cache-shape`). A key that stands for no session is already signed out, and every other
// key keeps its own hand-back: a due lastUsedAt write without FEED_GO_BEARER_LAST_USED_WRITE, an
// expiring key, and so on. With its switch off, or on a shadow sample (whose credential is redacted
// before this), a key never cached is `bearer-key-uncacheable` and a cached one `bearer-scoped-key`.
func (s *Server) searchResolve(ctx context.Context, r *http.Request, serving bool) (user *auth.SessionUser, keyUser bool, err error) {
	user, err = s.Resolver.ResolveWith(ctx, r, auth.ResolveOptions{Uncacheable: serving && s.SearchServeOAuthKey})
	if err == nil || !serving {
		return user, false, err
	}
	if auth.UnknownKey(err) {
		// No ApiKey row: signed out with SearchAnswerUnknownKey, else handed back as before.
		return nil, false, s.searchUnknownKey(err)
	}
	k, ok := auth.ScopedKeyOf(err)
	// A key marked Uncacheable was read only because SearchServeOAuthKey asked for it; a cached one is
	// decided only with SearchServeScopedKey.
	if !ok || k.User == nil || (!k.Uncacheable && !s.SearchServeScopedKey) {
		return nil, false, err
	}
	if s.RestScopeEnforce == "enforce" && k.Scope&auth.ScopeFull != auth.ScopeFull {
		return nil, false, nil
	}
	u := *k.User
	u.IsModerator = false
	return &u, true, nil
}
