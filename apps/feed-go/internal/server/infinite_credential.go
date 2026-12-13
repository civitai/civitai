package server

// API keys on image.getInfinite that are not a full-scope personal key (FEED_GO_INFINITE_SERVE_CREDENTIAL,
// default off). The app decides such a key in three steps (src/server/createContext.ts,
// src/server/trpc.ts, src/server/services/oauth/enforce-token-scope.ts,
// src/server/auth/full-user-credential.ts):
//
//  1. createContext resolves the session with getServerAuthSession({ scope: 'defer' }): the key's user,
//     with no REST scope applied (REST_SCOPE_ENFORCE is not read on this path). A key that stands for no
//     session (a banned or memorialized user, the moderation account, a client-credentials or runner
//     key) records no token scope, so the request reads as signed out with TokenScope.Full.
//     withModeratorRightsFor then withholds a moderator's rights on any key but a full-scope personal
//     one (keeping them for the internal system account's apiKey-subject keys).
//  2. enforceTokenScope, before the input is validated: TokenScope.Full passes; any other scope must
//     hold the procedure's requiredScope, MediaRead, or the call is refused with a FORBIDDEN, "Your API
//     key does not have the required scope for this action".
//  3. getInfiniteImagesHandler reads `ctx.user` (`user?.id`: reactions, hidden, follows, the feed's
//     viewerId, collection permission, the hydrate's reactions and tag votes) and credentialViews:
//     neither the owner's nor the moderator's view for such a key (feedViewer, galleryOwnerId,
//     actsAsModerator, eventViewerOf).
//
// resolveBearer has already done step 1 up to the hand-back (`bearer-scoped-key`, which carries the key:
// auth.ScopedKeyOf); infiniteViewer withholds a moderator's rights as step 1 does, then does step 2
// and step 3's split. An OAuth client's key never reaches this (`bearer-key-uncacheable`): enforceTokenScope also writes the external
// OAuth scope-usage audit row for it, which this service does not.
//
// The decision itself (keyScopeViewer) is shared with model.getAll (getall_credential.go) and
// image.getGenerationData (generationdata.go), each route against its own requiredScope
// (keyScopeRoute).

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// InfiniteKeyScopeMessage is enforceTokenScope's FORBIDDEN message.
const InfiniteKeyScopeMessage = "Your API key does not have the required scope for this action"

// refusedOriginKeyCtx marks a context bearerOrigin runs image.getInfinite's compute under for a scoped
// key (infiniteCredentialPaths): the request's Origin is one the app admits only because the key
// stands for a session.
type refusedOriginKeyCtx struct{}

func withRefusedOriginKey(ctx context.Context) context.Context {
	return context.WithValue(ctx, refusedOriginKeyCtx{}, true)
}

// refusedOriginKey reports whether ctx is bearerOrigin's for a scoped key (withRefusedOriginKey).
func refusedOriginKey(ctx context.Context) bool {
	on, _ := ctx.Value(refusedOriginKeyCtx{}).(bool)
	return on
}

// originKeyEnvelope is the answer to a `json` that is not an object (fb, envelopeFallback's 400) on
// endpoint's refused-Origin path with a scoped key (refusedOriginKey): image.getInfinite's, and
// model.getAll's. The app's publicProcedure runs applyDomainFeature, then enforceTokenScope, then the
// input schema:
//   - a `json` of null or an array passes applyDomainFeature (`?? {}`, an array takes the writes), so a
//     key without the procedure's requiredScope gets enforceTokenScope's 403 (keyScopeViewer's
//     InfiniteKeyScope / GetAllKeyScope), handed back `infinite-key-scope-envelope` /
//     `getall-key-scope-envelope` so the app answers it; a key it admits gets the schema's 400, fb;
//   - a primitive `json` keeps fb: the operator's 2026-12-01 decision answers it 400 where the app's
//     applyDomainFeature answers 500 (DESIGN.md §6.3.1), on every Origin.
//
// A viewer keyScopeViewer does not decide keeps its own hand-back. Not run on an allowed Origin, where
// the envelope's 400 stands (the same decision's reading there: malformed_answer.go envelopeFallback).
func (s *Server) originKeyEnvelope(ctx context.Context, r *http.Request, endpoint string, fb error) error {
	if !envelopeJSONNullOrArray(r) {
		return fb
	}
	_, _, err := s.keyScopeViewer(ctx, r, endpoint)
	switch {
	case err == nil:
		return fb
	case isKeyScope(err) && endpoint == EndpointModelGetAll:
		return fallback.New("getall-key-scope-envelope")
	case isKeyScope(err):
		return fallback.New("infinite-key-scope-envelope")
	}
	return err
}

// envelopeJSONNullOrArray reports whether r's `input` is an envelope whose `json` member is null or an
// array (the `json-not-object` refusals that reach the app's enforceTokenScope); false for any other
// `json` (a primitive) or input.
func envelopeJSONNullOrArray(r *http.Request) bool {
	var env map[string]json.RawMessage
	if json.Unmarshal([]byte(r.URL.Query().Get("input")), &env) != nil {
		return false
	}
	body := bytes.TrimSpace(env["json"])
	return string(body) == "null" || bytes.HasPrefix(body, []byte("["))
}

// infiniteCredentialPaths reports whether image.getInfinite's other paths decide a key with
// infiniteViewer too: FEED_GO_INFINITE_SERVE_CREDENTIAL_PATHS, which needs
// FEED_GO_INFINITE_SERVE_CREDENTIAL (without it infiniteViewer decides nothing).
func (s *Server) infiniteCredentialPaths() bool {
	return s.InfiniteServeCredential && s.InfiniteServeCredentialPaths
}

// keyScopePaths reports whether endpoint's paths that read the key outside its compute (the
// refused-Origin path, the answers ahead of the input validator) decide it with keyScopeViewer:
// image.getInfinite with infiniteCredentialPaths, model.getAll with GetAllServeCredential (one switch
// for every path there), image.getGenerationData with GenerationDataServeAPIKey (its one such path is
// the refused-Origin one, which an API client sending no Origin takes).
func (s *Server) keyScopePaths(endpoint string) bool {
	switch endpoint {
	case EndpointInfinite:
		return s.infiniteCredentialPaths()
	case EndpointModelGetAll:
		return s.GetAllServeCredential
	case EndpointGenerationData:
		return s.GenerationDataServeAPIKey
	}
	return false
}

// viewerAheadOfInput is the viewer step the app runs ahead of endpoint's input validator (createContext's
// session, then enforceTokenScope): with keyScopePaths, keyScopeViewer's decision, whose 403 to a key
// without the procedure's requiredScope (isKeyScope) is the answer itself; otherwise Resolve's. A nil
// error is a viewer the validator's answer may follow.
func (s *Server) viewerAheadOfInput(ctx context.Context, r *http.Request, endpoint string) error {
	if s.keyScopePaths(endpoint) {
		_, _, err := s.keyScopeViewer(ctx, r, endpoint)
		return err
	}
	_, err := s.keyResolve(ctx, r, endpoint)
	if s.signedOutUnknownKey(endpoint, err) {
		return nil
	}
	return err
}

// infiniteViewer is image.getInfinite's viewer: the resolver's answer, and with
// InfiniteServeCredential on, a `bearer-scoped-key` hand-back decided as the app decides it. keyUser
// reports a user read with neither the owner's nor the moderator's view (feed.InfiniteRequest.KeyUser).
func (s *Server) infiniteViewer(ctx context.Context, r *http.Request) (user *auth.SessionUser, keyUser bool, err error) {
	return s.keyScopeViewer(ctx, r, EndpointInfinite)
}

// keyScopeViewer is endpoint's viewer (image.getInfinite's, model.getAll's or image.getGenerationData's):
// the resolver's answer, and with the endpoint's switch on (InfiniteServeCredential, GetAllServeCredential,
// GenerationDataServeAPIKey), a `bearer-scoped-key` hand-back decided as the app decides it, against the
// procedure's requiredScope (keyScopeRoutes). keyUser reports a user read with neither the owner's nor the moderator's view.
func (s *Server) keyScopeViewer(ctx context.Context, r *http.Request, endpoint string) (user *auth.SessionUser, keyUser bool, err error) {
	user, err = s.keyResolve(ctx, r, endpoint)
	if s.signedOutUnknownKey(endpoint, err) {
		return nil, false, nil
	}
	route, decided := s.keyScopeRoute(endpoint)
	if err == nil || !decided {
		return user, false, err
	}
	k, ok := auth.ScopedKeyOf(err)
	if !ok || k.User == nil {
		return user, false, err
	}
	// enforceTokenScope: TokenScope.Full passes whatever the key's type; any other scope needs the
	// procedure's requiredScope. A refused call records nothing (the audit row is written only after
	// next()), so this 403 is the app's for an OAuth client's key too.
	if k.Scope != auth.ScopeFull && k.Scope&route.required != route.required {
		return nil, false, route.refuse()
	}
	if k.OAuthClient {
		// Admitted: the app writes the external-OAuth scope-usage audit row after the procedure settles
		// (maybeRecordOauthScopeUsage). With an audit pool the request carries a pending row
		// (ServeInfiniteHTTP, ServeGenerationDataHTTP), written once the answer is (oauth_audit.go);
		// without one the call is handed back, so the app answers it (ReasonGenerationDataOAuthAudit on
		// image.getGenerationData, ReasonInfiniteOAuthAudit on every other endpoint).
		a := oauthAuditOf(ctx)
		switch {
		case a != nil && (endpoint == EndpointInfinite || endpoint == EndpointGenerationData):
		case endpoint == EndpointGenerationData:
			return nil, false, fallback.New(ReasonGenerationDataOAuthAudit)
		default:
			return nil, false, fallback.New(ReasonInfiniteOAuthAudit)
		}
		a.admit(k.User.ID, k.ClientID)
	}
	// Admitted past enforceTokenScope: the app's callerRateLimit counts the call here (caller_limit.go).
	if err := callerRequestOf(ctx).admitScopedKey(ctx, k); err != nil {
		return nil, false, err
	}
	if k.User.IsModerator {
		// withModeratorRightsFor: a moderator on any key but a full-scope personal one reads as its user
		// without moderator rights (the flags and the domain cap read that user too). Its one exception,
		// the internal system account (constants.system.user.id, -1), never reaches this: decidePrincipal
		// refuses a key whose userId is not positive (`bearer-key-cache-shape`).
		u := *k.User
		u.IsModerator = false
		return &u, true, nil
	}
	return k.User, true, nil
}

// ReasonInfiniteOAuthAudit is the hand-back of an OAuth client's key that enforceTokenScope admits on
// image.getInfinite (keyScopeViewer, FEED_GO_INFINITE_SERVE_OAUTH_KEY): the app writes the
// external-OAuth scope-usage audit row for it, which this service does not.
const ReasonInfiniteOAuthAudit = "infinite-oauth-audit"

// infiniteOAuthKey reports whether endpoint reads a key the app never caches from its primary row
// (auth.ResolveOptions.Uncacheable): image.getInfinite with FEED_GO_INFINITE_SERVE_OAUTH_KEY and
// FEED_GO_INFINITE_SERVE_CREDENTIAL (keyScopeViewer decides it only with the latter).
func (s *Server) infiniteOAuthKey(endpoint string) bool {
	return endpoint == EndpointInfinite && s.InfiniteServeCredential && s.InfiniteServeOAuthKey
}

// keyResolve is the resolve every path of endpoint that reads the key runs (keyScopeViewer,
// viewerAheadOfInput, bearerOrigin), so the request's one resolution (auth.WithResolved) is read the
// same way on each: with infiniteOAuthKey (or, on image.getGenerationData, generationDataOAuthKey), a
// key the app never caches is read from its primary row and comes back as the `bearer-scoped-key`
// hand-back marked Uncacheable (and OAuthClient when its row has a clientId), instead of
// `bearer-key-uncacheable`.
func (s *Server) keyResolve(ctx context.Context, r *http.Request, endpoint string) (*auth.SessionUser, error) {
	uncacheable := s.infiniteOAuthKey(endpoint) || (endpoint == EndpointGenerationData && s.generationDataOAuthKey())
	return s.Resolver.ResolveWith(ctx, r, auth.ResolveOptions{Uncacheable: uncacheable})
}

// keyScopeRoute is what enforceTokenScope reads of one procedure: its requiredScope, and refuse, the
// 403 FORBIDDEN (its own message) to a key without it, a fixed answer of the route's own kind.
type keyScopeRoute struct {
	required int64
	refuse   func() error
}

// keyScopeRoute is endpoint's route and whether its switch decides keys there: image.getInfinite
// (`requiredScope: TokenScope.MediaRead`, InfiniteServeCredential), model.getAll (`requiredScope:
// TokenScope.ModelsRead`, GetAllServeCredential) and image.getGenerationData (`requiredScope:
// TokenScope.MediaRead`, GenerationDataServeAPIKey). No other endpoint decides a scoped key.
func (s *Server) keyScopeRoute(endpoint string) (keyScopeRoute, bool) {
	switch endpoint {
	case EndpointInfinite:
		return keyScopeRoute{required: auth.ScopeMediaRead, refuse: func() error {
			return nodeanswer.Wrap(fallback.New("infinite-key-scope"), keyScopeAnswer(nodeanswer.InfiniteKeyScope))
		}}, s.InfiniteServeCredential
	case EndpointModelGetAll:
		return keyScopeRoute{required: auth.ScopeModelsRead, refuse: func() error {
			return nodeanswer.Wrap(fallback.New("getall-key-scope"), keyScopeAnswer(nodeanswer.GetAllKeyScope))
		}}, s.GetAllServeCredential
	case EndpointGenerationData:
		return keyScopeRoute{required: auth.ScopeMediaRead, refuse: func() error {
			return nodeanswer.Wrap(fallback.New("generation-data-key-scope"), keyScopeAnswer(nodeanswer.GenerationDataKeyScope))
		}}, s.GenerationDataServeAPIKey
	}
	return keyScopeRoute{}, false
}

// keyScopeAnswer is enforceTokenScope's 403 as kind k.
func keyScopeAnswer(k nodeanswer.Kind) nodeanswer.Answer {
	return nodeanswer.Answer{Kind: k, Status: http.StatusForbidden, TRPCCode: "FORBIDDEN", TRPCMessage: InfiniteKeyScopeMessage}
}

// isKeyScope reports whether err is keyScopeViewer's 403 to a key without the procedure's
// requiredScope, on any route that decides one.
func isKeyScope(err error) bool {
	return isKind(err, nodeanswer.InfiniteKeyScope) || isKind(err, nodeanswer.GetAllKeyScope) ||
		isKind(err, nodeanswer.GenerationDataKeyScope)
}
