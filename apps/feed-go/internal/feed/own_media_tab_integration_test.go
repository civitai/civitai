//go:build integration

package feed

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The owner media tab (ImagesQuery.OwnTab, getAllImagesUncaptured's `ownerSeesHeld` read) against a
// real Postgres: the owner sees their held (not csam), unrated-and-scanning and acceptableMinor images
// that another viewer of the same creator scope does not; the order is sortAt then id; and the cursor
// the page hands out is the text Postgres gives `CONCAT(i."sortAt", '|', i."id")`, which
// parseOwnTabCursor reads back to page on.
//
//	6231001 A  Scanned, level 1               sortAt 00:00:03.25
//	6231002 B  Scanned, level 1, held 'minor' sortAt 00:00:05
//	6231003 C  Scanned, level 1, held 'csam'  sortAt 00:00:06   (never the owner's)
//	6231004 D  Pending, unrated               sortAt 00:00:04
//	6231005 E  Scanned, level 1, acceptableMinor sortAt 00:00:02
//	6231006 F  Blocked, unrated               sortAt 00:00:07   (never)
//	6231007 G  Scanned, level 4 (outside 1)   sortAt 00:00:08   (never)
//	6231008 H  Scanned, level 1               sortAt 00:00:03.25 (ties A; the id breaks it)
//	6231009 I  NotFound, unrated              sortAt 00:00:09   (never)
//
// All on post 6231501 of user 6231901, published in the past, sortAt on 2024-01-01.
func TestIntegrationOwnMediaTab(t *testing.T) {
	pool := integtest.Postgres(t)
	const clean = `
		DELETE FROM "Image" WHERE id BETWEEN 6231000 AND 6231999;
		DELETE FROM "Post" WHERE id BETWEEN 6231000 AND 6231999;`
	integtest.Exec(t, pool, clean+`
		INSERT INTO "Post" (id, "userId", "publishedAt", availability) VALUES
		  (6231501, 6231901, '2021-02-01 00:00:00', 'Public');
		INSERT INTO "Image" (id, url, "userId", type, "nsfwLevel", "postId", ingestion, "needsReview", "acceptableMinor", "sortAt") VALUES
		  (6231001, 'a', 6231901, 'image', 1, 6231501, 'Scanned',  NULL,    FALSE, '2024-01-01 00:00:03.250'),
		  (6231002, 'b', 6231901, 'image', 1, 6231501, 'Scanned',  'minor', FALSE, '2024-01-01 00:00:05'),
		  (6231003, 'c', 6231901, 'image', 1, 6231501, 'Scanned',  'csam',  FALSE, '2024-01-01 00:00:06'),
		  (6231004, 'd', 6231901, 'image', 0, 6231501, 'Pending',  NULL,    FALSE, '2024-01-01 00:00:04'),
		  (6231005, 'e', 6231901, 'image', 1, 6231501, 'Scanned',  NULL,    TRUE,  '2024-01-01 00:00:02'),
		  (6231006, 'f', 6231901, 'image', 0, 6231501, 'Blocked',  NULL,    FALSE, '2024-01-01 00:00:07'),
		  (6231007, 'g', 6231901, 'image', 4, 6231501, 'Scanned',  NULL,    FALSE, '2024-01-01 00:00:08'),
		  (6231008, 'h', 6231901, 'image', 1, 6231501, 'Scanned',  NULL,    FALSE, '2024-01-01 00:00:03.250'),
		  (6231009, 'i', 6231901, 'image', 0, 6231501, 'NotFound', NULL,    FALSE, '2024-01-01 00:00:09');`)
	t.Cleanup(func() { integtest.Exec(t, pool, clean) })

	const owner, other = 6231901, 6231902
	base := ImagesQuery{Limit: 20, Sort: SortNewest, BrowsingLevel: 1, TargetUserID: owner}

	own := base
	own.ViewerID, own.OwnTab = owner, true
	if got, want := integIDs(integRun(t, pool, own)), []int{6231002, 6231004, 6231008, 6231001, 6231005}; !reflect.DeepEqual(got, want) {
		t.Errorf("owner, own tab, Newest = %v, want %v", got, want)
	}
	oldest := own
	oldest.Sort = SortOldest
	if got, want := integIDs(integRun(t, pool, oldest)), []int{6231005, 6231001, 6231008, 6231004, 6231002}; !reflect.DeepEqual(got, want) {
		t.Errorf("owner, own tab, Oldest = %v, want %v", got, want)
	}
	// Another viewer of the same creator (the caller never sets OwnTab for them) and the owner before
	// the port (OwnTab off): only the reviewed, unheld, rated images, by id.
	for name, viewer := range map[string]int{"another viewer": other, "owner, port off": owner, "signed out": 0} {
		q := base
		q.ViewerID = viewer
		if got, want := integIDs(integRun(t, pool, q)), []int{6231008, 6231001}; !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}

	// Paging: two rows a page plus the look-ahead, whose text cursor reads back as the next page's.
	page := func(cursor string) ([]int, string) {
		t.Helper()
		q := own
		q.Limit = 2
		c, ok := parseOwnTabCursor(&Input{CursorText: cursor})
		if !ok {
			t.Fatalf("cursor %q unreadable", cursor)
		}
		q.OwnTabCursor = c
		rows := integRun(t, pool, q)
		next := ""
		if len(rows) > q.Limit {
			next, rows = rows[len(rows)-1].CursorText, rows[:q.Limit]
		}
		return integIDs(rows), next
	}
	ids, next := page("")
	if want := []int{6231002, 6231004}; !reflect.DeepEqual(ids, want) || next != "2024-01-01 00:00:03.25|6231008" {
		t.Fatalf("page 1 = %v next %q, want %v next %q", ids, next, want, "2024-01-01 00:00:03.25|6231008")
	}
	ids, next = page(next)
	if want := []int{6231008, 6231001}; !reflect.DeepEqual(ids, want) || next != "2024-01-01 00:00:02|6231005" {
		t.Fatalf("page 2 = %v next %q, want %v next %q", ids, next, want, "2024-01-01 00:00:02|6231005")
	}
	ids, next = page(next)
	if want := []int{6231005}; !reflect.DeepEqual(ids, want) || next != "" {
		t.Fatalf("page 3 = %v next %q, want %v and no cursor", ids, next, want)
	}

	// jumpTo bounds sortAt: Newest from the month's end down, Oldest from its start up.
	jump := own
	jump.JumpTo = "2023-12"
	if got := integIDs(integRun(t, pool, jump)); len(got) != 0 {
		t.Errorf("Newest, jumpTo 2023-12 = %v, want none (every sortAt is in 2024-01)", got)
	}
	jump.JumpTo = "2024-01"
	if got, want := integIDs(integRun(t, pool, jump)), []int{6231002, 6231004, 6231008, 6231001, 6231005}; !reflect.DeepEqual(got, want) {
		t.Errorf("Newest, jumpTo 2024-01 = %v, want %v", got, want)
	}
	jump.Sort, jump.JumpTo = SortOldest, "2024-02"
	if got := integIDs(integRun(t, pool, jump)); len(got) != 0 {
		t.Errorf("Oldest, jumpTo 2024-02 = %v, want none", got)
	}
}
