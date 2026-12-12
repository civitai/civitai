package server

// API keys on model.getAll that are not a full-scope personal key (FEED_GO_GETALL_SERVE_CREDENTIAL,
// default off). The app decides such a key as on image.getInfinite (infinite_credential.go), against
// getAll's own requiredScope, TokenScope.ModelsRead (src/server/routers/model.router.ts):
//
//  1. createContext resolves the session with getServerAuthSession({ scope: 'defer' }), and admits any
//     Origin for a key that stands for a session (isBearerAuth); withModeratorRightsFor withholds a
//     moderator's rights on any key but a full-scope personal one.
//  2. enforceTokenScope, before the input schema: TokenScope.Full passes; any other scope must hold
//     ModelsRead, or the call is refused with a FORBIDDEN, "Your API key does not have the required
//     scope for this action" (nodeanswer.GetAllKeyScope).
//  3. getModelsInfiniteHandler → getModelsFeed reads `ctx.user` with `heldViewer:
//     isSessionOrFullUserKey(ctx)` false (src/server/controllers/model.controller.ts
//     modelFeedQueryOptions): getModelsRaw's `ownerView` is false (no owner carve-out of the
//     taken-down, poi and minor clauses), the showcase hold exempts nobody, and
//     getPersonalLeadIdsForFeed returns [] (no personal Hot lead). Every other read of the user (hidden,
//     followed, collections, excluded tags, metric privacy, the image filter, the browsing level, the
//     domain cap and the per-user flags) is the session's. modelfeed.Viewer.KeyUser carries this.
//
// keyScopeViewer does steps 1 and 2 on every path that reads the key: the compute
// (prepareModelGetAllViewer), the refused-Origin path (bearerOrigin, keyScopePaths), and the answers
// ahead of the input schema (viewerAheadOfInput; the `page`, null and schema-refusal answers). An OAuth
// client's key never reaches this (`bearer-key-uncacheable`): enforceTokenScope also writes the
// external OAuth scope-usage audit row for it, which this service does not.

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
)

// getAllViewer is model.getAll's viewer: the resolver's answer, and with GetAllServeCredential on, a
// `bearer-scoped-key` hand-back decided as the app decides it (keyScopeViewer against ModelsRead).
// keyUser reports a user read without the owner's or the moderator's view (modelfeed.Viewer.KeyUser).
func (s *Server) getAllViewer(ctx context.Context, r *http.Request) (user *auth.SessionUser, keyUser bool, err error) {
	return s.keyScopeViewer(ctx, r, EndpointModelGetAll)
}

// signedOutUnknownKey reports whether err, a resolve on endpoint, is an API key the primary has no
// ApiKey row for (auth.UnknownKey) that the tRPC procedure reads as no session: model.getAll with
// FEED_GO_GETALL_ANSWER_UNKNOWN_KEY, image.getInfinite with FEED_GO_INFINITE_ANSWER_UNKNOWN_KEY. Both
// run the same createContext: getSessionFromBearerToken answers such a key null; resolveSession keeps
// that null without reading a cookie, and createContext's isBearerAuth is false (no `apiKeyId`), so the
// request is a signed-out one whose Origin is checked as any caller's (src/server/createContext.ts,
// src/server/auth/get-server-auth-session.ts, src/server/auth/bearer-token.ts), and enforceTokenScope
// passes it (TokenScope.Full, no subject: no audit row). On an allowed Origin that is the signed-out
// answer (keyScopeViewer, viewerAheadOfInput); elsewhere, the origin refusal (bearerOrigin). A
// `?token=` never gets here: bearerToken hands it back unread (`bearer-query-token`). Any other err,
// and any other endpoint, is not decided here.
func (s *Server) signedOutUnknownKey(endpoint string, err error) bool {
	switch endpoint {
	case EndpointModelGetAll:
		return s.GetAllAnswerUnknownKey && auth.UnknownKey(err)
	case EndpointInfinite:
		return s.InfiniteAnswerUnknownKey && auth.UnknownKey(err)
	}
	return false
}
