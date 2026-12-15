package server

import (
	"context"
	"net/http"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// ProcedureCommentSection is the tRPC procedure served on the public route only with
// Server.ServeCommentSection (FEED_GO_SERVE_COMMENT_SECTION, default off; DESIGN.md §24). It has no
// shadow.
const ProcedureCommentSection = "commentv3.getSection"

// EndpointCommentSection is its feed_endpoint label.
const EndpointCommentSection = "comment-section"

// Hand-back reasons of the route itself (the input's and commentv3.Serve's are theirs).
const (
	// ReasonCommentSignedOut: a signed-out request (Node's answer is edge-cached; this port answers
	// sessions only).
	ReasonCommentSignedOut = "comment-signed-out"
	// ReasonCommentMusicUnknown: the viewer's `music` flag could not be read (no Flipt configured, or a
	// failed read). The image section's visibility depends on it.
	ReasonCommentMusicUnknown = "comment-music-flag-unknown"
)

// errCommentSectionOff is the `comment-section-off` fallback: the public route with the switch off.
var errCommentSectionOff = fallback.New("comment-section-off")

// ServeCommentSectionHTTP is the public route of `commentv3.getSection`. Off (the default), every
// request is the `comment-section-off` fallback: nothing is computed or read and no serve slot is
// taken, the request is proxied to the Node app as it came. On, it runs the gates every public tRPC
// route runs and then computeCommentSection.
func (s *Server) ServeCommentSectionHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeCommentSection {
		off = errCommentSectionOff
	}
	fn := s.computeCommentSection
	if s.computeCommentSectionFn != nil {
		fn = s.computeCommentSectionFn
	}
	s.serve(w, r, EndpointCommentSection, ProcedureCommentSection, off, fn)
}

// computeCommentSection answers a `commentv3.getSection` request (getCommentSectionHandler), or
// returns a fallback.
//
// Served: an image or a model section, and a post or an article section with its switch on
// (commentv3.Deps.ServePost, ServeArticle), for a signed-in session that is not a moderator, an API key's
// user or banned. Handed back by name: `verified-bot`, `comment-signed-out`, `comment-banned`,
// `comment-api-key`, `comment-moderator`, `comment-music-flag-unknown`, the masking filter's reasons,
// and commentv3.ParseInput's and commentv3.Serve's (another entity type, every visibility failure,
// a hidden-preferences miss, the showcase window, the read core's cursor and masking hand-backs).
// The X-Feed-Go-No-Handback header changes none of these.
//
// The viewer's `music` flag (ctx.features.music) is read from Flipt per viewer as Node's feature flags
// read it; the masking filter is the one site search checks with (the same lists
// maskProfanityInHtml reads).
//
// A session's answer is never cached (createContext leaves a signed-in request uncacheable), so the
// answer carries no TTL.
func (s *Server) computeCommentSection(ctx context.Context, r *http.Request) (*computed, error) {
	if s.CommentSection == nil || s.Resolver == nil {
		return nil, fallback.New("comment-section-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	in, err := commentv3.ParseInput(raw, s.CommentSection.Serves)
	if err != nil {
		if fallback.Reason(err) == commentv3.ReasonEntityOther && s.Metrics != nil {
			// Which entity types the hand-back carries (feed_go_comment_section_entity_other_total), to
			// size their ports.
			s.Metrics.CommentSectionEntityOther.WithLabelValues(EndpointCommentSection, commentv3.OtherEntityTypeLabel(raw["entityType"])).Inc()
		}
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
		return nil, fallback.New(ReasonCommentSignedOut)
	case user.Banned:
		return nil, fallback.New("comment-banned")
	case user.APIKey:
		return nil, fallback.New("comment-api-key")
	case user.IsModerator:
		return nil, fallback.New("comment-moderator")
	}
	if s.Music == nil {
		return nil, fallback.New(ReasonCommentMusicUnknown)
	}
	music, err := s.Music.Enabled(ctx, strconv.Itoa(user.ID), fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID))
	if err != nil {
		return nil, fallback.Wrap(ReasonCommentMusicUnknown, err)
	}
	mask, reason := s.CommentProfanity.Masking(ctx)
	if mask == nil {
		return nil, fallback.New("comment-mask-" + reason)
	}
	v, err := commentv3.Serve(ctx, s.CommentSection, commentv3.Request{
		Input:    in,
		ViewerID: user.ID,
		Music:    music,
		Mask:     mask,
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
