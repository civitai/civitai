package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ProcedureHomeBlock is the tRPC procedure served on the public route only with Server.ServeHomeBlock
// (FEED_GO_SERVE_HOME_BLOCK, default off; DESIGN.md §21).
const ProcedureHomeBlock = "homeBlock.getHomeBlock"

// EndpointHomeBlock is its feed_endpoint label.
const EndpointHomeBlock = "home-block"

// ServeHomeBlockHTTP is the public route of `homeBlock.getHomeBlock`.
func (s *Server) ServeHomeBlockHTTP(w http.ResponseWriter, r *http.Request) {
	fn := s.computeHomeBlock
	if s.computeHomeBlockFn != nil {
		fn = s.computeHomeBlockFn
	}
	s.serve(w, r, EndpointHomeBlock, ProcedureHomeBlock, nil, fn)
}

// computeHomeBlock answers a `homeBlock.getHomeBlock` request, or returns a fallback.
func (s *Server) computeHomeBlock(_ context.Context, _ *http.Request) (*computed, error) {
	return nil, fallback.New("home-block-unimplemented")
}
