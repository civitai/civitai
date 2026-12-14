package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/resourceselect"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureResourceSelect is the tRPC procedure served on the public route only with
// Server.ServeResourceSelect (FEED_GO_RESOURCE_SELECT_SERVE, default off; DESIGN.md §23). It has no
// shadow.
const ProcedureResourceSelect = "model.getResourceSelect"

// EndpointResourceSelect is its feed_endpoint label.
const EndpointResourceSelect = "resource-select"

// errResourceSelectOff is the `resource-select-off` fallback: the public route with the switch off.
var errResourceSelectOff = fallback.New("resource-select-off")

// ServeResourceSelectHTTP is the public route of `model.getResourceSelect`. Off (the default), every
// request is the `resource-select-off` fallback: nothing is computed or read and no serve slot is
// taken. On, it runs the gates every public tRPC route runs and then computeResourceSelect.
func (s *Server) ServeResourceSelectHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeResourceSelect {
		off = errResourceSelectOff
	}
	fn := s.computeResourceSelect
	if s.computeResourceSelectFn != nil {
		fn = s.computeResourceSelectFn
	}
	s.serve(w, r, EndpointResourceSelect, ProcedureResourceSelect, off, fn)
}

// computeResourceSelect answers a `model.getResourceSelect` request (the router's query over
// getResourceSelectModels with `ctx.user`), or returns a fallback.
//
// Served: signed out, and a signed-in session that is not an API key's user or banned (a banned
// session is Node's null user, which is not modelled here). Handed back: `verified-bot`,
// `resource-select-api-key`, `resource-select-banned`. The procedure takes no browsing level, so the
// domain cap changes nothing; the viewer's id decides the private-model clause and the `mine` tab.
//
// Cache policy is createContext's: a signed-out answer carries the public TTL, a session's none.
func (s *Server) computeResourceSelect(ctx context.Context, r *http.Request) (*computed, error) {
	if s.ResourceSelect == nil || s.Resolver == nil {
		return nil, fallback.New("resource-select-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	in, err := resourceselect.Parse(raw)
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
			return nil, fallback.New("resource-select-banned")
		case user.APIKey:
			return nil, fallback.New("resource-select-api-key")
		}
		viewerID = user.ID
	}
	v, err := resourceselect.Serve(ctx, s.ResourceSelect, resourceselect.Request{Input: in, ViewerID: viewerID})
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
