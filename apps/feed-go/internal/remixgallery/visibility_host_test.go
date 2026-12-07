package remixgallery

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The router's host check (assertImageMediaVisible) runs before anything the service reads: the shapes
// the goldens do not hold (testdata/golden/remix-visibility holds the refused hosts Node answers
// NOT_FOUND for, the owner and a moderator). Every statement after the host check fails here, so a host
// the check passes surfaces as that statement's error (reason "") and a refused one as its hand-back.
// Expected reasons are the literals this port documents (DESIGN.md §25.2), not the code's variables.

const hostCheckID = 6100

// hostRow is the visibility statement's row for host 6100, owned by user 610.
func hostRow(level int, ingestion string, blockedFor any) []any {
	return []any{hostCheckID, 610, level, 7100, ingestion, blockedFor, nil}
}

// stubBlockedBy is a viewer's blocked-by list read.
type stubBlockedBy struct {
	ids []int
	ok  bool
	err error
}

func (s stubBlockedBy) BlockedByUserIDs(context.Context, int) ([]int, bool, error) {
	return s.ids, s.ok, s.err
}

// hostCheckDB answers the visibility statement with row (none when nil) and fails every other
// statement; args records the visibility statement's arguments.
func hostCheckDB(row []any, args *[]any) *testkit.DB {
	cols := []string{"id", "userId", "nsfwLevel", "postId", "ingestion", "blockedFor", "visibleSignedOut"}
	return &testkit.DB{Routes: []testkit.Route{{Match: `"visibleSignedOut"`, SQLRows: func(_ string, a []any) (*testkit.Rows, error) {
		*args = a
		if row == nil {
			return testkit.NewRows(cols), nil
		}
		return testkit.NewRows(cols, row), nil
	}}, {Match: "", SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
		return nil, errors.New("after the host check: " + strings.TrimSpace(strings.SplitN(sql, "\n", 2)[0]))
	}}}}
}

func TestServeVisibilityHostCheck(t *testing.T) {
	notCached := stubBlockedBy{}
	clean := stubBlockedBy{ok: true}
	for _, c := range []struct {
		name    string
		row     []any
		viewer  int
		cap     int
		blocked BlockedBy
		reason  string // "" : the check passed (the next statement's error)
	}{
		{"no row, signed out", nil, 0, 1, nil, "remix-visibility-host-not-visible"},
		{"no row, signed in", nil, 1201, 0, clean, "remix-visibility-host-not-visible"},
		{"visible, signed out, within PG", hostRow(1, "Scanned", nil), 0, 1, nil, ""},
		{"visible, signed in, no cap, XXX", hostRow(16, "Scanned", nil), 1201, 0, clean, ""},
		{"above the cap", hostRow(4, "Scanned", nil), 0, 1, nil, "remix-visibility-host-not-visible"},
		{"mixed rating reaching above the cap", hostRow(3, "Scanned", nil), 1201, 1, clean, "remix-visibility-host-not-visible"},
		{"mixed rating within the cap", hostRow(3, "Scanned", nil), 1201, 3, clean, ""},
		{"unrated under a cap", hostRow(0, "Scanned", nil), 0, 1, nil, "remix-visibility-host-not-visible"},
		{"a blockedFor", hostRow(1, "Scanned", "tos"), 1201, 0, clean, "remix-visibility-host-not-visible"},
		{"a Blocked scan", hostRow(1, "Blocked", nil), 0, 0, nil, "remix-visibility-host-not-visible"},
		{"the owner blocked the viewer", hostRow(1, "Scanned", nil), 1201, 0, stubBlockedBy{ids: []int{5, 610}, ok: true}, "remix-visibility-host-not-visible"},
		{"another user blocked the viewer", hostRow(1, "Scanned", nil), 1201, 0, stubBlockedBy{ids: []int{5}, ok: true}, ""},
		{"blocked-by list not cached", hostRow(1, "Scanned", nil), 1201, 0, notCached, "remix-visibility-prefs-miss"},
		{"no blocked-by reader", hostRow(1, "Scanned", nil), 1201, 0, nil, "remix-visibility-prefs-miss"},
		{"blocked-by list unreadable", hostRow(1, "Scanned", nil), 1201, 0, stubBlockedBy{err: errors.New("redis down")}, "remix-visibility-prefs-unread"},
		{"the owner", hostRow(1, "Scanned", nil), 610, 0, notCached, "remix-visibility-owner"},
	} {
		var args []any
		db := hostCheckDB(c.row, &args)
		d := &Deps{Replica: db, Primary: db, Hosts: &hydrate.PackedReader{Redis: testkit.NewRedis()}, BlockedBy: c.blocked}
		_, err := ServeVisibility(context.Background(), d, VisibilityRequest{
			Input: VisibilityInput{ImageID: hostCheckID}, Level: 31, ViewerID: c.viewer, Cap: c.cap,
		})
		got := fallback.Reason(err)
		if got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if c.reason == "" && (err == nil || !strings.Contains(err.Error(), "after the host check")) {
			t.Errorf("%s: %v, want the host check passed and the next statement sent", c.name, err)
		}
		if len(args) == 0 {
			t.Errorf("%s: the visibility statement was not sent", c.name)
			continue
		}
		// The viewer is bound where Node binds `userId` ($9 onward): the signed-in viewer's id, and NULL
		// signed out (Prisma's undefined), never 0.
		var want any
		if c.viewer != 0 {
			want = c.viewer
		}
		if args[0] != hostCheckID || args[8] != want {
			t.Errorf("%s: args[0] %v, args[8] %v; want %d and %v", c.name, args[0], args[8], hostCheckID, want)
		}
	}
}
