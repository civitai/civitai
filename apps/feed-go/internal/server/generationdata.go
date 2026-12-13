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
	// ReasonGenerationDataAPIKey: a full-scope personal API key's user, with
	// FEED_GO_GENERATION_DATA_SERVE_API_KEY off (Server.GenerationDataServeAPIKey; on, it is answered as
	// the session it reads as: generationDataViewer). Any other key is the resolver's `bearer-scoped-key`
	// with the switch off.
	ReasonGenerationDataAPIKey = "generation-data-api-key"
	// ReasonGenerationDataOAuthAudit: an OAuth client's token enforceTokenScope admits
	// (FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY on) on a request that carries no pending audit row (no
	// audit pool: Server.OAuthAudit nil). The app writes the external-OAuth scope-usage audit row for
	// every call it admits from such a token, so it answers the call.
	ReasonGenerationDataOAuthAudit = "generation-data-oauth-audit"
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
	if off == nil && s.generationDataOAuthKey() && s.OAuthAudit != nil {
		// A pending audit row the viewer step fills for an admitted OAuth client's token, written once
		// the answer is (oauth_audit.go), as on image.getInfinite.
		ctx, a := withOAuthAudit(r.Context())
		sw := &statusWriter{ResponseWriter: w}
		s.serve(sw, r.WithContext(ctx), EndpointGenerationData, ProcedureGenerationData, off, fn)
		s.writeOAuthAudit(ctx, a, sw, EndpointGenerationData, ProcedureGenerationData)
		return
	}
	s.serve(w, r, EndpointGenerationData, ProcedureGenerationData, off, fn)
}

// generationDataOAuthKey reports whether image.getGenerationData reads a key the app never caches (an
// OAuth client's token, an `Access` token) from its primary row (auth.ResolveOptions.Uncacheable):
// FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY, which needs FEED_GO_GENERATION_DATA_SERVE_API_KEY
// (keyScopeViewer decides such a key only with it).
func (s *Server) generationDataOAuthKey() bool {
	return s.GenerationDataServeAPIKey && s.GenerationDataServeOAuthKey
}

// errGenerationDataSSROff is the `generation-data-ssr-off` hand-back: the SSR serve endpoint with
// FEED_GO_GENERATION_DATA_SERVE_SSR off.
var errGenerationDataSSROff = fallback.New("generation-data-ssr-off")

// SSRServeGenerationDataHandler is `POST /internal/serve/image.getGenerationData` (DESIGN.md §36.6): the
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
// request (the image page's in-process prefetch, DESIGN.md §36.6): it serves exactly the viewers the
// public route serves, and additionally requires the page's own viewer (SSRViewerHeader) to be the
// session resolved here, else ReasonGenerationDataViewer. The answer is superjson there (the request is
// never marked for devalue).
//
// Served: a signed-in session that is not a moderator or banned (so assertGenerationDataAccess passes
// whatever generationDataRequiresLogin says, ownerOrModeratorViewer(ctx) is the session's user,
// actsAsModerator is false and ownerSeesHeld is true), and with FEED_GO_GENERATION_DATA_SERVE_API_KEY
// an API key's user as generationDataViewer reads it. Handed back by name: `verified-bot`,
// `generation-data-signed-out`, `generation-data-banned`, `generation-data-api-key` (the switch off),
// `generation-data-moderator`, `generation-data-music-flag-unknown`,
// `generation-data-level-prefs-unread`, generationDataViewer's, and generationdata.ParseInput's and
// generationdata.Serve's. The X-Feed-Go-No-Handback header changes none of these.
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
	user, keyUser, err := s.generationDataViewer(ctx, r)
	if err != nil {
		return nil, err
	}
	switch {
	case user == nil:
		return nil, fallback.New(ReasonGenerationDataSignedOut)
	case user.Banned:
		return nil, fallback.New("generation-data-banned")
	case user.APIKey && !s.GenerationDataServeAPIKey:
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
		KeyUser:     keyUser,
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

// generationDataViewer is image.getGenerationData's viewer: the resolver's answer, and with
// FEED_GO_GENERATION_DATA_SERVE_API_KEY on, the API key decided as the app decides it
// (keyScopeViewer against the procedure's `requiredScope: TokenScope.MediaRead`):
//
//   - a full-scope personal key: its user, read as a session reads (isSessionOrFullUserKey: the
//     owner's view, and a moderator's, which computeGenerationData hands back); keyUser false. The
//     caller limit counted it at the resolve (viewerSubject), as the app's callerRateLimit counts it
//     after enforceTokenScope passes TokenScope.Full;
//   - any other key holding MediaRead (or exactly TokenScope.Full on a key that is not a personal
//     one): its user with moderator rights withheld (withModeratorRightsFor) and keyUser true, so
//     generationdata.Serve reads it with neither the owner's nor the moderator's view; counted once
//     admitted (admitScopedKey);
//   - any other key: enforceTokenScope's 403 FORBIDDEN (nodeanswer.GenerationDataKeyScope), uncounted;
//   - an OAuth client's token (FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY, read from its primary row):
//     decided as any other key, and admitted only on a request carrying a pending audit row (the pool
//     the image.getInfinite audit writes through), else ReasonGenerationDataOAuthAudit;
//   - a key that stands for no session (a banned or memorialized user, the moderation account, a
//     client-credentials or runner token): signed out, as createContext reads it.
//
// Every other resolver answer (a key the principal cache does not hold, a revoked or expiring one, a
// due lastUsedAt write the service does not make, ...) is the resolver's hand-back, unchanged. Off,
// this is Resolve's answer: a scoped key is `bearer-scoped-key`.
func (s *Server) generationDataViewer(ctx context.Context, r *http.Request) (user *auth.SessionUser, keyUser bool, err error) {
	return s.keyScopeViewer(ctx, r, EndpointGenerationData)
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
