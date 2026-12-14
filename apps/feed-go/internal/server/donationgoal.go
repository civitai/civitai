package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/donationgoal"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ProcedureDonationGoal is the tRPC procedure served on the public route only with
// Server.ServeDonationGoal (FEED_GO_SERVE_DONATION_GOAL, default off; DESIGN.md §34). It has no shadow.
const ProcedureDonationGoal = "modelVersion.donationGoal"

// EndpointDonationGoal is its feed_endpoint label.
const EndpointDonationGoal = "donation-goal"

// Hand-back reasons of the route itself (the input's and donationgoal.Serve's are theirs).
const (
	// ReasonDonationGoalSignedOut: a signed-out request. createContext gives Node's signed-out answer the
	// public TTL, and the web client sends signed-out browsers to /api/trpc; this port answers sessions
	// only.
	ReasonDonationGoalSignedOut = "donation-goal-signed-out"
	// ReasonDonationGoalModerator: a moderator, whom Node answers the privileged variant
	// (getOwnerDonationGoals), not modelled.
	ReasonDonationGoalModerator = "donation-goal-moderator"
)

// errDonationGoalOff is the `donation-goal-off` fallback: the public route with the switch off.
var errDonationGoalOff = fallback.New("donation-goal-off")

// ServeDonationGoalHTTP is the public route of `modelVersion.donationGoal`. Off (the default), every
// request is the `donation-goal-off` fallback: nothing is computed or read and no serve slot is taken,
// the request is proxied to the Node app as it came. On, it runs the gates every public tRPC route runs
// and then computeDonationGoal.
func (s *Server) ServeDonationGoalHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeDonationGoal {
		off = errDonationGoalOff
	}
	fn := s.computeDonationGoal
	if s.computeDonationGoalFn != nil {
		fn = s.computeDonationGoalFn
	}
	s.serve(w, r, EndpointDonationGoal, ProcedureDonationGoal, off, fn)
}

// computeDonationGoal answers a `modelVersion.donationGoal` request (the handler's visibility gate, then
// modelVersionDonationGoal for this viewer at this instant), or returns a fallback.
//
// Served: a signed-in session that is not an API key's user, banned or a moderator, and that does not
// own the version's model (donationgoal.Serve). Handed back by name: `verified-bot`,
// `donation-goal-signed-out`, `donation-goal-banned`, `donation-goal-api-key` (the procedure's ModelsRead
// scope check and ownerOrModeratorViewer's key rule are not modelled), `donation-goal-moderator`, and
// donationgoal.ParseInput's and donationgoal.Serve's. The X-Feed-Go-No-Handback header changes none of
// these.
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a session's answer
// carries the private Cache-Control, as Node's does (devalue for a web client that reads it, else
// superjson).
func (s *Server) computeDonationGoal(ctx context.Context, r *http.Request) (*computed, error) {
	d := s.DonationGoal
	if d == nil || d.Cache == nil || d.Cache.Redis == nil || d.Replica == nil || s.Resolver == nil {
		return nil, fallback.New("donation-goal-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	id, err := donationgoal.ParseInput(raw)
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
		return nil, fallback.New(ReasonDonationGoalSignedOut)
	case user.Banned:
		return nil, fallback.New("donation-goal-banned")
	case user.APIKey:
		return nil, fallback.New("donation-goal-api-key")
	case user.IsModerator:
		return nil, fallback.New(ReasonDonationGoalModerator)
	}
	v, err := donationgoal.Serve(ctx, d, id, user.ID, clock.Now())
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
