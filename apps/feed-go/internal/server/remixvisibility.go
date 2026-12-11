package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureRemixVisibility is the tRPC procedure served on the public route only with
// Server.ServeRemixVisibility (FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY, default off; DESIGN.md §25). It
// has no shadow.
const ProcedureRemixVisibility = "placement.getRemixGalleryVisibility"

// EndpointRemixVisibility is its feed_endpoint label.
const EndpointRemixVisibility = "remix-gallery-visibility"

// errRemixVisibilityOff is the `remix-gallery-visibility-off` fallback: the public route with
// ServeRemixVisibility off.
var errRemixVisibilityOff = fallback.New("remix-gallery-visibility-off")

// ServeRemixVisibilityHTTP is the public route of `placement.getRemixGalleryVisibility`. Off (the
// default), every request is the `remix-gallery-visibility-off` fallback: nothing is computed or read,
// the request is proxied to the Node app as it came. On, it runs the gates every public tRPC route runs
// and then computeRemixVisibility.
func (s *Server) ServeRemixVisibilityHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeRemixVisibility {
		off = errRemixVisibilityOff
	}
	fn := s.computeRemixVisibility
	if s.computeRemixVisibilityFn != nil {
		fn = s.computeRemixVisibilityFn
	}
	s.serve(w, r, EndpointRemixVisibility, ProcedureRemixVisibility, off, fn)
}

// computeRemixVisibility answers a `placement.getRemixGalleryVisibility` request (the router's query over
// getRemixGalleryVisibility), or returns a fallback.
//
// Served: signed out, and a signed-in session that is neither a moderator, an API key's user nor banned
// (the host's owner only with FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER: remixgallery.ServeVisibility
// otherwise hands that view back as `remix-visibility-owner`), on a host the router's
// host check admits (ServeVisibility runs it first, with the request's domain cap; a host it cannot show
// is admitted is `remix-visibility-host-not-visible`, and Node answers it). Handed back:
// `verified-bot`, `remix-gallery-moderator`, `remix-gallery-api-key`, `remix-gallery-banned`, and
// `remix-gallery-unconfigured` without the primary reads.
//
// The level is the router's, as for the cards (with this schema's default, every level); the domain's
// servable levels only reach the pending rows, which are handed back.
func (s *Server) computeRemixVisibility(ctx context.Context, r *http.Request) (*computed, error) {
	if s.RemixGallery == nil || s.RemixGallery.Primary == nil || s.Resolver == nil {
		return nil, fallback.New("remix-gallery-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	in, err := remixgallery.ParseVisibilityInput(raw)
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
	viewerID := 0
	if user != nil {
		switch {
		case user.Banned:
			return nil, fallback.New("remix-gallery-banned")
		case user.APIKey:
			return nil, fallback.New("remix-gallery-api-key")
		case user.IsModerator:
			return nil, fallback.New("remix-gallery-moderator")
		}
		viewerID = user.ID
	}
	color := s.Hosts.ColorOf(r.Host)
	domainCap := browsing.DomainCap(user != nil, browsing.CanViewNsfw(color, regionMatches(s.RegionRules, r), false))
	// The host check's media cap (requestDomainBrowsingLevelCap): a request with no Host is held to PG.
	mediaCap := domainCap
	if r.Host == "" {
		mediaCap = browsing.PublicLevels
	}
	v, err := remixgallery.ServeVisibility(ctx, s.RemixGallery, remixgallery.VisibilityRequest{
		Input:    in,
		Level:    in.VisibilityLevel(domainCap, color == "green"),
		ViewerID: viewerID,
		Cap:      mediaCap,
	})
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if user == nil {
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
