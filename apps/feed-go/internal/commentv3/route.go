package commentv3

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"time"
	"unicode/utf8"

	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The route: `commentv3.getSection` (src/server/routers/commentv3.router.ts, publicProcedure over
// getCommentSectionHandler in src/server/controllers/commentv3.controller.ts) for a signed-in session
// that is not a moderator, on an image or a model section, and (each behind its own switch, Deps.ServePost
// and Deps.ServeArticle) a post or an article section. The server decides who the viewer is and
// reads their flags; Serve does the rest: the section's visibility (commentSurfaces' image and model
// rules), the authors the viewer must not see, the page, the lock, the counts, and each author's
// picture and cosmetics, in the shape and key order the handler answers with.
//
// testdata/golden/comment-section-route (gen-comment-section-route.mjs, the real handler) holds both
// the statements and the answers.
//
// Only the section's visibility read and the surface's options differ by entity type: the page, the
// lock, the counts, the excluded authors and the answer's shape are one read core for every section.

// Hand-back reasons Serve returns (fallback.Error reasons), besides the input's and the read core's.
const (
	// ReasonEntityOther: an entity type this port does not serve (image and model always; post and
	// article only with their switch on).
	ReasonEntityOther = "comment-entity-other"
	// ReasonEntityRange: an entity id past int4 (Node answers it as not found, or with a database error).
	ReasonEntityRange = "comment-entity-id-range"
	// ReasonImageNotVisible: the image visibility read found no row the viewer may see (Node: NOT_FOUND).
	ReasonImageNotVisible = "comment-image-not-visible"
	// ReasonOwnerBlocked: the image's owner blocked the viewer (Node: NOT_FOUND).
	ReasonOwnerBlocked = "comment-owner-blocked"
	// ReasonModelNotVisible: no such model, or not one the viewer may see (Node: NOT_FOUND).
	ReasonModelNotVisible = "comment-model-not-visible"
	// ReasonPostNotVisible: no such post, or not one the viewer may see (Node: NOT_FOUND).
	ReasonPostNotVisible = "comment-post-not-visible"
	// ReasonArticleNotVisible: no such article, or one ArticleVisibleTo does not open (Node: NOT_FOUND,
	// or a draft opened by its share-link cookie).
	ReasonArticleNotVisible = "comment-article-not-visible"
	// ReasonOwnerView: the viewer owns the section's entity and Deps.ServeOwnerView is off (the rollout
	// handed owner views back at first).
	ReasonOwnerView = "comment-owner-view"
	// ReasonPrefsMiss: one of the viewer's hidden, blocked or blocked-by lists is not cached (Node then
	// reads the database and fills it).
	ReasonPrefsMiss = "comment-prefs-miss"
	// ReasonPrefsUnread: the hidden-preferences hash could not be read.
	ReasonPrefsUnread = "comment-prefs-unread"
	// ReasonShowcaseWindow: an event's showcase hats may be live (ShowcaseMayBeLive), which this port
	// does not read.
	ReasonShowcaseWindow = "comment-showcase-window"
)

// OtherEntityTypes are CommentEntityType's members other than image and model (the Prisma enum
// getCommentSectionSchema reads with z.enum), in the enum's order: the entity types ReasonEntityOther
// may hand back (post and article only while their switch is off). EntityInvalid stands for any other
// value, which the schema refuses.
var OtherEntityTypes = []string{"post", "article", "review", "bounty", "bountyEntry", "comicChapter", "challenge",
	"model3d", "model3dReview", "appListing", "crucible", "storyline", "postText", "featurePage"}

// EntityInvalid is OtherEntityTypeLabel's answer for an entity type outside the enum.
const EntityInvalid = "invalid"

// OtherEntityTypeLabel is the bounded label for the `entityType` a ReasonEntityOther hand-back read: the
// value itself when it is one of OtherEntityTypes, else EntityInvalid (a string outside the enum, or
// not a string).
func OtherEntityTypeLabel(v any) string {
	if s, ok := v.(string); ok && slices.Contains(OtherEntityTypes, s) {
		return s
	}
	return EntityInvalid
}

// Input is getCommentSectionSchema's parse of the procedure's input, for a section this port serves.
type Input struct {
	Entity Entity
	Sort   Sort
	// Cursor is "" on the first page (absent, or the empty string, which the handler reads as none).
	Cursor string
	// Hidden is `hidden: true`: only the hidden comments, on a section that leaves them out.
	Hidden bool
}

// inputKeys are getCommentSectionSchema's keys; transportKeys the ones the tRPC client adds to an
// infinite query's input (`direction`) and a signed-in browser's (`authed`): zod strips both.
var (
	inputKeys     = map[string]bool{"entityType": true, "entityId": true, "sort": true, "cursor": true, "hidden": true}
	transportKeys = map[string]bool{"direction": true, "authed": true}
)

// maxCursorLength is the schema's `z.string().max(64)`.
const maxCursorLength = 64

var errInvalid = fallback.New("input-invalid")

// ParseInput reads the input (raw is trpc.ParseInput's, numbers as json.Number). Every shape not
// answered exactly is handed back: `input-unknown-key` for a key zod strips other than the transport
// keys, `input-invalid` for anything the schema refuses and for what it accepts that is not modelled (a
// cursor past ASCII, whose length zod counts in UTF-16 units), ReasonEntityOther for an entity type
// serves refuses (valid or not; nil serves only image and model), ReasonEntityRange for an id past int4.
func ParseInput(raw map[string]any, serves func(entityType string) bool) (Input, error) {
	for k := range raw {
		if !inputKeys[k] && !transportKeys[k] {
			return Input{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	entityType, ok := raw["entityType"].(string)
	if !ok {
		return Input{}, errInvalid
	}
	if serves == nil {
		serves = (*Deps)(nil).Serves
	}
	if !serves(entityType) {
		return Input{}, fallback.New(ReasonEntityOther)
	}
	id, ok := number(raw["entityId"])
	if !ok || id != math.Trunc(id) || id < 1 {
		return Input{}, errInvalid
	}
	if id > math.MaxInt32 {
		return Input{}, fallback.New(ReasonEntityRange)
	}
	in := Input{Entity: Entity{Type: entityType, ID: int(id)}, Sort: SortOldest}
	if v, has := raw["sort"]; has {
		s, ok := v.(string)
		if !ok {
			return Input{}, errInvalid
		}
		switch Sort(s) {
		case SortNewest, SortOldest, SortMostReactions:
			in.Sort = Sort(s)
		default:
			return Input{}, errInvalid
		}
	}
	if v, has := raw["cursor"]; has {
		s, ok := v.(string)
		if !ok || len(s) > maxCursorLength || !ascii(s) {
			return Input{}, errInvalid
		}
		in.Cursor = s
	}
	if v, has := raw["hidden"]; has {
		b, ok := v.(bool)
		if !ok {
			return Input{}, errInvalid
		}
		in.Hidden = b
	}
	return in, nil
}

func ascii(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// number is a JSON number's value.
func number(v any) (float64, bool) {
	switch t := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, true
	}
	return 0, false
}

// surface is constants.comments' per-surface options for the handler's call (getV3PageBudget,
// getAutoExpandDepth capped by getMaxDepth, leavesOutHiddenComments).
type surface struct {
	budget, replyDepth int
	leavesOutHidden    bool
}

// surfaces are the ones this port answers: image (budget 10, three reply levels, hidden comments folded
// in), model (budget 8, no reply levels, hidden comments left out and counted), post (budget 15, no
// reply levels: a narrow surface with no auto-expand override, hidden comments folded in) and article
// (the default budget 40, nine reply levels: a wide surface opens to its ceiling of 10 less one, hidden
// comments folded in).
var surfaces = map[string]surface{
	"image":   {budget: 10, replyDepth: 3},
	"model":   {budget: 8, replyDepth: 0, leavesOutHidden: true},
	"post":    {budget: 15, replyDepth: 0},
	"article": {budget: 40, replyDepth: 9},
}

// Prefs reads a viewer's HiddenUsers, BlockedByUsers and BlockedUsers caches
// (modelfeed.PackedHiddenPrefs.Lists): ok false when any is not cached.
type Prefs interface {
	Lists(ctx context.Context, userID int) (hidden, blockedBy, blocked []int, ok bool, err error)
}

// AuthorExtras is what getCosmeticsAndProfilePicturesForUsers adds to one comment's user
// (hydrate.CommentAuthor).
type AuthorExtras interface {
	// ProfilePicture is `profilePicture`: one value per user, shared by all their comments.
	ProfilePicture() any
	// Cosmetics is `cosmetics`, built anew for each comment (each lookup call builds a new array).
	Cosmetics() []any
}

// Authors reads the authors' pictures and cosmetics (HydrateAuthors). A user it does not return has
// neither.
type Authors interface {
	CommentAuthors(ctx context.Context, userIDs []int) (map[int]AuthorExtras, error)
}

// HydrateAuthors is Authors over the user caches (hydrate.Sources.CommentAuthors).
type HydrateAuthors struct{ Sources *hydrate.Sources }

// CommentAuthors reads the authors through the user caches.
func (h HydrateAuthors) CommentAuthors(ctx context.Context, userIDs []int) (map[int]AuthorExtras, error) {
	got, err := h.Sources.CommentAuthors(ctx, userIDs)
	if err != nil {
		return nil, err
	}
	out := make(map[int]AuthorExtras, len(got))
	for id, a := range got {
		out[id] = a
	}
	return out, nil
}

// Deps is what Serve reads: the replica, the viewer's hidden-preferences hash and the user caches.
type Deps struct {
	Replica Querier
	Prefs   Prefs
	Authors Authors
	// ServeOwnerView answers the viewer's own section (FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW, default
	// off): their image (held ones included, as the visibility statement's ownerSeesHeld reads it), their
	// draft or poi model. The owner's view differs from anyone else's in two places, both modelled: the
	// visibility reads (the statement's owner branches, ModelVisibleTo's own-model rule) and
	// isViewerContentOwner, which drops the blocked-by list from the excluded authors when it is not empty
	// (BoundExcludedUserIDs). Off, the owner's view is the ReasonOwnerView hand-back.
	ServeOwnerView bool
	// ServePost answers a post's section (FEED_GO_COMMENT_SECTION_SERVE_POST, default off). Off, it is the
	// ReasonEntityOther hand-back, as before the port.
	ServePost bool
	// ServeArticle answers an article's section (FEED_GO_COMMENT_SECTION_SERVE_ARTICLE, default off). Off,
	// it is the ReasonEntityOther hand-back.
	ServeArticle bool
}

// Serves reports whether entityType's section is answered here: image and model always, post and
// article with their switch on (a nil Deps: neither).
func (d *Deps) Serves(entityType string) bool {
	switch entityType {
	case "image", "model":
		return true
	case "post":
		return d != nil && d.ServePost
	case "article":
		return d != nil && d.ServeArticle
	}
	return false
}

// Request is one call.
type Request struct {
	Input Input
	// ViewerID is the signed-in session's user (never a moderator, an API key's user or a banned
	// session: the server hands those back).
	ViewerID int
	// Music is the viewer's `music` flag (ctx.features.music).
	Music bool
	// Mask is the filter maskProfanityInHtml masks with; nil is masking off.
	Mask *profanity.Filter
	// Now is the instant the answer is computed at (clock.Now), for ShowcaseMayBeLive.
	Now time.Time
}

// Serve answers getCommentSectionHandler for the request: the section's visibility and the viewer's
// excluded authors (concurrently, as the handler runs them), then the page, the lock and (a model's
// first page) the counts, then the authors.
func Serve(ctx context.Context, d *Deps, req Request) (superjson.Object, error) {
	sf, ok := surfaces[req.Input.Entity.Type]
	if !ok || !d.Serves(req.Input.Entity.Type) {
		return nil, fallback.New(ReasonEntityOther)
	}
	if ShowcaseMayBeLive(req.Now) {
		return nil, fallback.New(ReasonShowcaseWindow)
	}
	var ownerID int
	var hidden, blockedBy, blocked []int
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		ownerID, err = assertReadable(gctx, d.Replica, req)
		return err
	})
	g.Go(func() error {
		var ok bool
		var err error
		hidden, blockedBy, blocked, ok, err = d.Prefs.Lists(gctx, req.ViewerID)
		if err != nil {
			return fallback.Wrap(ReasonPrefsUnread, err)
		}
		if !ok {
			return fallback.New(ReasonPrefsMiss)
		}
		return nil
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	// The owner's view of their own section (their held image, their draft or poi model, their unpublished
	// post, their draft or Private article) is handed back unless Deps.ServeOwnerView: the rollout left
	// owner views to Node at first.
	if ownerID == req.ViewerID && !d.ServeOwnerView {
		return nil, fallback.New(ReasonOwnerView)
	}
	// assertImageVisibleToViewer's owner block check (amIBlockedByUser, the blocked-by cache): the
	// viewer is never a moderator here. An image's only: no other surface's visibility reads the owner's
	// blocks (a post or an article whose owner blocked the viewer is answered, their comments left out).
	if req.Input.Entity.Type == "image" && ownerID != req.ViewerID && slices.Contains(blockedBy, ownerID) {
		return nil, fallback.New(ReasonOwnerBlocked)
	}
	// isViewerContentOwner (true only with Deps.ServeOwnerView: otherwise the owner's view was handed back
	// above) reads the entity's owner only when the blocked-by list is not empty; getThreadEntityOwnerId
	// reads the same row's userId the visibility read returned (dbRead, the replica, for image, model, post
	// and article alike).
	viewer := Viewer{
		UserID:          req.ViewerID,
		ExcludedUserIDs: BoundExcludedUserIDs(hidden, blockedBy, blocked, len(blockedBy) > 0 && ownerID == req.ViewerID),
	}

	opts := SectionOptions{Sort: req.Input.Sort, Cursor: req.Input.Cursor, Budget: sf.budget, ReplyDepth: sf.replyDepth}
	withCounts := sf.leavesOutHidden && req.Input.Cursor == ""
	if sf.leavesOutHidden {
		opts.Hidden = HiddenExclude
		if req.Input.Hidden {
			opts.Hidden = HiddenOnly
		}
	}
	var page *Page
	var lock Lock
	var counts Counts
	g, gctx = errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		page, err = GetSection(gctx, d.Replica, req.Input.Entity, viewer, opts, req.Mask)
		return err
	})
	g.Go(func() (err error) {
		lock, err = SectionLock(gctx, d.Replica, req.Input.Entity)
		return err
	})
	if withCounts {
		g.Go(func() (err error) {
			counts, err = CountSection(gctx, d.Replica, req.Input.Entity, viewer)
			return err
		})
	}
	if err := g.Wait(); err != nil {
		if reason, ok := IsHandBack(err); ok {
			if reason != ReasonCursor && reason != ReasonOptions {
				// decorate's masking (profanity.MaskReason).
				reason = "comment-mask-" + reason
			}
			return nil, fallback.New(reason)
		}
		return nil, err
	}

	var authorIDs []int
	for _, c := range page.Comments {
		if c.User != nil && !slices.Contains(authorIDs, c.User.ID) {
			authorIDs = append(authorIDs, c.User.ID)
		}
	}
	authors := map[int]AuthorExtras{}
	if len(authorIDs) > 0 {
		var err error
		if authors, err = d.Authors.CommentAuthors(ctx, authorIDs); err != nil {
			return nil, err
		}
	}

	var countsVal any = superjson.Undefined{}
	if withCounts {
		countsVal = superjson.Object{{Key: "visible", Val: int64(counts.Visible)}, {Key: "hidden", Val: int64(counts.Hidden)}}
	}
	return superjson.Object{
		{Key: "comments", Val: commentsWire(page.Comments, authors)},
		{Key: "rootIds", Val: intsWire(page.RootIDs)},
		{Key: "children", Val: childrenWire(page.Children)},
		{Key: "nextCursor", Val: stringOrNull(page.NextCursor)},
		{Key: "locked", Val: lock.Locked},
		{Key: "counts", Val: countsVal},
	}, nil
}

// BoundExcludedUserIDs is boundExcludedUserIds (src/server/utils/excluded-user-ids.ts): the hidden,
// then (unless the viewer owns the content) the blocked-by, then the blocked users, each once in that
// order, cut to MaxExcludedUserIDs. The order is Node's safety priority: the viewer's own blocked
// list is the part an overflow drops first.
func BoundExcludedUserIDs(hidden, blockedBy, blocked []int, isContentOwner bool) []int {
	lists := [][]int{hidden, blockedBy, blocked}
	if isContentOwner {
		lists = [][]int{hidden, blocked}
	}
	seen := map[int]bool{}
	out := []int{}
	for _, l := range lists {
		for _, id := range l {
			if seen[id] {
				continue
			}
			seen[id] = true
			out = append(out, id)
		}
	}
	if len(out) > MaxExcludedUserIDs {
		out = out[:MaxExcludedUserIDs]
	}
	return out
}

// MaxExcludedUserIDs is MAX_EXCLUDED_USER_IDS.
const MaxExcludedUserIDs = 30000

// commentsWire is the page's comments as the handler answers them: decorate's item, each live
// comment's user with its author's picture and cosmetics after its own keys.
func commentsWire(items []Item, authors map[int]AuthorExtras) []any {
	out := make([]any, len(items))
	for i, it := range items {
		var user any
		if it.User != nil {
			var picture any
			cosmetics := []any{}
			if a, ok := authors[it.User.ID]; ok {
				picture, cosmetics = a.ProfilePicture(), a.Cosmetics()
			}
			user = superjson.Object{
				{Key: "id", Val: int64(it.User.ID)},
				{Key: "username", Val: stringOrNull(it.User.Username)},
				{Key: "deletedAt", Val: timeOrNull(it.User.DeletedAt)},
				{Key: "image", Val: stringOrNull(it.User.Image)},
				{Key: "profilePicture", Val: picture},
				// getShowcaseHatsForUsers outside every showcase window: none (Serve hands back inside one).
				{Key: "showcaseHat", Val: nil},
				{Key: "cosmetics", Val: cosmetics},
			}
		}
		var masked any = superjson.Undefined{}
		if it.MaskedContent.Set {
			masked = stringOrNull(it.MaskedContent.Text)
		}
		mine := make([]any, len(it.MyReactions))
		for j, r := range it.MyReactions {
			mine[j] = r
		}
		var ts any
		if it.TimestampSec != nil {
			ts = *it.TimestampSec
		}
		out[i] = superjson.Object{
			{Key: "id", Val: int64(it.ID)},
			{Key: "deleted", Val: it.Deleted},
			{Key: "parentId", Val: intOrNull(it.ParentID)},
			{Key: "replyToId", Val: intOrNull(it.ReplyToID)},
			{Key: "depth", Val: int64(it.Depth)},
			{Key: "content", Val: it.Content},
			{Key: "maskedContent", Val: masked},
			{Key: "createdAt", Val: it.CreatedAt.Time()},
			{Key: "updatedAt", Val: it.UpdatedAt.Time()},
			{Key: "pinnedAt", Val: timeOrNull(it.PinnedAt)},
			{Key: "hidden", Val: it.Hidden},
			{Key: "tosViolation", Val: it.TosViolation},
			{Key: "locked", Val: it.Locked},
			{Key: "reactionCount", Val: int64(it.ReactionCount)},
			{Key: "user", Val: user},
			{Key: "reactions", Val: superjson.Object{
				{Key: "Like", Val: int64(it.Reactions.Like)},
				{Key: "Dislike", Val: int64(it.Reactions.Dislike)},
				{Key: "Laugh", Val: int64(it.Reactions.Laugh)},
				{Key: "Cry", Val: int64(it.Reactions.Cry)},
				{Key: "Heart", Val: int64(it.Reactions.Heart)},
			}},
			{Key: "myReactions", Val: mine},
			{Key: "replyCount", Val: int64(it.ReplyCount)},
			{Key: "timestampSec", Val: ts},
		}
	}
	return out
}

// childrenWire is `children`, its integer keys in ascending order (a JS object's own-key order).
func childrenWire(c Children) superjson.Object {
	keys := make([]int, 0, len(c))
	for k := range c {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	out := make(superjson.Object, 0, len(keys))
	for _, k := range keys {
		out = append(out, superjson.Field{Key: strconv.Itoa(k), Val: superjson.Object{
			{Key: "ids", Val: intsWire(c[k].IDs)},
			{Key: "nextCursor", Val: stringOrNull(c[k].NextCursor)},
		}})
	}
	return out
}

func intsWire(ids []int) []any {
	out := make([]any, len(ids))
	for i, id := range ids {
		out[i] = int64(id)
	}
	return out
}

func stringOrNull(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

func intOrNull(n *int) any {
	if n == nil {
		return nil
	}
	return int64(*n)
}

// timeOrNull is a Date (a new one each time, as each row's is) or null.
func timeOrNull(t *JSTime) any {
	if t == nil {
		return nil
	}
	return t.Time()
}
