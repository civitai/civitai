// Package commentv3 is the read core of commentv3.getSection: read.service.ts's getCommentSection,
// countSectionComments and getCommentLock on the CommentV3 tables, with what decorate adds to each
// comment (reply count, reaction counts, the viewer's own reactions, the masked copy).
//
// Who the viewer is and which authors they must not see (the hidden, blocked and blocked-by lists)
// are the caller's: Viewer arrives resolved. Whether the viewer may read the entity's section at all,
// and the authors' pictures and cosmetics, are the route's too.
//
// The statements are read.service.ts's (sql.go); testdata/golden/comment-section holds both their
// text and their answers to Node's output.
package commentv3

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
)

// Sort is ThreadSort.
type Sort string

// ThreadSort's values (src/server/common/enums.ts).
const (
	SortNewest        Sort = "Newest"
	SortOldest        Sort = "Oldest"
	SortMostReactions Sort = "Most Reactions"
)

// Hidden is SectionOptions.hidden: hidden top-level comments folded into the list (""), left out,
// or the only ones.
type Hidden string

// The values of Hidden.
const (
	HiddenFolded  Hidden = ""
	HiddenExclude Hidden = "exclude"
	HiddenOnly    Hidden = "only"
)

// Entity is the section's entity: a CommentEntityType value and the entity's id.
type Entity struct {
	Type string
	ID   int
}

// Viewer is CommentV3Viewer. UserID 0 is signed out.
type Viewer struct {
	UserID      int
	IsModerator bool
	// ExcludedUserIDs are the hidden, blocked and blocked-by users, already bounded.
	ExcludedUserIDs []int
}

// SectionOptions is SectionOptions. Budget, Sort and ReplyDepth are the route's to set, as
// getCommentSectionHandler sets them; the handler leaves the two reply caps unset, and a zero cap
// here is unset: Node's defaults (DefaultRepliesPerRoot, DefaultRepliesPerParent) apply, never a cap
// of zero.
type SectionOptions struct {
	Sort   Sort
	Cursor string // "" is the first page
	// Budget is the rendered comments a page may hold, replies included.
	Budget int
	// RepliesPerRoot caps the replies opened under one top-level comment; 0 is
	// DefaultRepliesPerRoot.
	RepliesPerRoot int
	// RepliesPerParent caps the replies opened per parent; 0 is DefaultRepliesPerParent.
	RepliesPerParent int
	// ReplyDepth is the reply levels opened up front; 0 opens none.
	ReplyDepth int
	Hidden     Hidden
}

// Node's defaults for the reply caps (src/server/common/constants.ts: comments.v3RepliesPerRoot and
// comments.replyPageSize).
const (
	DefaultRepliesPerRoot   = 10
	DefaultRepliesPerParent = 5
)

// Querier is the database surface (a *pgxpool.Pool satisfies it).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// HandBack is a request this port does not answer, with the reason (a metric label): Node's own read
// answers it.
type HandBack struct{ Reason string }

func (h *HandBack) Error() string { return "commentv3: hand back: " + h.Reason }

// Hand-back reasons.
const (
	ReasonCursor  = "comment-cursor"
	ReasonOptions = "comment-options"
)

// IsHandBack reports whether err hands the request back, and why.
func IsHandBack(err error) (string, bool) {
	var h *HandBack
	if errors.As(err, &h) {
		return h.Reason, true
	}
	return "", false
}

func (o SectionOptions) valid() bool {
	switch o.Sort {
	case SortNewest, SortOldest, SortMostReactions:
	default:
		return false
	}
	switch o.Hidden {
	case HiddenFolded, HiddenExclude, HiddenOnly:
	default:
		return false
	}
	return o.Budget > 0 && o.RepliesPerRoot >= 0 && o.RepliesPerParent >= 0 && o.ReplyDepth >= 0
}

// GetSection is getCommentSection: one page of an entity's comments. Top-level comments are taken in
// sort order, each costing one plus the replies opened under it; the page stops before the comment
// that would pass Budget, and always holds at least one. Pinned comments lead the first page and
// count toward the budget. mask nil is masking off (no masked copies, as with
// `profanity-managed-list` off).
func GetSection(ctx context.Context, db Querier, e Entity, v Viewer, o SectionOptions, mask *profanity.Filter) (*Page, error) {
	if !o.valid() {
		return nil, &HandBack{Reason: ReasonOptions}
	}
	if o.RepliesPerRoot == 0 {
		o.RepliesPerRoot = DefaultRepliesPerRoot
	}
	if o.RepliesPerParent == 0 {
		o.RepliesPerParent = DefaultRepliesPerParent
	}
	var after *cursor
	if o.Cursor != "" {
		c, ok := parseCursor(o.Sort, o.Cursor)
		if !ok {
			return nil, &HandBack{Reason: ReasonCursor}
		}
		after = &c
	}

	var pinned, candidates []*row
	g, gctx := errgroup.WithContext(ctx)
	if after == nil {
		g.Go(func() (err error) {
			pinned, err = queryRows(gctx, db, pinnedStmt(e, v, o))
			return err
		})
	}
	g.Go(func() (err error) {
		candidates, err = queryRows(gctx, db, candidatesStmt(e, v, o, after))
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	roots := slices.Concat(pinned, candidates)

	var replies []*row
	if len(roots) > 0 && o.ReplyDepth >= 1 {
		ids := make([]int, len(roots))
		for i, r := range roots {
			ids[i] = r.id
		}
		var err error
		if replies, err = queryRows(ctx, db, repliesStmt(ids, v, o)); err != nil {
			return nil, err
		}
	}

	var taken, opened []*row
	spent := 0
	var next *string
	takenUnpinned := false
	for _, root := range roots {
		tree := pickTree(root.id, replies, o.RepliesPerRoot)
		cost := 1 + len(tree)
		isPinned := root.pinnedAt != nil
		if !isPinned && takenUnpinned && spent+cost > o.Budget {
			c := cursorOf(o.Sort, taken[len(taken)-1])
			next = &c
			break
		}
		spent += cost
		taken = append(taken, root)
		if !isPinned {
			takenUnpinned = true
		}
		opened = append(opened, tree...)
	}
	// Every candidate fit: there is another page only if the query found one more than the budget.
	if next == nil && len(candidates) > o.Budget {
		for i := len(taken) - 1; i >= 0; i-- {
			if taken[i].pinnedAt == nil {
				c := cursorOf(o.Sort, taken[i])
				next = &c
				break
			}
		}
	}

	rows := slices.Concat(taken, opened)
	items, err := decorate(ctx, db, rows, v, mask)
	if err != nil {
		return nil, err
	}
	rootIDs := make([]int, len(taken))
	for i, r := range taken {
		rootIDs[i] = r.id
	}
	return &Page{Comments: items, RootIDs: rootIDs, Children: childrenOf(items, rows, o.Sort), NextCursor: next}, nil
}

// pickTree is the replies opened under one top-level comment: shallowest first, each under a shown
// parent, at most limit.
func pickTree(rootID int, rows []*row, limit int) []*row {
	shown := map[int]bool{rootID: true}
	var picked []*row
	for _, r := range rows {
		if len(picked) >= limit {
			break
		}
		if r.rootID != rootID || r.parentID == nil || !shown[*r.parentID] {
			continue
		}
		shown[r.id] = true
		picked = append(picked, r)
	}
	return picked
}

// childrenOf is each opened parent's children in order, with a cursor when more remain than were
// opened.
func childrenOf(items []Item, rows []*row, k Sort) Children {
	byID := make(map[int]*Item, len(items))
	for i := range items {
		byID[items[i].ID] = &items[i]
	}
	rowByID := make(map[int]*row, len(rows))
	for _, r := range rows {
		rowByID[r.id] = r
	}
	children := Children{}
	for _, it := range items {
		if it.ParentID == nil {
			continue
		}
		if _, ok := byID[*it.ParentID]; !ok {
			continue
		}
		entry := children[*it.ParentID]
		if entry == nil {
			entry = &ChildPage{IDs: []int{}}
			children[*it.ParentID] = entry
		}
		entry.IDs = append(entry.IDs, it.ID)
	}
	for parentID, entry := range children {
		if byID[parentID].ReplyCount <= len(entry.IDs) {
			continue
		}
		// cursorAfter: from the last unpinned child, or from the start when all were pinned.
		c := fromStart
		for i := len(entry.IDs) - 1; i >= 0; i-- {
			if r := rowByID[entry.IDs[i]]; r.pinnedAt == nil {
				c = cursorOf(k, r)
				break
			}
		}
		entry.NextCursor = &c
	}
	return children
}

// reviewReactions is ReviewReactions in declaration order (emptyReactionCounts' key order).
var reviewReactions = [...]string{"Like", "Dislike", "Laugh", "Cry", "Heart"}

// decorate adds reply counts, reaction counts, the viewer's reactions and the masked copy.
func decorate(ctx context.Context, db Querier, rows []*row, v Viewer, mask *profanity.Filter) ([]Item, error) {
	if len(rows) == 0 {
		return []Item{}, nil
	}
	ids := make([]int, len(rows))
	for i, r := range rows {
		ids[i] = r.id
	}
	var replyCounts, reactionCounts, mine pgxRows
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) {
		replyCounts, err = queryMaps(gctx, db, replyCountsStmt(ids, v))
		return err
	})
	g.Go(func() (err error) {
		reactionCounts, err = queryMaps(gctx, db, reactionCountsStmt(ids))
		return err
	})
	if v.UserID != 0 {
		g.Go(func() (err error) {
			mine, err = queryMaps(gctx, db, myReactionsStmt(ids, v.UserID))
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}

	replies := map[int]int{}
	for _, r := range replyCounts {
		parent, err := toInt(r["parentId"])
		if err != nil {
			return nil, fmt.Errorf("commentv3: reply count parentId: %w", err)
		}
		n, err := toInt(r["n"])
		if err != nil {
			return nil, fmt.Errorf("commentv3: reply count n: %w", err)
		}
		replies[parent] = n
	}
	reactions := map[int]*Reactions{}
	for _, r := range reactionCounts {
		id, err := toInt(r["commentId"])
		if err != nil {
			return nil, fmt.Errorf("commentv3: reaction commentId: %w", err)
		}
		reaction, err := toString(r["reaction"])
		if err != nil {
			return nil, fmt.Errorf("commentv3: reaction: %w", err)
		}
		n, err := toInt(r["n"])
		if err != nil {
			return nil, fmt.Errorf("commentv3: reaction n: %w", err)
		}
		counts := reactions[id]
		if counts == nil {
			counts = &Reactions{}
			reactions[id] = counts
		}
		if !counts.set(reaction, n) {
			return nil, fmt.Errorf("commentv3: unknown reaction %q", reaction)
		}
	}
	myReactions := map[int][]string{}
	for _, r := range mine {
		id, err := toInt(r["commentId"])
		if err != nil {
			return nil, fmt.Errorf("commentv3: my reaction commentId: %w", err)
		}
		reaction, err := toString(r["reaction"])
		if err != nil {
			return nil, fmt.Errorf("commentv3: my reaction: %w", err)
		}
		myReactions[id] = append(myReactions[id], reaction)
	}

	items := make([]Item, len(rows))
	for i, r := range rows {
		live := r.deletedAt == nil
		it := Item{
			ID:            r.id,
			Deleted:       !live,
			ParentID:      r.parentID,
			ReplyToID:     r.replyToID,
			Depth:         r.depth,
			CreatedAt:     r.createdAt,
			UpdatedAt:     r.updatedAt,
			PinnedAt:      r.pinnedAt,
			Hidden:        live && r.hidden,
			TosViolation:  live && r.tosViolation,
			Locked:        r.locked,
			ReactionCount: r.reactionCount,
			MyReactions:   []string{},
			ReplyCount:    replies[r.id],
		}
		if live {
			it.Content = r.content
			it.User = &Author{ID: r.userID, Username: r.username, DeletedAt: r.userDeletedAt, Image: r.userImage}
			if counts := reactions[r.id]; counts != nil {
				it.Reactions = *counts
			}
			if mine := myReactions[r.id]; mine != nil {
				it.MyReactions = mine
			}
			it.TimestampSec = r.timestampSec
		}
		if mask != nil {
			masked, err := mask.MaskHTML(it.Content)
			if err != nil {
				return nil, &HandBack{Reason: profanity.MaskReason(err)}
			}
			it.MaskedContent = MaskedText{Set: true, Text: masked}
		}
		items[i] = it
	}
	return items, nil
}

// Counts is countSectionComments: the top-level comments this viewer may see, visible and hidden.
type Counts struct {
	Visible int `json:"visible"`
	Hidden  int `json:"hidden"`
}

// CountSection is countSectionComments.
func CountSection(ctx context.Context, db Querier, e Entity, v Viewer) (Counts, error) {
	rows, err := queryMaps(ctx, db, countStmt(e, v))
	if err != nil || len(rows) == 0 {
		return Counts{}, err
	}
	visible, err := toInt(rows[0]["visible"])
	if err != nil {
		return Counts{}, fmt.Errorf("commentv3: count visible: %w", err)
	}
	hidden, err := toInt(rows[0]["hidden"])
	if err != nil {
		return Counts{}, fmt.Errorf("commentv3: count hidden: %w", err)
	}
	return Counts{Visible: visible, Hidden: hidden}, nil
}

// Lock is getCommentLock's answer.
type Lock struct {
	Locked bool `json:"locked"`
}

// SectionLock is getCommentLock without a comment: whether the entity's topic is locked.
func SectionLock(ctx context.Context, db Querier, e Entity) (Lock, error) {
	rows, err := queryMaps(ctx, db, lockStmt(e))
	if err != nil || len(rows) == 0 {
		return Lock{}, err
	}
	topic, err := toBoolPtr(rows[0]["topic"])
	if err != nil {
		return Lock{}, fmt.Errorf("commentv3: lock topic: %w", err)
	}
	comment, err := toBoolPtr(rows[0]["comment"])
	if err != nil {
		return Lock{}, fmt.Errorf("commentv3: lock comment: %w", err)
	}
	return Lock{Locked: (topic != nil && *topic) || (comment != nil && *comment)}, nil
}
