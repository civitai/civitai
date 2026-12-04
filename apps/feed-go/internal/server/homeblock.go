package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/homeblock"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureHomeBlock is the tRPC procedure served on the public route only with Server.ServeHomeBlock
// (FEED_GO_SERVE_HOME_BLOCK, default off; DESIGN.md §21). It has no shadow.
const ProcedureHomeBlock = "homeBlock.getHomeBlock"

// EndpointHomeBlock is its feed_endpoint label.
const EndpointHomeBlock = "home-block"

// errHomeBlockOff is the `home-block-off` fallback: the public homeBlock.getHomeBlock route with
// ServeHomeBlock off.
var errHomeBlockOff = fallback.New("home-block-off")

// ServeHomeBlockHTTP is the public route of `homeBlock.getHomeBlock`. With ServeHomeBlock off (the
// default) every request is the `home-block-off` fallback: nothing is computed or read and no serve slot
// is taken, the request is proxied to the Node app as it came. On, it runs the gates every public tRPC
// route runs (the API request policy, the origin check, a serve slot, the request budget) and then
// computeHomeBlock.
func (s *Server) ServeHomeBlockHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeHomeBlock {
		off = errHomeBlockOff
	}
	fn := s.computeHomeBlock
	if s.computeHomeBlockFn != nil {
		fn = s.computeHomeBlockFn
	}
	s.serve(w, r, EndpointHomeBlock, ProcedureHomeBlock, off, fn)
}

// computeHomeBlock answers a `homeBlock.getHomeBlock` request (getHomeBlocksByIdHandler) from the
// shared entry (homeblock.Serve), or returns a fallback.
//
// The viewer is resolved only to hand back a credential the app would refuse or read otherwise (a
// bearer this service does not decide, a session it cannot read; the procedure's `UserRead` scope is
// held by every key Resolve answers): every answer served here is the same for every viewer, signed in
// or not, which is why a block gated per viewer (a `featureFlag`, an Event) is handed back
// (homeblock.Serve).
//
// Cache policy: edgeCacheIt({ ttl: 60 }) sets the public 60/60/30 TTL on every answer that is not a
// batch, not a verified crawler's and not skipped by the controller, signed in or not (createContext's
// canCache is always true); the blocks answered here are never skipped (Announcement, gated and
// viewer-only blocks are handed back). A verified crawler's answer carries no TTL (edgeCacheIt's
// reqTTL 0), so the private default.
func (s *Server) computeHomeBlock(ctx context.Context, r *http.Request) (*computed, error) {
	if s.HomeBlock == nil || s.Resolver == nil {
		return nil, fallback.New("home-block-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	id, err := homeblock.ParseInput(raw)
	if err != nil {
		return nil, err
	}
	domain, err := homeblock.Domain(r.Host, s.Hosts, s.HostPrimaries)
	if err != nil {
		return nil, err
	}
	if err := s.verifiedBotFallback(r); err != nil {
		return nil, err
	}
	if _, err := s.Resolver.Resolve(ctx, r); err != nil {
		return nil, err
	}
	v, err := homeblock.Serve(ctx, s.HomeBlock, homeblock.Request{ID: id, Domain: domain})
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if !s.servesCrawler(r) {
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
