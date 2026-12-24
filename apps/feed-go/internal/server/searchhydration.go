package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/searchhydration"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureSearchHydration is the tRPC procedure served on the public route only with
// Server.ServeSearchHydration (FEED_GO_SERVE_SEARCH_HYDRATION, default off; DESIGN.md §42). It has no
// shadow.
const ProcedureSearchHydration = "user.getSearchHydration"

// EndpointSearchHydration is its feed_endpoint label.
const EndpointSearchHydration = "search-hydration"

// The route's viewer hand-backs: a banned session's context is not modelled, and an API key's scope
// check (the default) is not either.
const (
	ReasonSearchHydrationBanned = "search-hydration-banned"
	ReasonSearchHydrationAPIKey = "search-hydration-api-key" //nolint:gosec // G101: a fallback reason, not a credential
)

// errSearchHydrationOff is the `search-hydration-off` fallback: the public route with the switch off.
var errSearchHydrationOff = fallback.New("search-hydration-off")

// ServeSearchHydrationHTTP is the public route of `user.getSearchHydration`. Off (the default), every
// request is the `search-hydration-off` fallback, proxied to the Node app as it came.
func (s *Server) ServeSearchHydrationHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureSearchHydration)
}

// computeSearchHydration answers a `user.getSearchHydration` request (searchhydration.Serve), or returns
// a fallback.
//
// Served: signed out, and a signed-in session that is not banned or an API key's user; the answer reads
// no viewer (imageForViewer runs as a non-moderator for everyone), so a moderator gets the answer
// everyone gets. Handed back by name: `verified-bot`, the two viewer reasons above, and
// searchhydration.ParseInput's. The X-Feed-Go-No-Handback header changes none of these.
//
// Cache policy is createContext's (the procedure has no edgeCacheIt): a signed-out answer the public
// TTL, a session's the private Cache-Control.
func (s *Server) computeSearchHydration(ctx context.Context, r *http.Request) (*computed, error) {
	if s.SearchHydration == nil || s.Resolver == nil {
		return nil, fallback.New("search-hydration-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		if errors.Is(err, trpc.ErrNoInput) {
			return nil, fallback.New("input-invalid")
		}
		return nil, fallback.Wrap("input-envelope", err)
	}
	ids, err := searchhydration.ParseInput(raw)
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
			return nil, fallback.New(ReasonSearchHydrationBanned)
		case user.APIKey:
			return nil, fallback.New(ReasonSearchHydrationAPIKey)
		}
	}
	v, err := searchhydration.Serve(ctx, s.SearchHydration, ids)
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
