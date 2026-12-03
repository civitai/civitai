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
// The viewer is resolved to hand back a credential the app would refuse or read otherwise (a bearer
// this service does not decide, a session it cannot read; the procedure's `UserRead` scope is held by
// every key Resolve answers), and as eventViewerOf(ctx) for the one decision that depends on it: a
// block's `featureFlag` (homeblock.Deps.ServeFlagged). A banned session has no ctx.user (trpcViewer
// moves it to bannedUser), so it is decided as signed out. Every other answer is the same for every
// viewer.
//
// Cache policy: edgeCacheIt({ ttl: 60 }) sets the public 60/60/30 TTL on every answer that is not a
// batch, not a verified crawler's and not skipped by the controller, signed in or not (createContext's
// canCache is always true). The controller skips a gated block's answer (homeblock.Answer.Private),
// and a verified crawler's carries no TTL (edgeCacheIt's reqTTL 0): both take the private default
// (and devalue for a web bundle that reads it, on a pool that writes it). Announcement and viewer-only
// blocks are handed back.
func (s *Server) computeHomeBlock(ctx context.Context, r *http.Request) (*computed, error) {
	if s.HomeBlock == nil || s.Resolver == nil {
		return nil, fallback.New("home-block-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := trpc.ParseInput(r)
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
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	var viewer *homeblock.Viewer
	if user != nil && !user.Banned {
		viewer = &homeblock.Viewer{ID: user.ID, IsModerator: user.IsModerator, APIKey: user.APIKey}
	}
	a, err := homeblock.ServeFor(ctx, s.HomeBlock, homeblock.Request{ID: id, Domain: domain, Viewer: viewer})
	if err != nil {
		return nil, err
	}
	out := &computed{value: a.Value}
	if !a.Private && !s.servesCrawler(r) {
		out.ttl = &trpc.SignedOutTTL
	}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
