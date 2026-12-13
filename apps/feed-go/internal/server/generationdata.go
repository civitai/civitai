package server

import (
	"context"
	"net/http"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
)

// ProcedureGenerationData is the tRPC procedure served on the public route only with
// Server.ServeGenerationData (FEED_GO_SERVE_GENERATION_DATA, default off; DESIGN.md §36). It has no
// shadow. It is in the web client's NEVER_BATCH_PROCEDURES, so it arrives as an unbatched GET.
const ProcedureGenerationData = "image.getGenerationData"

// EndpointGenerationData is its feed_endpoint label.
const EndpointGenerationData = "generation-data"

// Hand-back reasons of the route itself (the input's and generationdata.Serve's are theirs).
const (
	// ReasonGenerationDataSignedOut: a signed-out request. Node refuses it while
	// generationDataRequiresLogin is on, gives its answer the public TTL otherwise, and the web client
	// sends signed-out browsers to /api/trpc; this port answers sessions only.
	ReasonGenerationDataSignedOut = "generation-data-signed-out"
	// ReasonGenerationDataAPIKey: an API key's user. The procedure's MediaRead scope check, the key's
	// owner view (ownerOrModeratorViewer, isSessionOrFullUserKey) and the key's own media rule are not
	// modelled.
	ReasonGenerationDataAPIKey = "generation-data-api-key"
	// ReasonGenerationDataModerator: a moderator, whom Node answers with another visibility statement and
	// every image's media.
	ReasonGenerationDataModerator = "generation-data-moderator"
	// ReasonGenerationDataMusicUnknown: the viewer's `music` flag could not be read (no Flipt configured,
	// or a failed read). The image's visibility statement depends on it.
	ReasonGenerationDataMusicUnknown = "generation-data-music-flag-unknown"
	// ReasonGenerationDataLevelUnread: a resource's model face has to be read and the viewer's saved
	// browsing level (getRequestBrowsingLevel, where the domain shows mature content) holds a value this
	// port does not read as JS does.
	ReasonGenerationDataLevelUnread = "generation-data-level-prefs-unread"
	// ReasonGenerationDataViewer: on the SSR serve endpoint, the page's own viewer (SSRViewerHeader) is
	// absent or is not the session this service resolved from the forwarded cookies. The answer is the
	// viewer's (the owner sees held media, a block hides the image), so a disagreement must never serve
	// another viewer's answer: Node answers.
	ReasonGenerationDataViewer = "generation-data-ssr-viewer"
)

// errGenerationDataOff is the `generation-data-off` fallback: the public route with the switch off.
var errGenerationDataOff = fallback.New("generation-data-off")

// ServeGenerationDataHTTP is the public route of `image.getGenerationData`. Off (the default), every
// request is the `generation-data-off` fallback: nothing is computed or read and no serve slot is
// taken, the request is proxied to the Node app as it came. On, it runs the gates every public tRPC
// route runs and then computeGenerationData.
func (s *Server) ServeGenerationDataHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeGenerationData {
		off = errGenerationDataOff
	}
	fn := s.computeGenerationData
	if s.computeGenerationDataFn != nil {
		fn = s.computeGenerationDataFn
	}
	s.serve(w, r, EndpointGenerationData, ProcedureGenerationData, off, fn)
}

// errGenerationDataSSROff is the `generation-data-ssr-off` hand-back: the SSR serve endpoint with
// FEED_GO_GENERATION_DATA_SERVE_SSR off.
var errGenerationDataSSROff = fallback.New("generation-data-ssr-off")

// SSRServeGenerationDataHandler is `POST /internal/serve/image.getGenerationData` (DESIGN.md §36.5): the
// same request, answers and status codes as SSRServeInfiniteHandler, computed by
// ssrComputeGenerationData.
func (s *Server) SSRServeGenerationDataHandler(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointGenerationData, ModeSSR, func(ctx context.Context) {
		s.ssrServe(w, r.WithContext(ctx), EndpointGenerationData, s.ssrComputeGenerationData)
	})
}

// ssrComputeGenerationData answers the image page's `image.getGenerationData` prefetch: the
// shadow-shaped body rebuilt into the tRPC request (syntheticTRPCRequest) and computed by
// computeGenerationDataFor in SSR mode, in a serve slot under the request budget. Off
// (GenerationDataServeSSR), the `generation-data-ssr-off` hand-back before anything is read or a slot
// taken. The public route's ServeGenerationData does not open it.
func (s *Server) ssrComputeGenerationData(ctx context.Context, req ShadowRequest) (*computed, error) {
	if !s.GenerationDataServeSSR {
		return nil, errGenerationDataSSROff
	}
	r, err := syntheticTRPCRequest(ctx, ShadowRequest{Input: req.Input, Headers: req.Headers}, ProcedureGenerationData)
	if err != nil {
		return nil, err
	}
	fn := func(ctx context.Context, r *http.Request) (*computed, error) {
		return s.computeGenerationDataFor(ctx, r, true)
	}
	if s.computeGenerationDataFn != nil {
		fn = s.computeGenerationDataFn
	}
	return s.computeInSlot(r, EndpointGenerationData, ModeSSR, s.budget(), fn)
}

// computeGenerationData is computeGenerationDataFor on the public route.
func (s *Server) computeGenerationData(ctx context.Context, r *http.Request) (*computed, error) {
	return s.computeGenerationDataFor(ctx, r, false)
}

// computeGenerationDataFor answers an `image.getGenerationData` request (assertGenerationDataAccess, then
// getImageGenerationData for this viewer), or returns a fallback. ssr is the SSR serve endpoint's
// request (the image page's in-process prefetch, DESIGN.md §36.5): it serves exactly the viewers the
// public route serves, and additionally requires the page's own viewer (SSRViewerHeader) to be the
// session resolved here, else ReasonGenerationDataViewer. The answer is superjson there (the request is
// never marked for devalue).
//
// Served: a signed-in session that is not a moderator, an API key's user or banned (so
// assertGenerationDataAccess passes whatever generationDataRequiresLogin says,
// ownerOrModeratorViewer(ctx) is the session's user, actsAsModerator is false and ownerSeesHeld is
// true). Handed back by name: `verified-bot`, `generation-data-signed-out`, `generation-data-banned`,
// `generation-data-api-key`, `generation-data-moderator`, `generation-data-music-flag-unknown`,
// `generation-data-level-prefs-unread`, and generationdata.ParseInput's and generationdata.Serve's.
// The X-Feed-Go-No-Handback header changes none of these.
//
// The viewer's `music` flag (canSeeSongs) is read from Flipt per viewer as Node's feature flags read
// it. The domain cap, the board color and the browsing level are the request's, as createContext's
// features and modelFaceReader derive them. Cache policy is createContext's: nothing in this
// procedure's chain changes it for a session (keepCrawlerAnswerOutOfEdgeCache touches only signed-out
// crawlers), so a session's answer carries the private Cache-Control, as Node's does.
func (s *Server) computeGenerationDataFor(ctx context.Context, r *http.Request, ssr bool) (*computed, error) {
	d := s.GenerationDataRoute
	if d == nil || d.Cache == nil || d.Replica == nil || d.Prefs == nil || s.Resolver == nil {
		return nil, fallback.New("generation-data-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	imageID, err := generationdata.ParseInput(raw)
	if err != nil {
		return nil, err
	}
	if r.Header.Get(verifiedBotHeader) != "" || verifiedCrawler(r) {
		return nil, fallback.New("verified-bot")
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	switch {
	case user == nil:
		return nil, fallback.New(ReasonGenerationDataSignedOut)
	case user.Banned:
		return nil, fallback.New("generation-data-banned")
	case user.APIKey:
		return nil, fallback.New(ReasonGenerationDataAPIKey)
	case user.IsModerator:
		return nil, fallback.New(ReasonGenerationDataModerator)
	}
	if ssr {
		if got, want := r.Header.Get(SSRViewerHeader), strconv.Itoa(user.ID); got != want {
			return nil, fallback.Newf(ReasonGenerationDataViewer, "page %q, resolved %q", got, want)
		}
	}
	if s.Music == nil {
		return nil, fallback.New(ReasonGenerationDataMusicUnknown)
	}
	music, err := s.Music.Enabled(ctx, strconv.Itoa(user.ID), fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID))
	if err != nil {
		return nil, fallback.Wrap(ReasonGenerationDataMusicUnknown, err)
	}
	canViewNsfw := browsing.CanViewNsfw(s.Hosts.ColorOf(r.Host), regionMatches(s.RegionRules, r), false)
	// requestDomainBrowsingLevelCap: a request with no Host is held to PG.
	cap := browsing.DomainCap(true, canViewNsfw)
	if r.Host == "" {
		cap = browsing.PublicLevels
	}
	v, err := generationdata.Serve(ctx, d, generationdata.Request{
		ImageID:     imageID,
		ViewerID:    user.ID,
		Music:       music,
		Cap:         cap,
		Red:         s.Hosts.BoardColorOf(r.Host, s.HostPrimaries) == "red",
		ShowSfwFace: func() (bool, error) { return generationDataShowsSfwFace(r, user, canViewNsfw) },
	})
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// generationDataShowsSfwFace is modelFaceReader(ctx).showSfwFace for user, a signed-in session that is
// not a moderator: showsSfwFace of getRequestBrowsingLevel (PG for a request with no Host; otherwise
// SFW where the domain shows no mature content, else the saved level). The saved level unreadable where
// it is read is ReasonGenerationDataLevelUnread.
func generationDataShowsSfwFace(r *http.Request, user *auth.SessionUser, canViewNsfw bool) (bool, error) {
	if r.Host == "" {
		return generationdata.ShowsSfwFace(browsing.PublicLevels), nil
	}
	if canViewNsfw && user.BrowsingPrefsUnread {
		return false, fallback.New(ReasonGenerationDataLevelUnread)
	}
	return generationdata.ShowsSfwFace(browsing.RequestLevel(true, false, user.BrowsingLevel, user.ShowNsfw, canViewNsfw)), nil
}
