package hydrate

import (
	"context"
	"reflect"
	"runtime"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// lookupImageTags turns listImageTagsForImages' rows into imageTagsCache's records: per image with a
// row, `{imageId, tags}`, the tags in row order with imageTagCompositeSelect's twelve keys in that
// order, the int4 columns widened to int64, NULL kept as nil, the timestamp kept as a time. An image
// with no row is absent. The expected records are written out by hand from caches.ts' lookupFn
// (`const { imageId, ...tagData } = tag; acc[imageId].tags.push(tagData)`), not from the code.
// (An invariant guard: this held before the row scan stopped building a map per row, and before the
// rows were scanned typed, and must hold after.)
func TestLookupImageTagsRecords(t *testing.T) {
	upvote := time.Date(2026, 12, 1, 9, 15, 0, 0, time.UTC)
	rows := testkit.NewRows(imageTagRowCols,
		[]any{int32(41), int32(901), "1girl", "Label", float64(12), int64(4), int64(1), int32(1), true, false, true, upvote, "WD14"},
		[]any{int32(41), int32(902), "outdoors", "Label", float64(-0.5), int64(0), int64(3), int32(2), nil, nil, false, nil, nil},
		[]any{int32(40), int32(777), "castle", "UserGenerated", float64(3.25), int64(300), int64(0), int32(4), false, true, true, nil, "User"},
	)
	s := &Sources{Replica: &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ImageTag" it`, Rows: func([]any) (*testkit.Rows, error) {
		return rows, nil
	}}}}}
	got, err := s.lookupImageTags(context.Background(), []int{40, 41, 42})
	if err != nil {
		t.Fatal(err)
	}
	tag := func(tagID int64, name, typ string, score float64, up, down, level int64, automated, needsReview, concrete, last, source any) jspack.Obj {
		return jspack.O("tagId", tagID, "tagName", name, "tagType", typ, "score", score, "upVotes", up, "downVotes", down,
			"tagNsfwLevel", level, "automated", automated, "needsReview", needsReview, "concrete", concrete, "lastUpvote", last,
			"source", source)
	}
	want := map[int]jspack.Obj{
		41: jspack.O("imageId", 41, "tags", []any{
			tag(901, "1girl", "Label", 12, 4, 1, 1, true, false, true, upvote, "WD14"),
			tag(902, "outdoors", "Label", -0.5, 0, 3, 2, nil, nil, false, nil, nil),
		}),
		40: jspack.O("imageId", 40, "tags", []any{
			tag(777, "castle", "UserGenerated", 3.25, 300, 0, 4, false, true, true, nil, "User"),
		}),
	}
	// The records as the cache holds them: their packed bytes (a record's tags are a typed list,
	// imageTagRows, that packs as the generic list).
	if len(got) != len(want) {
		t.Fatalf("records for %d images, want %d", len(got), len(want))
	}
	for id, w := range want {
		if g, ok := got[id]; !ok || !reflect.DeepEqual(jspack.Pack(g), jspack.Pack(w)) {
			t.Fatalf("image %d record\n got %#v\nwant %#v", id, got[id], w)
		}
	}
}

// imageTagLookupRows is n images of perImage ImageTag rows each, shaped like production's: the text
// columns non-empty, ids and counts past the small-integer range, a score with a fraction, a
// timestamp on half the rows.
func imageTagLookupRows(n, perImage int) [][]any {
	upvote := time.Date(2026, 12, 1, 9, 15, 0, 0, time.UTC)
	out := make([][]any, 0, n*perImage)
	for img := range n {
		for k := range perImage {
			var last, source any = nil, nil
			if k%2 == 0 {
				last, source = upvote, "WD14"
			}
			out = append(out, []any{int32(100_000 + img), int32(5_000 + k), "tag name", "Label", float64(k) + 0.5,
				int64(1_000 + k), int64(700), int32(1), true, false, true, last, source})
		}
	}
	return out
}

// lookupImageTags reads every ImageTag row of a /api/v1/images page in one query, and an image can
// carry hundreds of tags, so what it allocates per row is what bounds its memory: in production a
// map per row (rowsToMaps), all held at once until the last row was read, put 184 MB of maps on one
// pod's live heap mid-lookup (heap dump of 2026-12-09) and OOM-killed pods at the 1 Gi limit. Each
// row costs its record (imageTagColumns, 12 members) and the row read; no per-row map. The bound
// sits between the two shapes: a 13-key map costs more than the record itself.
func TestLookupImageTagsBytesPerRow(t *testing.T) {
	const images, perImage = 20, 150
	const maxBytesPerRow = 1000
	data := imageTagLookupRows(images, perImage)
	ids := make([]int, images)
	for i := range ids {
		ids[i] = 100_000 + i
	}
	route := testkit.Route{Match: `FROM "ImageTag" it`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(imageTagRowCols, data...), nil
	}}
	best := uint64(0)
	for run := range 5 {
		s := &Sources{Replica: &testkit.DB{Routes: []testkit.Route{route}}}
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		got, err := s.lookupImageTags(context.Background(), ids)
		runtime.ReadMemStats(&after)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != images {
			t.Fatalf("records for %d images, want %d", len(got), images)
		}
		if n := after.TotalAlloc - before.TotalAlloc; run == 0 || n < best {
			best = n
		}
	}
	perRow := best / uint64(images*perImage)
	t.Logf("lookupImageTags allocated %d bytes over %d rows: %d bytes per row (bound %d)", best, images*perImage, perRow, maxBytesPerRow)
	if perRow > maxBytesPerRow {
		t.Fatalf("lookupImageTags allocates %d bytes per ImageTag row, want at most %d (a map per row?)", perRow, maxBytesPerRow)
	}
}
