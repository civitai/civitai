package commentv3

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

func TestParseCursor(t *testing.T) {
	for _, tc := range []struct {
		sort Sort
		raw  string
		want cursor
		ok   bool
	}{
		{SortOldest, "start", cursor{start: true}, true},
		{SortOldest, "2025-01-01T00:01:00.123987Z_100", cursor{key: "2025-01-01T00:01:00.123987Z", id: 100}, true},
		{SortNewest, "2025-01-01T00:01:00.123Z_7", cursor{key: "2025-01-01T00:01:00.123Z", legacy: true, id: 7}, true},
		{SortMostReactions, "3_800", cursor{count: 3, id: 800}, true},
		{SortMostReactions, "0_2147483647", cursor{count: 0, id: 2147483647}, true},
		// Node refuses these ("bad cursor"): handed back for it to answer.
		{SortOldest, "garbage", cursor{}, false},
		{SortOldest, "_5", cursor{}, false},
		{SortOldest, "2025-02-30T00:00:00.000000Z_1", cursor{}, false},
		{SortOldest, "2025-01-01T24:00:00.000000Z_1", cursor{}, false},
		{SortOldest, "2025-01-01T00:00:00.00000Z_1", cursor{}, false},
		{SortOldest, "0025-01-01T00:00:00.000000Z_1", cursor{}, false},
		{SortMostReactions, "x_1", cursor{}, false},
		// Node's Number() takes these; the plain spellings only are answered here.
		{SortOldest, "2025-01-01T00:01:00.123987Z_ 7", cursor{}, false},
		{SortOldest, "2025-01-01T00:01:00.123987Z_0x7", cursor{}, false},
		{SortMostReactions, "1e3_1", cursor{}, false},
		{SortMostReactions, "-1_1", cursor{}, false},
		{SortMostReactions, "3_2147483648", cursor{}, false},
		{SortOldest, "2025-01-01T00:01:00.123987Z_", cursor{}, false},
	} {
		got, ok := parseCursor(tc.sort, tc.raw)
		if ok != tc.ok || got != tc.want {
			t.Errorf("parseCursor(%q, %q) = %+v, %v; want %+v, %v", tc.sort, tc.raw, got, ok, tc.want, tc.ok)
		}
	}
}

func TestJSMillisTruncatesAsPostgresDate(t *testing.T) {
	for _, tc := range []struct {
		micros int
		want   int64
	}{
		{123987, 123}, // truncated, not rounded
		{500900, 500},
		{999999, 999},
		{1000, 1},
		{0, 0},
	} {
		at := time.Date(2025, 1, 1, 0, 0, 7, tc.micros*1000, time.UTC)
		got := int64(jsMillis(at))
		want := at.Unix()*1000 + tc.want
		if got != want {
			t.Errorf("jsMillis(.%06d) = %d, want %d", tc.micros, got-at.Unix()*1000, tc.want)
		}
	}
	if s, _ := json.Marshal(JSTime(1735689660123)); string(s) != `"2025-01-01T00:01:00.123Z"` {
		t.Errorf("JSTime JSON = %s", s)
	}
}

func TestNormalizeSQL(t *testing.T) {
	for in, want := range map[string]string{
		"(true\n    \n    )":            "(true)",
		"SELECT  a,\n\tb FROM ( x ) y ": "SELECT a, b FROM (x) y",
		"(true\n    AND NOT c.x\n    )": "(true AND NOT c.x)",
	} {
		if got := normalizeSQL(in); got != want {
			t.Errorf("normalizeSQL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestHandBackOnOptionsAndCursor(t *testing.T) {
	db := &testkit.DB{}
	base := SectionOptions{Sort: SortOldest, Budget: 10, RepliesPerRoot: 10, RepliesPerParent: 5, ReplyDepth: 1}
	for name, o := range map[string]SectionOptions{
		"sort":   {Sort: "Sideways", Budget: 10},
		"hidden": {Sort: SortOldest, Budget: 10, Hidden: "some"},
		"budget": {Sort: SortOldest},
	} {
		if _, err := GetSection(context.Background(), db, Entity{"image", 1}, Viewer{}, o, nil); err == nil {
			t.Errorf("%s: want a hand-back", name)
		} else if reason, ok := IsHandBack(err); !ok || reason != ReasonOptions {
			t.Errorf("%s: %v, want a %s hand-back", name, err, ReasonOptions)
		}
	}
	o := base
	o.Cursor = "garbage"
	_, err := GetSection(context.Background(), db, Entity{"image", 1}, Viewer{}, o, nil)
	if reason, ok := IsHandBack(err); !ok || reason != ReasonCursor {
		t.Errorf("cursor: %v, want a %s hand-back", err, ReasonCursor)
	}
	if len(db.Calls) != 0 {
		t.Errorf("a hand-back sent %d statements", len(db.Calls))
	}
}

// maskDB answers one first page of two top-level comments: a live one with content, and a deleted
// one (a placeholder for its reply, which depth 0 does not open).
func maskDB(content string) *testkit.DB {
	cols := []string{"id", "parentId", "replyToId", "depth", "content", "createdAt", "updatedAt", "createdAtKey",
		"pinnedAt", "hidden", "tosViolation", "locked", "reactionCount", "deletedAt", "userId", "username",
		"userDeletedAt", "userImage", "timestampSec"}
	at := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	live := []any{int32(1), nil, nil, int32(0), content, at, at, "2025-01-01T00:00:00.000000Z", nil, false, false, false,
		int32(0), nil, int32(4), "u4", nil, nil, nil}
	deleted := []any{int32(2), nil, nil, int32(0), "gone", at, at, "2025-01-01T00:00:00.000000Z", nil, false, false, false,
		int32(0), at, int32(5), "u5", nil, nil, nil}
	empty := func([]any) (*testkit.Rows, error) { return testkit.NewRows(nil), nil }
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `c."pinnedAt" IS NOT NULL`, Rows: empty},
		{Match: `ORDER BY c."createdAt" ASC`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows(cols, live, deleted), nil
		}},
		{Match: `count(*)::int AS n FROM "CommentV3" c`, Rows: empty},
		{Match: `GROUP BY 1, 2`, Rows: empty},
	}}
}

func TestMaskedContent(t *testing.T) {
	data, err := profanity.Shipped()
	if err != nil {
		t.Fatal(err)
	}
	filter, err := profanity.Build(data, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A shipped entry the filter masks, found at runtime and never written down: this repository is
	// public.
	word := ""
	for _, w := range data.BlockedWords {
		if strings.ContainsAny(w, "| ") {
			continue
		}
		if c, err := filter.Clean(w); err == nil && c != w {
			word = w
			break
		}
	}
	if word == "" {
		t.Fatal("no shipped entry the filter masks")
	}
	o := SectionOptions{Sort: SortOldest, Budget: 10, RepliesPerRoot: 10, RepliesPerParent: 5}
	ctx := context.Background()

	page, err := GetSection(ctx, maskDB("<p>then "+word+"</p>"), Entity{"image", 1}, Viewer{}, o, filter)
	if err != nil {
		t.Fatal(err)
	}
	live, deleted := page.Comments[0], page.Comments[1]
	if !live.MaskedContent.Set || live.MaskedContent.Text == nil || !strings.HasPrefix(*live.MaskedContent.Text, "<p>then *") {
		t.Errorf("live comment: masked %+v", live.MaskedContent)
	}
	if live.Content != "<p>then "+word+"</p>" {
		t.Error("the content itself changed")
	}
	// A deleted comment is masked as its empty content: null, as Node's maskHtml('').
	if !deleted.MaskedContent.Set || deleted.MaskedContent.Text != nil || deleted.Content != "" {
		t.Errorf("deleted comment: content %q, masked %+v", deleted.Content, deleted.MaskedContent)
	}
	b, _ := json.Marshal(deleted)
	if !strings.Contains(string(b), `"maskedContent":null`) {
		t.Errorf("deleted comment JSON lacks a null maskedContent: %s", b)
	}

	clean, err := GetSection(ctx, maskDB("<p>a clean comment</p>"), Entity{"image", 1}, Viewer{}, o, filter)
	if err != nil {
		t.Fatal(err)
	}
	if m := clean.Comments[0].MaskedContent; !m.Set || m.Text != nil {
		t.Errorf("clean comment: masked %+v, want null", m)
	}

	// Masking off: no maskedContent key at all, as Node's undefined.
	off, err := GetSection(ctx, maskDB("<p>then "+word+"</p>"), Entity{"image", 1}, Viewer{}, o, nil)
	if err != nil {
		t.Fatal(err)
	}
	b, _ = json.Marshal(off.Comments[0])
	if strings.Contains(string(b), "maskedContent") {
		t.Errorf("masking off wrote maskedContent: %s", b)
	}

	// Text the port does not prove (invalid UTF-8) hands the whole page back.
	_, err = GetSection(ctx, maskDB("<p>\xff</p>"), Entity{"image", 1}, Viewer{}, o, filter)
	if reason, ok := IsHandBack(err); !ok || reason != profanity.ReasonTextInvalid {
		t.Errorf("invalid UTF-8: %v, want a %s hand-back", err, profanity.ReasonTextInvalid)
	}
}

// A database error is an error, never a hand-back or an empty page.
func TestQueryErrorIsAnError(t *testing.T) {
	db := failingDB{}
	o := SectionOptions{Sort: SortOldest, Budget: 10, RepliesPerRoot: 10, RepliesPerParent: 5}
	if _, err := GetSection(context.Background(), db, Entity{"image", 1}, Viewer{}, o, nil); err == nil {
		t.Fatal("want an error")
	} else if _, hb := IsHandBack(err); hb {
		t.Fatalf("a database error read as a hand-back: %v", err)
	}
	if _, err := CountSection(context.Background(), db, Entity{"image", 1}, Viewer{}); err == nil {
		t.Fatal("count: want an error")
	}
	if _, err := SectionLock(context.Background(), db, Entity{"image", 1}); err == nil {
		t.Fatal("lock: want an error")
	}
}

type failingDB struct{}

func (failingDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, context.DeadlineExceeded
}
