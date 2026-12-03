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
// image.getInfinite's refused-Origin path with a scoped key (refusedOriginKey). The app's
// publicProcedure runs applyDomainFeature, then enforceTokenScope, then the input schema:
//   - a `json` of null or an array passes applyDomainFeature (`?? {}`, an array takes the writes), so a
//     key without MediaRead gets enforceTokenScope's 403 (infiniteViewer's InfiniteKeyScope), handed
//     back `infinite-key-scope-envelope` so the app answers it; a key it admits gets the schema's 400, fb;
//   - a primitive `json` is applyDomainFeature's 500 where the domain caps the levels (its write to a
//     primitive throws) and the 403 or the 400 where it does not: handed back
//     `infinite-key-envelope-primitive` whatever the key.
//
// A viewer infiniteViewer does not decide keeps its own hand-back. Not run on an allowed Origin, where
// the envelope's 400 stands (operator decision 2026-12-01).
func (s *Server) originKeyEnvelope(ctx context.Context, r *http.Request, fb error) error {
	if !envelopeJSONNullOrArray(r) {
		return fallback.New("infinite-key-envelope-primitive")
	}
	_, _, err := s.infiniteViewer(ctx, r)
	switch {
	case err == nil:
		return fb
	case isKind(err, nodeanswer.InfiniteKeyScope):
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

// viewerAheadOfInput is the viewer step the app runs ahead of endpoint's input validator (createContext's
// session, then enforceTokenScope): on image.getInfinite with infiniteCredentialPaths, infiniteViewer's
// decision, whose 403 to a key without MediaRead (nodeanswer.InfiniteKeyScope) is the answer itself;
// otherwise Resolve's. A nil error is a viewer the validator's answer may follow.
func (s *Server) viewerAheadOfInput(ctx context.Context, r *http.Request, endpoint string) error {
	if endpoint == EndpointInfinite && s.infiniteCredentialPaths() {
		_, _, err := s.infiniteViewer(ctx, r)
		return err
	}
	_, err := s.Resolver.Resolve(ctx, r)
	return err
}

// infiniteViewer is image.getInfinite's viewer: the resolver's answer, and with
// InfiniteServeCredential on, a `bearer-scoped-key` hand-back decided as the app decides it. keyUser
// reports a user read with neither the owner's nor the moderator's view (feed.InfiniteRequest.KeyUser).
func (s *Server) infiniteViewer(ctx context.Context, r *http.Request) (user *auth.SessionUser, keyUser bool, err error) {
	user, err = s.Resolver.Resolve(ctx, r)
	if err == nil || !s.InfiniteServeCredential {
		return user, false, err
	}
	k, ok := auth.ScopedKeyOf(err)
	if !ok || k.User == nil {
		return user, false, err
	}
	// enforceTokenScope: TokenScope.Full passes whatever the key's type; any other scope needs MediaRead.
	if k.Scope != auth.ScopeFull && k.Scope&auth.ScopeMediaRead != auth.ScopeMediaRead {
		return nil, false, nodeanswer.Wrap(fallback.New("infinite-key-scope"), nodeanswer.Answer{
			Kind: nodeanswer.InfiniteKeyScope, Status: http.StatusForbidden, TRPCCode: "FORBIDDEN", TRPCMessage: InfiniteKeyScopeMessage,
		})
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
