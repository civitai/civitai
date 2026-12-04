package commentv3

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"time"
)

// JSTime is a Date: milliseconds since the epoch, written as Date.toJSON writes it.
type JSTime int64

// Time is the instant.
func (t JSTime) Time() time.Time { return time.UnixMilli(int64(t)).UTC() }

// MarshalJSON writes toISOString().
func (t JSTime) MarshalJSON() ([]byte, error) {
	return []byte(`"` + t.Time().Format("2006-01-02T15:04:05.000Z") + `"`), nil
}

// MaskedText is MaskedText | undefined: Set false is undefined (absent: masking off), Text nil is
// null (clean), else the masked copy.
type MaskedText struct {
	Set  bool
	Text *string
}

// IsZero makes an unset MaskedText absent under omitzero.
func (m MaskedText) IsZero() bool { return !m.Set }

// MarshalJSON writes null or the string.
func (m MaskedText) MarshalJSON() ([]byte, error) { return json.Marshal(m.Text) }

// Author is CommentV3Author.
type Author struct {
	ID        int     `json:"id"`
	Username  *string `json:"username"`
	DeletedAt *JSTime `json:"deletedAt"`
	Image     *string `json:"image"`
}

// Reactions is Record<ReviewReactions, number>, in emptyReactionCounts' key order.
type Reactions struct {
	Like    int `json:"Like"`
	Dislike int `json:"Dislike"`
	Laugh   int `json:"Laugh"`
	Cry     int `json:"Cry"`
	Heart   int `json:"Heart"`
}

func (r *Reactions) set(reaction string, n int) bool {
	switch reaction {
	case "Like":
		r.Like = n
	case "Dislike":
		r.Dislike = n
	case "Laugh":
		r.Laugh = n
	case "Cry":
		r.Cry = n
	case "Heart":
		r.Heart = n
	default:
		return false
	}
	return true
}

// Item is CommentV3Item, its fields in decorate's order.
type Item struct {
	ID            int        `json:"id"`
	Deleted       bool       `json:"deleted"`
	ParentID      *int       `json:"parentId"`
	ReplyToID     *int       `json:"replyToId"`
	Depth         int        `json:"depth"`
	Content       string     `json:"content"`
	MaskedContent MaskedText `json:"maskedContent,omitzero"`
	CreatedAt     JSTime     `json:"createdAt"`
	UpdatedAt     JSTime     `json:"updatedAt"`
	PinnedAt      *JSTime    `json:"pinnedAt"`
	Hidden        bool       `json:"hidden"`
	TosViolation  bool       `json:"tosViolation"`
	Locked        bool       `json:"locked"`
	ReactionCount int        `json:"reactionCount"`
	User          *Author    `json:"user"`
	Reactions     Reactions  `json:"reactions"`
	MyReactions   []string   `json:"myReactions"`
	ReplyCount    int        `json:"replyCount"`
	TimestampSec  *float64   `json:"timestampSec"`
}

// ChildPage is CommentV3Children: a parent's opened replies and where the next page starts.
type ChildPage struct {
	IDs        []int   `json:"ids"`
	NextCursor *string `json:"nextCursor"`
}

// Children is Record<number, CommentV3Children>, written with its keys in ascending numeric order
// (a JS object's integer keys).
type Children map[int]*ChildPage

// MarshalJSON writes the keys in numeric order.
func (c Children) MarshalJSON() ([]byte, error) {
	keys := make([]int, 0, len(c))
	for k := range c {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	var b bytes.Buffer
	b.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`"` + strconv.Itoa(k) + `":`)
		v, err := json.Marshal(c[k])
		if err != nil {
			return nil, err
		}
		b.Write(v)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// Page is CommentV3Page.
type Page struct {
	Comments []Item `json:"comments"`
	// RootIDs are the top-level comment ids in render order, pinned first.
	RootIDs    []int    `json:"rootIds"`
	Children   Children `json:"children"`
	NextCursor *string  `json:"nextCursor"`
}
