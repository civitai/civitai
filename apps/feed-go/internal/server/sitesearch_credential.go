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
//     window and browsing level. REST_SCOPE_ENFORCE is not read here;
//   - every key the resolver cannot decide keeps its own `bearer-*` hand-back (a cache miss, a revoked
//     or expiring key, a due lastUsedAt write without FEED_GO_BEARER_LAST_USED_WRITE, a system
//     account's write key, ...); with FEED_GO_BEARER_AUTH off every one is `bearer-token`.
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
	user, err := s.Resolver.Resolve(r.Context(), r)
	switch {
	case err == nil && (user == nil || !user.Banned):
		return errRegionBlocked
	case fallback.Reason(err) == "bearer-scoped-key":
		return errRegionBlocked
	}
	return handBack
}

// searchResolve is the compute's session (stub: the resolver's answer as it stands).
func (s *Server) searchResolve(ctx context.Context, r *http.Request, serving bool) (user *auth.SessionUser, keyUser bool, err error) {
	_ = serving
	user, err = s.Resolver.Resolve(ctx, r)
	return user, false, err
}
