package commentv3

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var imageVisibleCols = []string{"id", "userId", "nsfwLevel", "postId", "ingestion", "blockedFor", "visibleSignedOut"}

// ImageVisible sends the statement ImageVisibleOwner sends (the songs clause only with the music flag
// off, its arguments the same) and returns the row's owner, rating, post, scan state and block reason;
// no row is nil, a column of another type an error.
func TestImageVisible(t *testing.T) {
	var sent []struct {
		sql  string
		args []any
	}
	row := []any{int32(5), int32(9101), int32(4), nil, "Scanned", "TOS", nil}
	db := &testkit.DB{Routes: []testkit.Route{{Match: `SELECT i.id, i."userId"`, SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		sent = append(sent, struct {
			sql  string
			args []any
		}{sql, args})
		if row == nil {
			return testkit.NewRows(imageVisibleCols), nil
		}
		return testkit.NewRows(imageVisibleCols, row), nil
	}}}}
	ctx := context.Background()

	got, err := ImageVisible(ctx, db, 5, 7101, true)
	tos := "TOS"
	want := &ImageVisibleRow{UserID: 9101, NsfwLevel: 4, PostID: nil, Ingestion: "Scanned", BlockedFor: &tos}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("ImageVisible = %+v, %v; want %+v", got, err, want)
	}
	wantSQL, wantArgs := imageVisibleStmt(5, 7101, true)
	if sent[0].sql != wantSQL || !reflect.DeepEqual(sent[0].args, wantArgs) || strings.Contains(sent[0].sql, imageSongsClause) {
		t.Errorf("music on: sent %q %v; want the statement without the songs clause", sent[0].sql, sent[0].args)
	}

	row = []any{int32(5), int32(9101), int32(1), int32(77), "Blocked", nil, nil}
	got, err = ImageVisible(ctx, db, 5, 7101, false)
	if err != nil || got.PostID == nil || *got.PostID != 77 || got.Ingestion != "Blocked" || got.BlockedFor != nil {
		t.Fatalf("ImageVisible = %+v, %v", got, err)
	}
	if !strings.Contains(sent[1].sql, imageSongsClause) || len(sent[1].args) != 31 || sent[1].args[30] != 7101 {
		t.Errorf("music off: sent %q %v; want the songs clause with the viewer as $31", sent[1].sql, sent[1].args)
	}

	row = nil
	if got, err := ImageVisible(ctx, db, 5, 7101, true); got != nil || err != nil {
		t.Errorf("no row: %+v, %v; want nil, nil", got, err)
	}

	// Each column of another type is an error, not a row.
	for i, bad := range map[int]any{1: "x", 2: nil, 3: "x", 4: nil, 5: int32(1)} {
		row = []any{int32(5), int32(9101), int32(1), nil, "Scanned", nil, nil}
		row[i] = bad
		if got, err := ImageVisible(ctx, db, 5, 7101, true); err == nil {
			t.Errorf("column %s = %v: %+v, want an error", imageVisibleCols[i], bad, got)
		}
	}

	failing := &testkit.DB{Routes: []testkit.Route{{Match: "", Rows: func([]any) (*testkit.Rows, error) {
		return nil, errors.New("replica down")
	}}}}
	if _, err := ImageVisible(ctx, failing, 5, 7101, true); err == nil {
		t.Error("a failed statement: no error")
	}
}
