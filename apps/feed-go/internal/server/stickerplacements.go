package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/stickerplacements"
)

// ProcedureStickerPlacements is the tRPC procedure served on the public route only with
// Server.ServeStickerPlacements (FEED_GO_SERVE_STICKER_PLACEMENTS, default off; DESIGN.md §30). It has
// no shadow.
const ProcedureStickerPlacements = "placement.getStickerPlacementsAndCounts"

// EndpointStickerPlacements is its feed_endpoint label.
const EndpointStickerPlacements = "sticker-placements"

// Hand-back reasons of the route itself (the input's and stickerplacements.Serve's are theirs).
const (
	// ReasonStickerPlacementsSignedOut: a signed-out request. createContext gives Node's signed-out
	// answer the public TTL, and the web client sends signed-out browsers to /api/trpc; this port
	// answers sessions only.
	ReasonStickerPlacementsSignedOut = "sticker-placements-signed-out"
	// ReasonStickerPlacementsModerator: a moderator's session. Their listing keeps the kept-off rows,
	// marked `keptOff`, which this port does not write.
	ReasonStickerPlacementsModerator = "sticker-placements-moderator"
)

// errStickerPlacementsOff is the `sticker-placements-off` fallback: the public route with the switch
// off.
var errStickerPlacementsOff = fallback.New("sticker-placements-off")

// ServeStickerPlacementsHTTP is the public route of `placement.getStickerPlacementsAndCounts`. Off (the
// default), every request is the `sticker-placements-off` fallback: nothing is computed or read and no
// serve slot is taken, the request is proxied to the Node app as it came. On, it runs the gates every
// public tRPC route runs and then computeStickerPlacements.
func (s *Server) ServeStickerPlacementsHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeStickerPlacements {
		off = errStickerPlacementsOff
	}
	fn := s.computeStickerPlacements
	if s.computeStickerPlacementsFn != nil {
		fn = s.computeStickerPlacementsFn
	}
	s.serve(w, r, EndpointStickerPlacements, ProcedureStickerPlacements, off, fn)
}

// computeStickerPlacements answers a `placement.getStickerPlacementsAndCounts` request
// (getStickerPlacementsAndCounts over the input's image ids for the session's viewer), or returns a
// fallback.
//
// Served: a signed-in session that is not a moderator, an API key's user or banned. Handed back by
// name: `verified-bot`, `sticker-placements-signed-out`, `sticker-placements-banned`,
// `sticker-placements-api-key`, `sticker-placements-moderator`, and stickerplacements.ParseInput's and
// stickerplacements.Serve's. The X-Feed-Go-No-Handback header changes none of these.
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a session's answer
// carries the private Cache-Control, as Node's does (devalue for a web client that reads it, else
// superjson).
func (s *Server) computeStickerPlacements(ctx context.Context, r *http.Request) (*computed, error) {
	if s.StickerPlacements == nil || s.StickerPlacements.Cache == nil || s.StickerPlacements.Replica == nil || s.Resolver == nil {
		return nil, fallback.New("sticker-placements-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	ids, err := stickerplacements.ParseInput(raw)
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
		return nil, fallback.New(ReasonStickerPlacementsSignedOut)
	case user.Banned:
		return nil, fallback.New("sticker-placements-banned")
	case user.APIKey:
		return nil, fallback.New("sticker-placements-api-key")
	case user.IsModerator:
		return nil, fallback.New(ReasonStickerPlacementsModerator)
	}
	v, err := stickerplacements.Serve(ctx, s.StickerPlacements, ids, user.ID)
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
