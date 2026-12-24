package server

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureAssociated is the tRPC procedure shadowed at /internal/shadow/<it> (a model page's
// Suggested Resources), and served on the public route only with Server.ServeAssociated
// (FEED_GO_SERVE_ASSOCIATED, default off; DESIGN.md §17).
const ProcedureAssociated = "model.getAssociatedResourcesCardData"

// EndpointAssociated is its feed_endpoint label.
const EndpointAssociated = "model-associated"

// WildcardsFlag is the Flipt key of the app's `wildcards` feature flag (feature-flags.service.ts:
// availability ['public'], fliptKey 'wildcards'), read per viewer for a Wildcards card's canGenerate.
const WildcardsFlag = "wildcards"

// ReasonAssociatedAPIKey is a request whose session is an API key's user: the procedure's owner view
// and moderator view depend on the key's scope (isSessionOrFullUserKey, actsAsModerator), which this
// port does not model. The web client never sends one.
const ReasonAssociatedAPIKey = "model-assoc-api-key" //nolint:gosec // G101: a fallback reason, not a credential

// ReasonAssociatedSignedIn is a public-route request with a session (signed in, banned, or an API
// key's user) while FEED_GO_SERVE_ASSOCIATED_SIGNED_IN is off: the route serves signed-out sessions
// first, the class the shadow has measured (DESIGN.md §17.5). The shadow is not gated.
const ReasonAssociatedSignedIn = "model-associated-signed-in"

// errAssociatedOff is the `model-associated-off` fallback: the public route with the switch off.
var errAssociatedOff = fallback.New("model-associated-off")

// assocServeKey marks a request computed for the public route (not a shadow sample): the signed-in
// gate applies to it only.
type assocServeKey struct{}

// ServeAssociatedHTTP is the public route of `model.getAssociatedResourcesCardData`. Off (the
// default), every request is the `model-associated-off` fallback: nothing is computed or read and no
// serve slot is taken, the request is proxied to the Node app as it came. On, it runs the gates every
// public tRPC route runs and then computeAssociated, the compute the shadow compares, with the
// signed-in gate: a request with a session is the `model-associated-signed-in` hand-back unless
// ServeAssociatedSignedIn (FEED_GO_SERVE_ASSOCIATED_SIGNED_IN) is on too. A call of a tRPC batch
// (trpc_batch.go) runs the same route (associatedServeRoute), so the same switches and gate.
func (s *Server) ServeAssociatedHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureAssociated)
}

// associatedServeRoute is the public route's procedureRoute (batchRoutes): the switch's fallback when
// off, and the compute (computeAssociated, or a test's override) marked as the public route's
// (assocServeKey), so the signed-in gate applies to it, unbatched or in a batch alike.
func (s *Server) associatedServeRoute() procedureRoute {
	compute := s.computeAssociated
	if s.computeAssociatedFn != nil {
		compute = s.computeAssociatedFn
	}
	rt := procedureRoute{endpoint: EndpointAssociated, fn: func(ctx context.Context, r *http.Request) (*computed, error) {
		ctx = context.WithValue(ctx, assocServeKey{}, true)
		return compute(ctx, r.WithContext(ctx))
	}}
	if !s.ServeAssociated {
		rt.off = errAssociatedOff
	}
	return rt
}

// ShadowAssociatedHandler is the internal compare endpoint for the tRPC procedure
// `model.getAssociatedResourcesCardData`.
func (s *Server) ShadowAssociatedHandler(w http.ResponseWriter, r *http.Request) {
	s.shadowHandler(w, r, EndpointAssociated) //nolint:contextcheck // the sample is compared after the 202 is written, on the server's background context: it must outlive the request
}

// SyntheticAssociatedRequest rebuilds the request a model-associated sample describes.
func SyntheticAssociatedRequest(ctx context.Context, req ShadowRequest) (*http.Request, error) {
	return syntheticTRPCRequest(ctx, req, ProcedureAssociated)
}

// associatedRoute is compare's dispatch for the procedure: the request rebuild and the compute. How the
// answers are compared (the superjson envelope of an array of cards, keyed by model id) is
// CompareSelection's.
func (s *Server) associatedRoute(endpoint string) (
	build func(context.Context, ShadowRequest) (*http.Request, error),
	compute func(context.Context, *http.Request) (*computed, error),
	ok bool,
) {
	if endpoint != EndpointAssociated {
		return nil, nil, false
	}
	compute = s.computeAssociated
	if s.computeAssociatedFn != nil {
		compute = s.computeAssociatedFn
	}
	return SyntheticAssociatedRequest, compute, true
}

// computeAssociated answers a `model.getAssociatedResourcesCardData` request
// (getAssociatedResourcesCardDataHandler), or returns a fallback/other error: the shadow's compute and
// the public route's. Viewer, domain cap and region rules are read as for the gallery procedure (the
// same publicProcedure middleware). Cache policy is createContext's: nothing in this procedure's chain
// changes it for the ported answers (only an article card can keep one out of the edge cache, and an
// article is handed back), so a signed-out answer carries the public TTL and a session's none. Encoded
// as devalue for a web client that reads it on the public route (encode), else superjson (the shadow).
func (s *Server) computeAssociated(ctx context.Context, r *http.Request) (*computed, error) {
	req, signedOut, err := s.prepareAssociated(ctx, r)
	if err != nil {
		return nil, err
	}
	ans, err := modelfeed.ServeAssociated(ctx, s.Associated, req)
	if err != nil {
		return nil, err
	}
	out := &computed{value: ans.Value, trivial: ans.Trivial, viewerClass: ans.ViewerClass}
	if signedOut {
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// prepareAssociated is computeAssociated up to the handler call, and whether there is no session user
// at all.
func (s *Server) prepareAssociated(ctx context.Context, r *http.Request) (modelfeed.AssocRequest, bool, error) {
	if s.Associated == nil {
		return modelfeed.AssocRequest{}, false, fallback.New("model-assoc-unconfigured")
	}
	if r.Method != http.MethodGet {
		return modelfeed.AssocRequest{}, false, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return modelfeed.AssocRequest{}, false, fallback.Wrap("input-envelope", err)
	}
	in, err := modelfeed.ParseAssociated(raw)
	if err != nil {
		return modelfeed.AssocRequest{}, false, err
	}
	if r.Header.Get(verifiedBotHeader) != "" || verifiedCrawler(r) {
		return modelfeed.AssocRequest{}, false, fallback.New("verified-bot")
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return modelfeed.AssocRequest{}, false, err
	}
	if serving, _ := ctx.Value(assocServeKey{}).(bool); serving && user != nil && !s.ServeAssociatedSignedIn {
		return modelfeed.AssocRequest{}, false, fallback.New(ReasonAssociatedSignedIn)
	}
	if user != nil && user.APIKey {
		return modelfeed.AssocRequest{}, false, fallback.New(ReasonAssociatedAPIKey)
	}
	authorized := user != nil && !user.Banned
	isModerator := authorized && user.IsModerator
	color := s.Hosts.ColorOf(r.Host)
	restricted := regionMatches(s.RegionRules, r)
	req := modelfeed.AssocRequest{
		Input:      in,
		Banned:     user != nil && user.Banned,
		Cap:        browsing.DomainCap(authorized, browsing.CanViewNsfw(color, restricted, isModerator)),
		BoardColor: s.Hosts.BoardColorOf(r.Host, s.HostPrimaries),
		Green:      greenHost(r.Host, s.Hosts),
		Wildcards:  s.wildcardsFlag(r.Host, user),
	}
	if authorized {
		req.Viewer = &modelfeed.Viewer{ID: user.ID, Username: user.Username, IsModerator: isModerator}
	}
	return req, user == nil, nil
}

// greenHost is ctx.features.isGreen (availability ['public', 'green']) for a request to host: the
// whole Host header, lowercased, among the green hosts, so a host with a port is not green (no
// configured host carries one); no host at all is green (hasFeature's `!host` matches every server).
func greenHost(host string, hosts browsing.HostColors) bool {
	if host == "" {
		return true
	}
	if strings.Contains(host, ":") {
		return false
	}
	return hosts.ColorOf(host) == "green"
}

// wildcardsFlag is ctx.features.wildcards for the request's viewer, read lazily (only a shown
// Wildcards card asks): the Flipt evaluation Node's hasFeature makes, as the user (their id and
// buildFliptContext(user, host)) signed in, `anonymous` and the anonymous context signed out, each with
// the host's `domain`. The flag has no region or server availability, so Flipt's answer is the flag.
// nil without a reader (no Flipt configured): such a card falls back. A banned session never reaches it
// (ServeAssociated hands it back first).
func (s *Server) wildcardsFlag(host string, user *auth.SessionUser) func(context.Context) (bool, error) {
	if s.WildcardsReader == nil {
		return nil
	}
	color := GenerationDataColor(host, s.Hosts, s.HostPrimaries)
	entity, evalCtx := fliptuser.AnonymousEntityID, fliptuser.AnonymousContext(s.FliptDeploymentID)
	if user != nil {
		entity, evalCtx = strconv.Itoa(user.ID), fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID)
	}
	if color != "" {
		evalCtx["domain"] = color
	}
	reader := s.WildcardsReader
	return func(ctx context.Context) (bool, error) {
		return reader.Enabled(ctx, entity, evalCtx)
	}
}
