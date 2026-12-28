package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/auctions"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/entitycollaborators"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ProcedureEntityCollaborators and ProcedureAuctions are served on their public routes only with
// Server.ServeEntityCollaborators (FEED_GO_SERVE_ENTITY_COLLABORATORS) and Server.ServeAuctions
// (FEED_GO_SERVE_AUCTIONS), each default off (DESIGN.md §43). Neither has a shadow.
const (
	ProcedureEntityCollaborators = "entityCollaborator.get"
	ProcedureAuctions            = "auction.getAll"
)

// EndpointEntityCollaborators and EndpointAuctions are their feed_endpoint labels.
const (
	EndpointEntityCollaborators = "entity-collaborators"
	EndpointAuctions            = "auctions"
)

// The routes' viewer hand-backs. Both procedures are publicProcedure: a signed-out answer is the one
// createContext edge-caches (the public TTL), which these routes never write, and the web client sends
// either procedure to the Go transport only from a signed-in browser, so a signed-out call is handed
// back. A banned session's context is not modelled, and an API key's scope check (`ModelsRead`,
// `BountiesRead`) is not either.
const (
	ReasonEntityCollaboratorsSignedOut = "entity-collaborators-signed-out"
	ReasonEntityCollaboratorsBanned    = "entity-collaborators-banned"
	ReasonEntityCollaboratorsAPIKey    = "entity-collaborators-api-key" //nolint:gosec // G101: a fallback reason, not a credential
	ReasonAuctionsSignedOut            = "auctions-signed-out"
	ReasonAuctionsBanned               = "auctions-banned"
	ReasonAuctionsAPIKey               = "auctions-api-key" //nolint:gosec // G101: a fallback reason, not a credential
)

var (
	// errEntityCollaboratorsOff is the `entity-collaborators-off` fallback: the public route with its
	// switch off.
	errEntityCollaboratorsOff = fallback.New("entity-collaborators-off")
	// errAuctionsOff is the `auctions-off` fallback: the public route with its switch off.
	errAuctionsOff = fallback.New("auctions-off")
)

// ServeEntityCollaboratorsHTTP is the public route of `entityCollaborator.get`. Off (the default), every
// request is the `entity-collaborators-off` fallback: nothing is computed or read and no serve slot is
// taken, the request is proxied to the Node app as it came.
func (s *Server) ServeEntityCollaboratorsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureEntityCollaborators)
}

// ServeAuctionsHTTP is the public route of `auction.getAll` (`auctions-off` with its switch off).
func (s *Server) ServeAuctionsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureAuctions)
}

// signedInReadReasons are one signed-in public read's viewer hand-back reasons.
type signedInReadReasons struct{ signedOut, banned, apiKey string }

// signedInReadViewer hands back the viewers the signed-in public reads do not serve: signed out, banned,
// an API key's user. A moderator is served: neither answer reads the viewer.
func signedInReadViewer(user *auth.SessionUser, reasons signedInReadReasons) error {
	switch {
	case user == nil:
		return fallback.New(reasons.signedOut)
	case user.Banned:
		return fallback.New(reasons.banned)
	case user.APIKey:
		return fallback.New(reasons.apiKey)
	}
	return nil
}

// computeEntityCollaborators answers an `entityCollaborator.get` request
// (entitycollaborators.Serve), or returns a fallback.
//
// Served: a GET from a signed-in session that is not banned or an API key's user, for an entity with no
// collaborator rows (`[]`). The input is getEntityCollaboratorsInput's (entitycollaborators.ParseInput).
// Handed back by name: `verified-bot`, the three viewer reasons above, entitycollaborators.ParseInput's
// and entitycollaborators.Serve's. The X-Feed-Go-No-Handback header changes none of these.
//
// Cache policy is createContext's for a session (the procedure has no edgeCacheIt): the private
// Cache-Control, always.
func (s *Server) computeEntityCollaborators(ctx context.Context, r *http.Request) (*computed, error) {
	if s.EntityCollaborators == nil || s.Resolver == nil {
		return nil, fallback.New("entity-collaborators-unconfigured")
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
	in, err := entitycollaborators.ParseInput(raw)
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
	if err := signedInReadViewer(user, signedInReadReasons{
		ReasonEntityCollaboratorsSignedOut, ReasonEntityCollaboratorsBanned, ReasonEntityCollaboratorsAPIKey,
	}); err != nil {
		return nil, err
	}
	v, err := entitycollaborators.Serve(ctx, s.EntityCollaborators, in)
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

// computeAuctions answers an `auction.getAll` request (auctions.Serve at this instant), or returns a
// fallback.
//
// Served: a GET from a signed-in session that is not banned or an API key's user, while the
// fetchThroughCache entry is fresh. The procedure has no `.input()`: an absent `input` and any envelope
// trpc.ParseInput reads (the web client sends `{"json":{"authed":true}}` from a signed-in browser) are
// served alike; anything else is `input-envelope`. Handed back by name: `verified-bot`, the three viewer
// reasons above and auctions.Serve's. The X-Feed-Go-No-Handback header changes none of these.
//
// Cache policy is createContext's for a session (no edgeCacheIt): the private Cache-Control, always.
func (s *Server) computeAuctions(ctx context.Context, r *http.Request) (*computed, error) {
	if s.Auctions == nil || s.Auctions.Redis == nil || s.Resolver == nil {
		return nil, fallback.New(auctions.ReasonUnconfigured)
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	if _, err := s.parseTRPCInput(r); err != nil && !errors.Is(err, trpc.ErrNoInput) {
		return nil, fallback.Wrap("input-envelope", err)
	}
	if r.Header.Get(verifiedBotHeader) != "" || verifiedCrawler(r) {
		return nil, fallback.New("verified-bot")
	}
	user, err := s.Resolver.Resolve(ctx, r)
	if err != nil {
		return nil, err
	}
	if err := signedInReadViewer(user, signedInReadReasons{
		ReasonAuctionsSignedOut, ReasonAuctionsBanned, ReasonAuctionsAPIKey,
	}); err != nil {
		return nil, err
	}
	v, err := auctions.Serve(ctx, s.Auctions, clock.Now())
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
