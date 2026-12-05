package server

import (
	"context"
	"net/http"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
)

// ProcedureHiddenPrefs is the tRPC procedure answered on the SSR serve endpoint only, with
// Server.HiddenPrefsServeSSR (FEED_GO_HIDDEN_PREFS_SERVE_SSR, default off; DESIGN.md §27). It has no
// public route and no shadow.
const ProcedureHiddenPrefs = "hiddenPreferences.getHidden"

// EndpointHiddenPrefs is its feed_endpoint label.
const EndpointHiddenPrefs = "hidden-prefs"

// ReasonHiddenPrefsInput: an input or a batch: the procedure takes none, and a page sends none.
const ReasonHiddenPrefsInput = "hidden-prefs-input"

// ReasonHiddenPrefsViewer: the page's own viewer (SSRViewerHeader) is absent, or is not the viewer this
// service resolved from the forwarded session. The answer is that viewer's own hidden and blocked
// lists, so a disagreement (a session Node accepts and this service does not, or the reverse) must
// never serve another viewer's lists: Node answers.
const ReasonHiddenPrefsViewer = "hidden-prefs-viewer"

// SSRViewerHeader carries the page's own viewer on an SSR serve request whose answer is the viewer's
// (the app's FEED_GO_SSR_VIEWER_HEADER): the session's user id, or `anon`. The app writes it into the
// request body's headers itself; it is never forwarded from the page request.
const SSRViewerHeader = "x-feed-go-ssr-viewer"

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
// key's user or banned, moderators included (the query has no moderator branch), from the two cache
// entries (hiddenprefs.Serve), in the legacy shape. The compact shape (the `hidden-prefs-compact` flag
// on) is never asked for: the app evaluates that flag for the request and runs Node's resolver without
// calling here (prefetchHiddenPreferencesForSsr, `skipped_shape`), so this service reads no flag. The input is
// none (the procedure takes no input; a page's prefetch sends none). A verified crawler is a signed-out
// viewer like any other: the answer depends on the user id alone. Handed back by name:
// ReasonHiddenPrefsInput, `hidden-prefs-banned`, `hidden-prefs-api-key`, ReasonHiddenPrefsViewer and
// hiddenprefs.Serve's. Never cacheable: no TTL.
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
	switch {
	case user == nil:
	case user.Banned:
		return nil, fallback.New("hidden-prefs-banned")
	case user.APIKey:
		return nil, fallback.New("hidden-prefs-api-key")
	default:
		userID = user.ID
	}
	want := "anon"
	if user != nil {
		want = strconv.Itoa(user.ID)
	}
	if got := r.Header.Get(SSRViewerHeader); got != want {
		return nil, fallback.Newf(ReasonHiddenPrefsViewer, "page %q, resolved %q", got, want)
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
