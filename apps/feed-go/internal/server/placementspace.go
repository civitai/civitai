package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/placementspace"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedurePlacementSpace is the tRPC procedure served on the public route only with
// Server.ServePlacementSpace (FEED_GO_SERVE_PLACEMENT_SPACE, default off; DESIGN.md §32). It has no
// shadow.
const ProcedurePlacementSpace = "placement.getSpace"

// EndpointPlacementSpace is its feed_endpoint label.
const EndpointPlacementSpace = "placement-space"

// errPlacementSpaceOff is the `placement-space-off` fallback: the public route with the switch off.
var errPlacementSpaceOff = fallback.New("placement-space-off")

// ServePlacementSpaceHTTP is the public route of `placement.getSpace`. Off (the default), every request
// is the `placement-space-off` fallback: nothing is computed or read and no serve slot is taken, the
// request is proxied to the Node app as it came. On, it runs the gates every public tRPC route runs and
// then computePlacementSpace.
func (s *Server) ServePlacementSpaceHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServePlacementSpace {
		off = errPlacementSpaceOff
	}
	fn := s.computePlacementSpace
	if s.computePlacementSpaceFn != nil {
		fn = s.computePlacementSpaceFn
	}
	s.serve(w, r, EndpointPlacementSpace, ProcedurePlacementSpace, off, fn)
}

// computePlacementSpace answers a `placement.getSpace` request (the router's query over
// resolvePlacementSpaceFor, `placement-space-read-cache` off), or returns a fallback.
//
// Served: signed out, and a signed-in session that is not an API key's user or banned. The procedure
// reads no viewer for a sticker space (assertPromotionSurfaceReadable reads the viewer's features for a
// promotion surface only, which placementspace.Serve hands back), so a moderator gets the answer
// everyone gets. Handed back by name: `verified-bot`, `placement-space-banned`,
// `placement-space-api-key` (a bearer credential's scope check is not modelled), and
// placementspace.ParseInput's and placementspace.Serve's. The X-Feed-Go-No-Handback header changes none
// of these.
//
// Cache policy is createContext's: a session's answer carries the private Cache-Control, a signed-out
// one the public TTL (devalue for a web client that reads it, else superjson).
func (s *Server) computePlacementSpace(ctx context.Context, r *http.Request) (*computed, error) {
	if s.PlacementSpace == nil || s.PlacementSpace.Primary == nil || s.PlacementSpace.Replica == nil || s.Resolver == nil {
		return nil, fallback.New("placement-space-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	in, err := placementspace.ParseInput(raw)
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
	if user != nil {
		switch {
		case user.Banned:
			return nil, fallback.New("placement-space-banned")
		case user.APIKey:
			return nil, fallback.New("placement-space-api-key")
		}
	}
	v, err := placementspace.Serve(ctx, s.PlacementSpace, in)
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
