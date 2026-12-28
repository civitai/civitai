package server

// Hand-back off (DESIGN.md §20): once a public route's Node implementation is deleted, a request this
// service does not answer there has nowhere to go. Handing it back would reach the Node app's thin
// forwarder, which sends it here again: a loop. So, for a route named in FEED_GO_HANDBACK_OFF
// (Server.HandBackOff), or for one request carrying NoHandbackHeader (the forwarder's own requests),
// handBack writes an explicit 503 instead of proxying: the tRPC error envelope on a tRPC route, a JSON
// body on a REST one, with X-Feed-Go-Served: go and the fallback reason in X-Feed-Go-Handback-Reason.
// Never a 404, never proxied. One exception: a route the Node app keeps under the same prefix
// (nodeKeptPath: `/api/search/token`, `/api/v1/models/com-face`) is still handed back, since the app
// still answers it.
//
// The fallback is counted exactly as before (serveFallback runs first, unchanged), so the hand-back
// share the deletion clock reads is continuous across the switch. A request whose client has gone
// (`canceled`) is written nothing, as before: serveFallback stops it before handBack.

import (
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// NoHandbackHeader marks one request as never to be handed back (any non-empty value): the Node app's
// thin forwarder sends it on every request it forwards here, so a request it forwarded is never sent
// back to it. A client sending it itself can only turn its own request's hand-back into this
// service's 503: it decides nothing else. The fallback proxy never forwards it (fallbackProxy).
const NoHandbackHeader = "X-Feed-Go-No-Handback"

// HandedBackHeader is set ("1") by the fallback proxy on every request it hands back to the Node app,
// replacing any value the client sent, so the app can tell a hand-back from a caller that reached it
// directly (the `via` label of its image.getInfinite duration, FEED_GO_HANDED_BACK_HEADER in
// src/server/prom/trpc-procedure-via.ts). It grants nothing: the app only counts it.
const HandedBackHeader = "X-Feed-Go-Handed-Back"

// HandBackOffMessage is the message of the 503 a hand-back-off request is answered with, on the tRPC
// error envelope and the REST JSON body alike.
const HandBackOffMessage = "This service is temporarily unavailable — please retry."

// handBackOffBody is the REST 503 body: `{"error": HandBackOffMessage}`, as the app's other 503s.
var handBackOffBody = []byte(`{"error":` + strconv.Quote(HandBackOffMessage) + `}`)

// trpcProcedures are the tRPC procedure of each tRPC endpoint (the error envelope's path); an endpoint
// absent here is a REST one.
var trpcProcedures = map[string]string{
	EndpointAsPosts:                Procedure,
	EndpointModelGetAll:            ProcedureModelGetAll,
	EndpointInfinite:               ProcedureInfinite,
	EndpointHomeBlock:              ProcedureHomeBlock,
	EndpointRemixCards:             ProcedureRemixCards,
	EndpointResourceSelect:         ProcedureResourceSelect,
	EndpointCommentSection:         ProcedureCommentSection,
	EndpointRemixVisibility:        ProcedureRemixVisibility,
	EndpointUserCreator:            ProcedureUserCreator,
	EndpointActiveSales:            ProcedureActiveSales,
	EndpointStorylinePosts:         ProcedureStorylinePosts,
	EndpointStickerPlacements:      ProcedureStickerPlacements,
	EndpointVotableTags:            ProcedureVotableTags,
	EndpointEngagedModels:          ProcedureEngagedModels,
	EndpointDonationGoal:           ProcedureDonationGoal,
	EndpointPlacementSpace:         ProcedurePlacementSpace,
	EndpointCheckNotifications:     ProcedureCheckNotifications,
	EndpointLiveNow:                ProcedureLiveNow,
	EndpointSiteStatus:             ProcedureSiteStatus,
	EndpointBugLatest:              ProcedureBugLatest,
	EndpointChatUnreadCount:        ProcedureChatUnreadCount,
	EndpointDismissedAnnouncements: ProcedureDismissedAnnouncements,
	EndpointStickerCosmetics:       ProcedureStickerCosmetics,
	EndpointFreeStanding:           ProcedureFreeStanding,
	EndpointSearchHydration:        ProcedureSearchHydration,
	EndpointEntityCollaborators:    ProcedureEntityCollaborators,
	EndpointAuctions:               ProcedureAuctions,
	EndpointFollowedAnnouncements:  ProcedureFollowedAnnouncements,
	EndpointContestDetails:         ProcedureContestDetails,
	EndpointGenerationData:         ProcedureGenerationData,
	EndpointAssociated:             ProcedureAssociated,
}

// handBackOff reports whether a request on endpoint that this service does not answer is answered with
// the 503 instead of handed back: it carries NoHandbackHeader, or its route is in HandBackOff and the
// request is not for a route the Node app keeps (nodeKeptPath).
func (s *Server) handBackOff(r *http.Request, endpoint string) bool {
	if r.Header.Get(NoHandbackHeader) != "" {
		return true
	}
	return s.HandBackOff[endpoint] && !nodeKeptPath(endpoint, r.URL)
}

// nodeKeptPath reports whether u is a route the Node app still answers itself although this public
// route takes its path prefix: deleting the route's Node implementation does not delete it, so a
// request for it is always handed back to the app, whatever FEED_GO_HANDBACK_OFF says. No loop: the
// app answers it with its own handler, never with the thin forwarder (which forwards only the deleted
// implementation's route). NoHandbackHeader still wins (handBackOff): the forwarder never sends a kept
// route, so there the header is the client's own and decides only its own request.
//
// The kept routes are the app's static pages under a public route's prefix (Next prefers a static
// route over a dynamic one), matched as Next matches them: the decoded path, case-sensitive, with or
// without a trailing slash (Next's trailing-slash redirect is the app's answer too):
//
//   - site search: `/api/search/token` (src/pages/api/search/token.ts, the browser's search token);
//     searchRouted and searchRoutedEscaped refuse it, so this service never answers it.
//   - /api/v1/models/[id]: `/api/v1/models/com-face` (src/pages/api/v1/models/com-face.ts).
//
// Another spelling (`/api/search/TOKEN`) reaches the app's catch-all, whose forwarder sends it back here
// with NoHandbackHeader: the 503 either way, so it is not kept. The tRPC routes and /api/v1/images are
// mounted by exact path, so they take no prefix.
func nodeKeptPath(endpoint string, u *url.URL) bool {
	if u == nil {
		return false
	}
	kept, ok := nodeKeptPaths[endpoint]
	if !ok {
		return false
	}
	p := u.Path
	if len(p) > 1 {
		p = strings.TrimSuffix(p, "/")
	}
	return slices.Contains(kept, p)
}

// nodeOwnedReason reports whether a fallback on endpoint is one the Node app still decides itself
// although its route is in FEED_GO_HANDBACK_OFF, so it is handed back rather than answered with the
// 503: on `/api/v1/models/[id]`, a fallback this service ended in only because of the request's
// credential (nodeOwnedReasons). The app keeps that decision (withBlockScope verifies a block token,
// its approval and scope, and reads a hub token) and then forwards the anonymous request, which
// carries no credential and so never ends in one of these. NoHandbackHeader still wins: the app's own
// forward carries it with no credential, so a request carrying both is a client's, and gets the 503
// as before. No loop, and the header grants nothing new.
//
// The route decides the Origin before the credential (v1ModelsServeOnly runs before v1DetailCredential),
// so a credentialed request whose Origin this service cannot decide ends in an Origin reason instead
// (nodeOwnedCredentialedReasons): handed back too, but only when the request carries a credential as
// the app's route reads one (an Authorization header of any value, or a non-empty `token` value:
// requestCarriesQueryToken, auth.AnyQueryToken). The app then forwards it without its credential and
// its Origin, so the Go service decides it. Without a credential the same reasons are still the 503.
func nodeOwnedReason(r *http.Request, endpoint, reason string) bool {
	if r.Header.Get(NoHandbackHeader) != "" {
		return false
	}
	if slices.Contains(nodeOwnedReasons[endpoint], reason) {
		return true
	}
	return slices.Contains(nodeOwnedCredentialedReasons[endpoint], reason) && carriesAppCredential(r)
}

// carriesAppCredential is the `[id]` route's credential test (src/pages/api/v1/models/[id].ts):
// `req.headers.authorization !== undefined || requestCarriesQueryToken(req)`.
func carriesAppCredential(r *http.Request) bool {
	if len(r.Header.Values("Authorization")) > 0 {
		return true
	}
	return r.URL != nil && auth.AnyQueryToken(r.URL.RawQuery)
}

// nodeOwnedReasons are, per public route, the fallback reasons nodeOwnedReason hands back:
// `/api/v1/models/[id]`'s credential reasons (auth.Resolver.DetailCredential and the principal read it
// makes), and on image.getInfinite and image.getGenerationData the admitted OAuth client's call whose
// audit row the app writes (`infinite-oauth-audit`, with FEED_GO_INFINITE_OAUTH_AUDIT_WRITE off;
// `generation-data-oauth-audit`, with no audit pool): the app answers that call and its row, so it is
// never the hand-back-off 503 while the app still serves the procedure.
var nodeOwnedReasons = map[string][]string{
	EndpointInfinite:       {ReasonInfiniteOAuthAudit},
	EndpointGenerationData: {ReasonGenerationDataOAuthAudit},
	EndpointV1ModelsID: {
		"v1-models-block-token",
		"bearer-token",
		"bearer-multiple-headers",
		"bearer-malformed",
		"bearer-unconfigured",
		"bearer-key-cache-miss",
		"bearer-key-unknown",
		"bearer-key-miss-failed",
		"bearer-key-revoked",
		"bearer-key-hash-mismatch",
		"bearer-key-hash-missing",
		"bearer-key-expiry",
		"bearer-key-uncacheable",
		"bearer-key-cache-shape",
		"bearer-last-used",
		"bearer-last-used-busy",
		"v1-models-block-oauth-dev",
		"v1-models-block-oauth-app",
		"v1-models-block-oauth-read",
	},
}

// nodeOwnedCredentialedReasons are, per public route, the fallback reasons nodeOwnedReason hands back
// only on a request carrying a credential: on `/api/v1/models/[id]`, the Origin reasons
// (v1ModelsServeOnly, v1models.BlockOrigin), decided before the credential.
var nodeOwnedCredentialedReasons = map[string][]string{
	EndpointV1ModelsID: {
		"v1-models-origin-session",
		"v1-models-origin-unparsed",
		"v1-models-origin-list",
	},
}

// nodeKeptPaths are the routes nodeKeptPath keeps, by the public route's endpoint label.
var nodeKeptPaths = map[string][]string{
	EndpointSearch:     {SearchPath + "/token"},
	EndpointV1ModelsID: {V1ModelsPath + "/com-face"},
}

// writeHandBackOff writes the hand-back-off 503 for endpoint, reason being the fallback reason
// (HandbackReasonError for a compute error):
//
//   - tRPC: the tRPC error envelope of SERVICE_UNAVAILABLE as the route writes an error for one
//     unbatched query (trpc.WriteAppError, in the request's write format), after the next.config.mjs
//     headers, as writeFeedUnavailable writes its 503;
//   - REST: `{"error": HandBackOffMessage}` under the JSON Content-Type, with the next.config.mjs
//     headers, `Access-Control-Allow-Origin: *` (every REST route answers any origin), `no-store` and
//     `Retry-After: 2`.
//
// Both carry X-Feed-Go-Served: go (this service wrote it) and the reason in HandbackReasonHeader.
func writeHandBackOff(w http.ResponseWriter, r *http.Request, endpoint, reason string) {
	h := w.Header()
	for _, x := range v1models.ConfigHeaders() {
		h.Set(x.Name, x.Value)
	}
	h.Set(ServedByHeader, ServedByGo)
	h.Set(HandbackReasonHeader, reason)
	if procedure, ok := trpcProcedures[endpoint]; ok {
		e := trpc.Error{Code: "SERVICE_UNAVAILABLE", HTTPStatus: http.StatusServiceUnavailable, Message: HandBackOffMessage}
		trpc.WriteAppError(w, procedure, &e, trpc.DevalueWrite(r.Context(), nil))
		return
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(handBackOffBody)))
	h.Set("Cache-Control", "no-store")
	h.Set("Retry-After", "2")
	h.Set("Access-Control-Allow-Origin", "*")
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = w.Write(handBackOffBody) //nolint:gosec // G705: a constant JSON body, not reflected input
}

// HandBackOffFallbackEnv is, for each public route's endpoint label, the env var of the fallback upstream
// whose presence mounts that route (publicRoutes): a REST route is not mounted at all without it, and a
// tRPC route without FEED_GO_FALLBACK_URL answers its own INTERNAL_SERVER_ERROR before handBack. So a
// hand-back-off route still needs it set, and it is still dialled for the routes the Node app keeps under
// the route's prefix (nodeKeptPath), so it must point at the live Node app.
var HandBackOffFallbackEnv = map[string]string{
	EndpointAsPosts:                "FEED_GO_FALLBACK_URL",
	EndpointModelGetAll:            "FEED_GO_FALLBACK_URL",
	EndpointInfinite:               "FEED_GO_FALLBACK_URL",
	EndpointV1Models:               "FEED_GO_V1_FALLBACK_URL",
	EndpointV1ModelsID:             "FEED_GO_V1_FALLBACK_URL",
	EndpointV1ModelVersions:        "FEED_GO_V1_FALLBACK_URL",
	EndpointV1Images:               "FEED_GO_V1_IMAGES_FALLBACK_URL",
	EndpointSearch:                 "FEED_GO_SEARCH_FALLBACK_URL",
	EndpointHomeBlock:              "FEED_GO_FALLBACK_URL",
	EndpointRemixCards:             "FEED_GO_FALLBACK_URL",
	EndpointResourceSelect:         "FEED_GO_FALLBACK_URL",
	EndpointCommentSection:         "FEED_GO_FALLBACK_URL",
	EndpointRemixVisibility:        "FEED_GO_FALLBACK_URL",
	EndpointUserCreator:            "FEED_GO_FALLBACK_URL",
	EndpointActiveSales:            "FEED_GO_FALLBACK_URL",
	EndpointStorylinePosts:         "FEED_GO_FALLBACK_URL",
	EndpointStickerPlacements:      "FEED_GO_FALLBACK_URL",
	EndpointVotableTags:            "FEED_GO_FALLBACK_URL",
	EndpointEngagedModels:          "FEED_GO_FALLBACK_URL",
	EndpointDonationGoal:           "FEED_GO_FALLBACK_URL",
	EndpointPlacementSpace:         "FEED_GO_FALLBACK_URL",
	EndpointCheckNotifications:     "FEED_GO_FALLBACK_URL",
	EndpointLiveNow:                "FEED_GO_FALLBACK_URL",
	EndpointSiteStatus:             "FEED_GO_FALLBACK_URL",
	EndpointBugLatest:              "FEED_GO_FALLBACK_URL",
	EndpointChatUnreadCount:        "FEED_GO_FALLBACK_URL",
	EndpointDismissedAnnouncements: "FEED_GO_FALLBACK_URL",
	EndpointStickerCosmetics:       "FEED_GO_FALLBACK_URL",
	EndpointFreeStanding:           "FEED_GO_FALLBACK_URL",
	EndpointSearchHydration:        "FEED_GO_FALLBACK_URL",
	EndpointEntityCollaborators:    "FEED_GO_FALLBACK_URL",
	EndpointAuctions:               "FEED_GO_FALLBACK_URL",
	EndpointFollowedAnnouncements:  "FEED_GO_FALLBACK_URL",
	EndpointContestDetails:         "FEED_GO_FALLBACK_URL",
	EndpointGenerationData:         "FEED_GO_FALLBACK_URL",
	EndpointAssociated:             "FEED_GO_FALLBACK_URL",
}

// CheckHandBackOff refuses a FEED_GO_HANDBACK_OFF naming anything but a public route's endpoint label
// (ServedEndpoints), since a typo would otherwise leave that route handing back silently, and one naming
// a route whose fallback URL is unset (fallbackSet reports whether an env var in
// HandBackOffFallbackEnv is set), since that route is then unmounted (the mux's 404) or answers its
// own INTERNAL_SERVER_ERROR, never the hand-back-off 503.
func CheckHandBackOff(set map[string]bool, fallbackSet func(env string) bool) error {
	labels := make([]string, 0, len(set))
	for e := range set {
		labels = append(labels, e)
	}
	sort.Strings(labels)
	var unknown, unmounted []string
	for _, e := range labels {
		env, ok := HandBackOffFallbackEnv[e]
		switch {
		case !ok || !slices.Contains(ServedEndpoints, e):
			unknown = append(unknown, e)
		case !fallbackSet(env):
			unmounted = append(unmounted, e+" needs "+env)
		}
	}
	if len(unknown) > 0 {
		return fmt.Errorf("FEED_GO_HANDBACK_OFF names %s, not among the public routes %s",
			strings.Join(unknown, ","), strings.Join(ServedEndpoints, ","))
	}
	if len(unmounted) > 0 {
		return fmt.Errorf("FEED_GO_HANDBACK_OFF: keep each listed route's fallback URL set (it decides the route is mounted, and the Node app's kept routes under it are still proxied there): %s",
			strings.Join(unmounted, "; "))
	}
	return nil
}
