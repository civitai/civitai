package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/engagedmodels"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ProcedureEngagedModels is the tRPC procedure served on the public route only with
// Server.ServeEngagedModels (FEED_GO_SERVE_ENGAGED_MODELS, default off; DESIGN.md §33). It has no shadow.
const ProcedureEngagedModels = "user.getEngagedModelsByIds"

// EndpointEngagedModels is its feed_endpoint label.
const EndpointEngagedModels = "engaged-models"

// Hand-back reasons of the route itself (the input's and engagedmodels.Serve's are theirs).
const (
	// ReasonEngagedModelsSignedOut: a signed-out request. The procedure is a protectedProcedure, so
	// Node answers it UNAUTHORIZED; the web client never sends it signed out.
	ReasonEngagedModelsSignedOut = "engaged-models-signed-out"
	// ReasonEngagedModelsDeleted: a session whose cached user carries a `deletedAt` that is truthy, or
	// that this service cannot read as JS does. protectedProcedure's requireSignedIn answers a deleted
	// user UNAUTHORIZED.
	ReasonEngagedModelsDeleted = "engaged-models-deleted"
)

// errEngagedModelsOff is the `engaged-models-off` fallback: the public route with the switch off.
var errEngagedModelsOff = fallback.New("engaged-models-off")

// ServeEngagedModelsHTTP is the public route of `user.getEngagedModelsByIds`. Off (the default), every
// request is the `engaged-models-off` fallback: nothing is computed or read and no serve slot is taken,
// the request is proxied to the Node app as it came. On, it runs the gates every public tRPC route runs
// and then computeEngagedModels.
func (s *Server) ServeEngagedModelsHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeEngagedModels {
		off = errEngagedModelsOff
	}
	fn := s.computeEngagedModels
	if s.computeEngagedModelsFn != nil {
		fn = s.computeEngagedModelsFn
	}
	s.serve(w, r, EndpointEngagedModels, ProcedureEngagedModels, off, fn)
}

// computeEngagedModels answers a `user.getEngagedModelsByIds` request (getUserEngagedModelsByIdsHandler
// over the viewer's id and the input's ids), or returns a fallback.
//
// Served: a signed-in session that is not an API key's user, banned or deleted; a moderator gets their
// own engagements, as anyone does (the procedure has no moderator branch). The procedure reads no
// feature flag. Handed back by name: `verified-bot`, `engaged-models-signed-out`,
// `engaged-models-banned` (isAuthed's FORBIDDEN), `engaged-models-deleted`, `engaged-models-api-key`
// (the procedure's UserRead scope check is not modelled), and engagedmodels.ParseInput's and
// engagedmodels.Serve's. The X-Feed-Go-No-Handback header changes none of these.
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a session's answer
// carries the private Cache-Control, as Node's does (devalue for a web client that reads it, else
// superjson).
func (s *Server) computeEngagedModels(ctx context.Context, r *http.Request) (*computed, error) {
	if s.EngagedModels == nil || s.EngagedModels.Replica == nil || s.Resolver == nil {
		return nil, fallback.New("engaged-models-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	ids, err := engagedmodels.ParseInput(raw)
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
		return nil, fallback.New(ReasonEngagedModelsSignedOut)
	case user.Banned:
		return nil, fallback.New("engaged-models-banned")
	case user.APIKey:
		return nil, fallback.New("engaged-models-api-key")
	}
	if deleted, known := user.Deleted(); deleted || !known {
		return nil, fallback.New(ReasonEngagedModelsDeleted)
	}
	v, err := engagedmodels.Serve(ctx, s.EngagedModels, user.ID, ids)
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
