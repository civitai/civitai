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

	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/jackc/pgx/v5"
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

// SectionOptions is SectionOptions with every bound set (Node defaults the unset ones from
// constants.comments; the route passes what the handler passes).
type SectionOptions struct {
	Sort   Sort
	Cursor string // "" is the first page
	// Budget is the rendered comments a page may hold, replies included.
	Budget int
	// RepliesPerRoot caps the replies opened under one top-level comment.
	RepliesPerRoot int
	// RepliesPerParent caps the replies opened per parent.
	RepliesPerParent int
	// ReplyDepth is the reply levels opened up front; 0 opens none.
	ReplyDepth int
	Hidden     Hidden
}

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

var errPlaceholder = errors.New("commentv3: not implemented")

// GetSection is getCommentSection (placeholder).
func GetSection(ctx context.Context, db Querier, e Entity, v Viewer, o SectionOptions, mask *profanity.Filter) (*Page, error) {
	return nil, errPlaceholder
}

// Counts is countSectionComments.
type Counts struct {
	Visible int `json:"visible"`
	Hidden  int `json:"hidden"`
}

// CountSection is countSectionComments (placeholder).
func CountSection(ctx context.Context, db Querier, e Entity, v Viewer) (Counts, error) {
	return Counts{}, errPlaceholder
}

// Lock is getCommentLock's answer.
type Lock struct {
	Locked bool `json:"locked"`
}

// SectionLock is getCommentLock (placeholder).
func SectionLock(ctx context.Context, db Querier, e Entity) (Lock, error) {
	return Lock{}, errPlaceholder
}
