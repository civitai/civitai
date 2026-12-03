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
