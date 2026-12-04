package server

import (
	"context"
	"net/http"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/storylineposts"
)

// ProcedureStorylinePosts is the tRPC procedure served on the public route only with
// Server.ServeStorylinePosts (FEED_GO_SERVE_STORYLINE_POSTS, default off; DESIGN.md §28). It has no
// shadow.
const ProcedureStorylinePosts = "storyline.getForPosts"

// EndpointStorylinePosts is its feed_endpoint label.
const EndpointStorylinePosts = "storyline-posts"

// Hand-back reasons of the route itself (the input's and storylineposts.Serve's are theirs).
const (
	// ReasonStorylinePostsSignedOut: a signed-out request. The web client sends signed-out browsers to
	// /api/trpc; this port answers sessions only.
	ReasonStorylinePostsSignedOut = "storyline-posts-signed-out"
	// ReasonStorylinePostsFlagOff: the `storylines` flag is off for the viewer, where Node's
	// isFlagProtected answers FORBIDDEN (not written here).
	ReasonStorylinePostsFlagOff = "storyline-posts-flag-off"
	// ReasonStorylinePostsFlagUnknown: the `storylines` flag could not be read (no Flipt configured, or a
	// failed read): Node evaluates it, falling back to its static availability when Flipt is down.
	ReasonStorylinePostsFlagUnknown = "storyline-posts-flag-unknown"
	// ReasonStorylinePostsKyselyOff: the Node app's `kysely-hot-reads-8` flag is not known to be on (off,
	// never read, or unread past its staleness bound), so Node may read the chapters with Prisma, whose
	// statements this port does not send.
	ReasonStorylinePostsKyselyOff = "storyline-posts-kysely-off"
	// ReasonStorylinePostsLevelPrefsUnread: no `browsingLevel` where nothing caps it, from a session whose
	// saved preference holds a value of another kind (auth.SessionUser.BrowsingPrefsUnread).
	ReasonStorylinePostsLevelPrefsUnread = "storyline-posts-level-prefs-unread"
)

// StorylinePostsKyselyFlag is the Flipt key of the Node app's FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_8, read
// globally (isFlipt without an entity: `global`, no context).
const StorylinePostsKyselyFlag = "kysely-hot-reads-8"

// errStorylinePostsOff is the `storyline-posts-off` fallback: the public route with the switch off.
var errStorylinePostsOff = fallback.New("storyline-posts-off")

// ServeStorylinePostsHTTP is the public route of `storyline.getForPosts`. Off (the default), every
// request is the `storyline-posts-off` fallback: nothing is computed or read and no serve slot is
// taken, the request is proxied to the Node app as it came. On, it runs the gates every public tRPC
// route runs and then computeStorylinePosts.
func (s *Server) ServeStorylinePostsHTTP(w http.ResponseWriter, r *http.Request) {
	var off error
	if !s.ServeStorylinePosts {
		off = errStorylinePostsOff
	}
	fn := s.computeStorylinePosts
	if s.computeStorylinePostsFn != nil {
		fn = s.computeStorylinePostsFn
	}
	s.serve(w, r, EndpointStorylinePosts, ProcedureStorylinePosts, off, fn)
}

// computeStorylinePosts answers a `storyline.getForPosts` request (getStorylinesForPosts over the
// input's post ids, at storylineReaderLevel), or returns a fallback.
//
// Served: a signed-in session that is not a moderator, an API key's user or banned, for whom the
// `storylines` flag is on (read per viewer from Flipt with the entity id and context Node's flags use,
// as remixStorylines reads it), while `kysely-hot-reads-8` is known to be on. Handed back by name:
// `verified-bot`, ReasonStorylinePostsSignedOut, `storyline-posts-banned`, `storyline-posts-api-key`,
// `storyline-posts-moderator` (the moderator's view is not modelled), ReasonStorylinePostsFlagOff,
// ReasonStorylinePostsFlagUnknown, ReasonStorylinePostsKyselyOff, ReasonStorylinePostsLevelPrefsUnread,
// and storylineposts.ParseInput's and storylineposts.Serve's. The X-Feed-Go-No-Handback header changes
// none of these.
//
// Cache policy is createContext's: nothing in this procedure's chain changes it, so a session's answer
// carries none (devalue for a web client that reads it, else superjson).
func (s *Server) computeStorylinePosts(ctx context.Context, r *http.Request) (*computed, error) {
	d := s.StorylinePosts
	if d == nil || d.Replica == nil || s.Resolver == nil {
		return nil, fallback.New("storyline-posts-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	raw, err := s.parseTRPCInput(r)
	if err != nil {
		return nil, fallback.Wrap("input-envelope", err)
	}
	in, err := storylineposts.ParseInput(raw)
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
		return nil, fallback.New(ReasonStorylinePostsSignedOut)
	case user.Banned:
		return nil, fallback.New("storyline-posts-banned")
	case user.APIKey:
		return nil, fallback.New("storyline-posts-api-key")
	case user.IsModerator:
		return nil, fallback.New("storyline-posts-moderator")
	}
	if err := s.storylinesOn(ctx, user); err != nil {
		return nil, err
	}
	if d.Kysely == nil || !d.Kysely() {
		return nil, fallback.New(ReasonStorylinePostsKyselyOff)
	}
	level, err := s.storylinePostsLevel(r, in, user)
	if err != nil {
		return nil, err
	}
	v, err := storylineposts.Serve(ctx, d, storylineposts.Request{
		PostIDs:  in.PostIDs,
		Level:    level,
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

// storylinePostsLevel is the level the service is called with for user, a signed-in session that is not
// a moderator (storylineposts.ReaderLevel): the domain cap of the request's host (PG/PG13 where mature
// content is not viewable), the green domain's SFW hold, and, where no level was sent and nothing caps
// it, the viewer's saved level (getRequestBrowsingLevel). That saved level unreadable is
// ReasonStorylinePostsLevelPrefsUnread.
func (s *Server) storylinePostsLevel(r *http.Request, in storylineposts.Input, user *auth.SessionUser) (int, error) {
	color := s.Hosts.ColorOf(r.Host)
	canViewNsfw := browsing.CanViewNsfw(color, regionMatches(s.RegionRules, r), false)
	domainCap := browsing.DomainCap(true, canViewNsfw)
	if in.Level == nil && domainCap == 0 && user.BrowsingPrefsUnread {
		return 0, fallback.New(ReasonStorylinePostsLevelPrefsUnread)
	}
	return storylineposts.ReaderLevel(in.Level, domainCap, color == "green", func() int {
		return browsing.RequestLevel(true, false, user.BrowsingLevel, user.ShowNsfw, canViewNsfw)
	}), nil
}

// storylinesOn is isFlagProtected('storylines') for a signed-in viewer: the flag read as Node's feature
// flags read a Flipt-backed flag (the user id and buildFliptContext(user), fliptuser). Off is
// ReasonStorylinePostsFlagOff; no reader, or a failed read, ReasonStorylinePostsFlagUnknown.
func (s *Server) storylinesOn(ctx context.Context, user *auth.SessionUser) error {
	if s.StorylinesReader == nil {
		return fallback.New(ReasonStorylinePostsFlagUnknown)
	}
	on, err := s.StorylinesReader.Enabled(ctx, strconv.Itoa(user.ID),
		fliptuser.UserContext(personalHotLeadTarget(user), s.FliptDeploymentID))
	if err != nil {
		return fallback.Wrap(ReasonStorylinePostsFlagUnknown, err)
	}
	if !on {
		return fallback.New(ReasonStorylinePostsFlagOff)
	}
	return nil
}
