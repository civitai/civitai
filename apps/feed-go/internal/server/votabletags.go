package server

import (
	"context"
	"net/http"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/votabletags"
)

// ProcedureVotableTags is the tRPC procedure served on the public route only with
// Server.ServeVotableTags (FEED_GO_SERVE_VOTABLE_TAGS, default off; DESIGN.md §31). It has no shadow.
const ProcedureVotableTags = "tag.getVotableTags"

// EndpointVotableTags is its feed_endpoint label.
const EndpointVotableTags = "votable-tags"

// Hand-back reasons of the route itself (the input's and votabletags.Serve's are theirs).
const (
	// ReasonVotableTagsSignedOut: a signed-out request. Its visibility statement and cache policy
	// differ from a session's, and the web client sends signed-out browsers to /api/trpc; this port
	// answers sessions only.
	ReasonVotableTagsSignedOut = "votable-tags-signed-out"
)

// errVotableTagsOff is the `votable-tags-off` fallback: the public route with the switch off.
var errVotableTagsOff = fallback.New("votable-tags-off")

// ServeVotableTagsHTTP is the public route of `tag.getVotableTags`. Off (the default), every request
// is the `votable-tags-off` fallback: nothing is computed or read and no serve slot is taken, the
// request is proxied to the Node app as it came. On, it runs the gates every public tRPC route runs and
// then computeVotableTags.
func (s *Server) ServeVotableTagsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveProcedure(w, r, ProcedureVotableTags)
}

// computeVotableTags answers a `tag.getVotableTags` request for an image (getVotableTagsHandler at
// this instant), or returns a fallback.
//
// Served: an image, for a signed-in session that is not a moderator, an API key's user or banned (so
// ownerOrModeratorViewer(ctx) is the session's user and ownerSeesHeld is true). Handed back by name:
// `verified-bot`, `votable-tags-signed-out`, `votable-tags-banned`, `votable-tags-api-key` (the
// procedure's MediaRead scope check and the key's owner view are not modelled), `votable-tags-moderator`
// (another visibility statement and the needsReview tags), and votabletags.ParseInput's and
// votabletags.Serve's. The X-Feed-Go-No-Handback header changes none of
// these.
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a session's
// answer carries the private Cache-Control, as Node's does.
func (s *Server) computeVotableTags(ctx context.Context, r *http.Request) (*computed, error) {
	if s.VotableTags == nil || s.VotableTags.Cache == nil || s.VotableTags.Replica == nil || s.VotableTags.Prefs == nil || s.Resolver == nil {
		return nil, fallback.New("votable-tags-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	imageID, err := votabletags.ParseInput(raw)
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
		return nil, fallback.New(ReasonVotableTagsSignedOut)
	case user.Banned:
		return nil, fallback.New("votable-tags-banned")
	case user.APIKey:
		return nil, fallback.New("votable-tags-api-key")
	case user.IsModerator:
		return nil, fallback.New("votable-tags-moderator")
	}
	v, err := votabletags.Serve(ctx, s.VotableTags, votabletags.Request{
		ImageID:  imageID,
		ViewerID: user.ID,
		Now:      clock.Now(),
	})
	if err != nil {
		return nil, err
	}
	out := &computed{value: v}
	if err := out.encode(ctx); err != nil {
		return nil, err
	}
	return out, nil
}
