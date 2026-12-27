package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/placementspace"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureFreeStanding is the tRPC procedure served on the public route only with
// Server.ServeFreeStanding (FEED_GO_SERVE_FREE_STANDING, default off; DESIGN.md §42). It has no shadow.
const ProcedureFreeStanding = "placement.getFreeStanding"

// EndpointFreeStanding is its feed_endpoint label.
const EndpointFreeStanding = "free-standing"

// The route's viewer hand-backs. The procedure is protectedProcedure: Node answers a signed-out or
// deleted viewer 401 and a banned one 403, and checks an API key's scope (the default), which this port
// does not model. Each is handed back, so the app answers it as it always has.
const (
	ReasonFreeStandingSignedOut = "free-standing-signed-out"
	ReasonFreeStandingBanned    = "free-standing-banned"
	ReasonFreeStandingAPIKey    = "free-standing-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonFreeStandingDeleted   = "free-standing-deleted"
)

// errFreeStandingOff is the `free-standing-off` fallback: the public route with the switch off.
var errFreeStandingOff = fallback.New("free-standing-off")

// ServeFreeStandingHTTP is the public route of `placement.getFreeStanding`. Off (the default), every
// request is the `free-standing-off` fallback: nothing is computed or read and no serve slot is taken,
// the request is proxied to the Node app as it came.
func (s *Server) ServeFreeStandingHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureFreeStanding)
}

// computeFreeStanding answers a `placement.getFreeStanding` request (placementspace.FreeStanding for the
// session's user at this instant), or returns a fallback.
//
// Served: a GET from a signed-in session that is not banned, deleted or an API key's user, a moderator
// included (the procedure reads no viewer but the session's id). The input is getPlacementSpaceSchema's
// (placementspace.ParseInput). Handed back by name: `verified-bot`, the four viewer reasons above,
// placementspace.ParseInput's and placementspace.FreeStanding's. The X-Feed-Go-No-Handback header
// changes none of these.
//
// Cache policy is createContext's for a session: the private Cache-Control (no edgeCacheIt).
func (s *Server) computeFreeStanding(ctx context.Context, r *http.Request) (*computed, error) {
	if s.FreeStanding == nil || s.Resolver == nil {
		return nil, fallback.New("free-standing-unconfigured")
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
	switch {
	case user == nil:
		return nil, fallback.New(ReasonFreeStandingSignedOut)
	case user.Banned:
		return nil, fallback.New(ReasonFreeStandingBanned)
	case user.APIKey:
		return nil, fallback.New(ReasonFreeStandingAPIKey)
	}
	// requireSignedIn: a cached user with a truthy `deletedAt` is UNAUTHORIZED; one this package does not
	// read as JS does is handed back too.
	if deleted, known := user.Deleted(); deleted || !known {
		return nil, fallback.New(ReasonFreeStandingDeleted)
	}
	v, err := placementspace.FreeStanding(ctx, s.FreeStanding, user.ID, in, clock.Now())
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
