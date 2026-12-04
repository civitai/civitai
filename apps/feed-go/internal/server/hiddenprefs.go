package server

import (
	"context"
	"net/http"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
)

// ProcedureHiddenPrefs is the tRPC procedure answered on the SSR serve endpoint only, with
// Server.HiddenPrefsServeSSR (FEED_GO_HIDDEN_PREFS_SERVE_SSR, default off; DESIGN.md §27). It has no
// public route and no shadow.
const ProcedureHiddenPrefs = "hiddenPreferences.getHidden"

// EndpointHiddenPrefs is its feed_endpoint label.
const EndpointHiddenPrefs = "hidden-prefs"

// HiddenPrefsCompactFlag is the `hiddenPrefsCompact` feature's Flipt key
// (src/server/services/feature-flags.service.ts): on, Node answers the compact shape, which this port
// does not write.
const HiddenPrefsCompactFlag = "hidden-prefs-compact"

// Hand-back reasons of the route (the package's are in internal/hiddenprefs).
const (
	// ReasonHiddenPrefsCompact: the viewer's `hidden-prefs-compact` flag is on (Node answers the
	// compact shape).
	ReasonHiddenPrefsCompact = "hidden-prefs-compact"
	// ReasonHiddenPrefsFlagUnknown: the flag could not be read (no Flipt, or a failed read).
	ReasonHiddenPrefsFlagUnknown = "hidden-prefs-flag-unknown"
	// ReasonHiddenPrefsInput: an input or a batch: the procedure takes none, and a page sends none.
	ReasonHiddenPrefsInput = "hidden-prefs-input"
)

// errHiddenPrefsSSROff is the `hidden-prefs-ssr-off` hand-back: the SSR serve endpoint with
// FEED_GO_HIDDEN_PREFS_SERVE_SSR off.
var errHiddenPrefsSSROff = fallback.New("hidden-prefs-ssr-off")

// SSRServeHiddenPrefsHandler is `POST /internal/serve/hiddenPreferences.getHidden` (DESIGN.md §27):
// the same request, answers and status codes as SSRServeInfiniteHandler, computed by
// ssrComputeHiddenPrefs.
func (s *Server) SSRServeHiddenPrefsHandler(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointHiddenPrefs, ModeSSR, func(ctx context.Context) {
		s.ssrServe(w, r.WithContext(ctx), EndpointHiddenPrefs, s.ssrComputeHiddenPrefs)
	})
}

// ssrComputeHiddenPrefs answers a page's `hiddenPreferences.getHidden` prefetch: the shadow-shaped body
// rebuilt into the tRPC request, computed by computeHiddenPrefs in a serve slot under the request
// budget. Off (HiddenPrefsServeSSR), the `hidden-prefs-ssr-off` hand-back before anything is read or a
// slot taken.
func (s *Server) ssrComputeHiddenPrefs(ctx context.Context, req ShadowRequest) (*computed, error) {
	if !s.HiddenPrefsServeSSR {
		return nil, errHiddenPrefsSSROff
	}
	r, err := syntheticTRPCRequest(ctx, ShadowRequest{Input: req.Input, Headers: req.Headers}, ProcedureHiddenPrefs)
	if err != nil {
		return nil, err
	}
	fn := s.computeHiddenPrefs
	if s.computeHiddenPrefsFn != nil {
		fn = s.computeHiddenPrefsFn
	}
	return s.computeInSlot(r, EndpointHiddenPrefs, ModeSSR, s.budget(), fn)
}

// computeHiddenPrefs answers getHidden (`getAllHiddenForUser({ userId: ctx.user?.id, compact:
// !!ctx.features?.hiddenPrefsCompact })`), or returns a fallback.
//
// Served: a signed-out viewer (the civitai account's hash) and a signed-in session that is not an API
// key's user or banned, moderators included (the query has no moderator branch), whose
// `hidden-prefs-compact` flag reads off, from the two cache entries (hiddenprefs.Serve). The input is
// none (the procedure takes no input; a page's prefetch sends none). A verified crawler is a signed-out
// viewer like any other: the answer depends on the user id alone. Handed back by name:
// ReasonHiddenPrefsInput, `hidden-prefs-banned`, `hidden-prefs-api-key`, ReasonHiddenPrefsCompact, ReasonHiddenPrefsFlagUnknown
// and hiddenprefs.Serve's. Never cacheable: no TTL.
func (s *Server) computeHiddenPrefs(ctx context.Context, r *http.Request) (*computed, error) {
	if s.HiddenPrefs == nil || s.HiddenPrefs.Cache == nil || s.Resolver == nil {
		return nil, fallback.New("hidden-prefs-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	// The procedure takes no input, and a page's prefetch sends none (the app writes an undefined input
	// as an empty one). Anything else is a request this port does not model.
	if q := r.URL.Query(); q.Get("input") != "" || q.Has("batch") {
		return nil, fallback.New(ReasonHiddenPrefsInput)
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	userID := hiddenprefs.SignedOutUserID
	entity, evalCtx := fliptuser.AnonymousEntityID, fliptuser.AnonymousContext(s.FliptDeploymentID)
	switch {
	case user == nil:
	case user.Banned:
		return nil, fallback.New("hidden-prefs-banned")
	case user.APIKey:
		return nil, fallback.New("hidden-prefs-api-key")
	default:
		userID = user.ID
		entity = strconv.Itoa(user.ID)
		evalCtx = fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID)
	}
	if s.HiddenPrefsCompact == nil {
		return nil, fallback.New(ReasonHiddenPrefsFlagUnknown)
	}
	compact, err := s.HiddenPrefsCompact.Enabled(ctx, entity, evalCtx)
	if err != nil {
		return nil, fallback.Wrap(ReasonHiddenPrefsFlagUnknown, err)
	}
	if compact {
		return nil, fallback.New(ReasonHiddenPrefsCompact)
	}
	v, err := hiddenprefs.Serve(ctx, s.HiddenPrefs, userID)
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
