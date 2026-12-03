package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/remixgallery"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureRemixCards is the tRPC procedure served on the public route only with Server.ServeRemixCards
// (FEED_GO_REMIX_GALLERY_SERVE_CARDS, default off; DESIGN.md §22). It has no shadow.
const ProcedureRemixCards = "placement.getRemixGalleryCardSummaries"

// EndpointRemixCards is its feed_endpoint label.
const EndpointRemixCards = "remix-gallery-cards"

// errRemixCardsOff is the `remix-gallery-cards-off` fallback: the public route with ServeRemixCards off.
var errRemixCardsOff = fallback.New("remix-gallery-cards-off")

// ServeRemixCardsHTTP is the public route of `placement.getRemixGalleryCardSummaries`. With
// ServeRemixCards off (the default) every request is the `remix-gallery-cards-off` fallback: nothing is
// computed or read and no serve slot is taken, the request is proxied to the Node app as it came. On,
// it runs the gates every public tRPC route runs (the API request policy, the origin check, a serve
// slot, the request budget) and then computeRemixCards.
func (s *Server) ServeRemixCardsHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeRemixCards {
		off = errRemixCardsOff
	}
	fn := s.computeRemixCards
	if s.computeRemixCardsFn != nil {
		fn = s.computeRemixCardsFn
	}
	s.serve(w, r, EndpointRemixCards, ProcedureRemixCards, off, fn)
}

// computeRemixCards answers a `placement.getRemixGalleryCardSummaries` request (the router's query over
// getRemixGalleryCardSummaries), or returns a fallback.
//
// The viewer is resolved as on every public tRPC route (a session cookie; an API credential as the
// resolver decides). Served: signed out, and a signed-in session that is neither a moderator, an API
// key's user nor banned. Handed back: `verified-bot` (a verified crawler's domain cap and cache policy
// are not modelled here), `remix-gallery-moderator`, `remix-gallery-api-key`, `remix-gallery-banned`.
//
// The level is the router's: applyDomainFeature on the raw input (the cap of the request's domain:
// signed out PG, signed in where NSFW is not viewable PG/PG13), the schema's PG default, then
// viewerBrowsingLevel (SFW on the green domain).
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a signed-out answer
// carries the public TTL and a session's none.
func (s *Server) computeRemixCards(ctx context.Context, r *http.Request) (*computed, error) {
	if s.RemixGallery == nil || s.Resolver == nil {
		return nil, fallback.New("remix-gallery-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := trpc.ParseInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	in, err := remixgallery.ParseCardsInput(raw)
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
	v, err := remixgallery.ServeCards(ctx, s.RemixGallery, remixgallery.CardsRequest{
		Input:    in,
		Level:    in.CardsLevel(domainCap, color == "green"),
		ViewerID: viewerID,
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
