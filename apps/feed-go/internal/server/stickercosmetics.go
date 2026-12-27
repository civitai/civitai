package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/stickercosmetics"
)

// ProcedureStickerCosmetics is the tRPC procedure served on the public route only with
// Server.ServeStickerCosmetics (FEED_GO_SERVE_STICKER_COSMETICS, default off; DESIGN.md §40). It has no
// shadow.
const ProcedureStickerCosmetics = "cosmetic.getSticker"

// EndpointStickerCosmetics is its feed_endpoint label.
const EndpointStickerCosmetics = "sticker-cosmetics"

// The route's own hand-back reasons (the input's and stickercosmetics.Serve's are the package's).
const (
	// ReasonStickerCosmeticsSignedOut: createContext gives Node's signed-out answer the public TTL, and
	// the web client sends signed-out browsers to /api/trpc; this port answers sessions only.
	ReasonStickerCosmeticsSignedOut = "sticker-cosmetics-signed-out"
	ReasonStickerCosmeticsBanned    = "sticker-cosmetics-banned"
	ReasonStickerCosmeticsAPIKey    = "sticker-cosmetics-api-key" //nolint:gosec // G101: a fallback reason, not a credential
)

// errStickerCosmeticsOff is the `sticker-cosmetics-off` fallback: the public route with its switch off.
var errStickerCosmeticsOff = fallback.New("sticker-cosmetics-off")

// ServeStickerCosmeticsHTTP is the public route of `cosmetic.getSticker`. Off (the default), every
// request is the `sticker-cosmetics-off` fallback: nothing is read and no serve slot is taken, the
// request is proxied to the Node app as it came.
func (s *Server) ServeStickerCosmeticsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureStickerCosmetics)
}

// computeStickerCosmetics answers a `cosmetic.getSticker` request (getStickerCosmetics over the input's
// ids), or returns a fallback.
//
// Served: a signed-in session that is not an API key's user or banned. The procedure reads no viewer
// (publicProcedure, no viewer branch), so a moderator gets the answer everyone gets. Handed back by
// name: `verified-bot`, ReasonStickerCosmeticsSignedOut, ReasonStickerCosmeticsBanned,
// ReasonStickerCosmeticsAPIKey (the CollectionsRead scope check is not modelled), and
// stickercosmetics.ParseInput's and Serve's (any id the cache does not answer among them).
//
// Cache policy is createContext's: a session's answer carries the private Cache-Control. Node's
// procedure is now edge-cached (edgeCacheIt) and in SHARED_EDGE_CACHE_PROCEDURES, so its signed-in
// answer is public; this route stays private, which is a narrower policy and never a wrong answer.
func (s *Server) computeStickerCosmetics(ctx context.Context, r *http.Request) (*computed, error) {
	if s.StickerCosmetics == nil || s.StickerCosmetics.Cache == nil || s.Resolver == nil {
		return nil, fallback.New("sticker-cosmetics-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	ids, err := stickercosmetics.ParseInput(raw)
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
		return nil, fallback.New(ReasonStickerCosmeticsSignedOut)
	case user.Banned:
		return nil, fallback.New(ReasonStickerCosmeticsBanned)
	case user.APIKey:
		return nil, fallback.New(ReasonStickerCosmeticsAPIKey)
	}
	v, err := stickercosmetics.Serve(ctx, s.StickerCosmetics, ids)
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
