package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/activesales"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ProcedureActiveSales is the tRPC procedure served on the public route only with
// Server.ServeActiveSales (FEED_GO_SERVE_ACTIVE_SALES, default off; DESIGN.md §28). It has no shadow.
const ProcedureActiveSales = "model.getActiveSales"

// EndpointActiveSales is its feed_endpoint label.
const EndpointActiveSales = "active-sales"

// Hand-back reasons of the route itself (the input's and activesales.Serve's are theirs).
const (
	// ReasonActiveSalesSignedOut: a signed-out request. createContext gives Node's signed-out answer the
	// public TTL, and the web client sends signed-out browsers to /api/trpc; this port answers sessions
	// only.
	ReasonActiveSalesSignedOut = "active-sales-signed-out"
)

// errActiveSalesOff is the `active-sales-off` fallback: the public route with the switch off.
var errActiveSalesOff = fallback.New("active-sales-off")

// ServeActiveSalesHTTP is the public route of `model.getActiveSales`. Off (the default), every request
// is the `active-sales-off` fallback: nothing is computed or read and no serve slot is taken, the
// request is proxied to the Node app as it came. On, it runs the gates every public tRPC route runs and
// then computeActiveSales.
func (s *Server) ServeActiveSalesHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeActiveSales {
		off = errActiveSalesOff
	}
	fn := s.computeActiveSales
	if s.computeActiveSalesFn != nil {
		fn = s.computeActiveSalesFn
	}
	s.serve(w, r, EndpointActiveSales, ProcedureActiveSales, off, fn)
}

// computeActiveSales answers a `model.getActiveSales` request (getActiveSalesForModels over the
// input's ids at this instant), or returns a fallback.
//
// Served: a signed-in session that is not an API key's user or banned. The procedure reads no viewer
// (publicProcedure, no viewer branch), so a moderator gets the answer everyone gets. Handed back by
// name: `verified-bot`, `active-sales-signed-out`, `active-sales-banned`, `active-sales-api-key` (the
// procedure's ModelsRead scope check is not modelled), and activesales.ParseInput's and
// activesales.Serve's. The X-Feed-Go-No-Handback header changes none of these.
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a session's answer
// carries the private Cache-Control, as Node's does (devalue for a web client that reads it, else
// superjson).
func (s *Server) computeActiveSales(ctx context.Context, r *http.Request) (*computed, error) {
	if s.ActiveSales == nil || s.ActiveSales.Cache == nil || s.ActiveSales.Replica == nil || s.Resolver == nil {
		return nil, fallback.New("active-sales-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	ids, err := activesales.ParseInput(raw)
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
	switch {
	case user == nil:
		return nil, fallback.New(ReasonActiveSalesSignedOut)
	case user.Banned:
		return nil, fallback.New("active-sales-banned")
	case user.APIKey:
		return nil, fallback.New("active-sales-api-key")
	}
	v, err := activesales.Serve(ctx, s.ActiveSales, ids, clock.Now())
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
