package hydrate

import (
	"context"
	"fmt"
	"runtime"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// The image tags of a page are the largest thing hydration holds: a /api/v1/images page is up to 200
// images, every ImageTag row of each is read (Node's lookup has no limit), and each tag passes through
// the lookup's row, its record (kept for recentTTL), the packed entry, the decoded entry and the wire
// object. These tests and the benchmark measure that whole path over pgx's own codecs (pgxRows).

// imageTagFixture is n images of perImage ImageTag rows each, shaped like production's and with
// pairwise-distinct values per column where a column allows it: distinct ids, names and counts past the
// small-integer range, a fractional score, a timestamp with milliseconds on two rows of three, NULLs
// in the nullable columns on every third row.
func imageTagFixture(n, perImage int) (ids []int, rows [][]any) {
	base := time.Date(2026, 11, 30, 8, 0, 0, 0, time.UTC)
	types := []string{"Label", "UserGenerated", "Moderation", "System"}
	sources := []string{"WD14", "User", "Rekognition", "Computer"}
	for img := range n {
		id := 100_000 + img
		ids = append(ids, id)
		for k := range perImage {
			var last, source, needsReview any = base.Add(time.Duration(img*perImage+k) * 1537 * time.Millisecond), sources[k%4], k%2 == 0
			if k%3 == 2 {
				last, source, needsReview = nil, nil, nil
			}
			rows = append(rows, []any{int32(id), int32(20_000 + k), fmt.Sprintf("tag name %d", k), types[k%4],
				float64(perImage-k) + 0.25, int64(1_000 + 7*k), int64(300 + k), int32(1 << (k % 5)), k%4 == 1, needsReview,
				k%5 != 3, last, source})
		}
	}
	return ids, rows
}

// imageTagVotes are a viewer's votes on the fixture: the first tag of every image up, the second down.
func imageTagVotes(ids []int) []ImageTagVote {
	out := make([]ImageTagVote, 0, 2*len(ids))
	for _, id := range ids {
		out = append(out, ImageTagVote{ImageID: id, TagID: 20_000, Vote: 1}, ImageTagVote{ImageID: id, TagID: 20_001, Vote: -1})
	}
	return out
}

// hydrateComputedTags is a page's image tags with every entry a miss: imageTagsOf's computation
// (fillImageTags: the lookup, its records kept by a fresh MissCompute, each packed and decoded) and
// imageTagsFrom. It returns what the request holds at the end: the entries, the wire tags and the
// computation (its kept records).
func hydrateComputedTags(tb testing.TB, db Querier, ids []int, votes []ImageTagVote) (map[int]Entry, map[int][]any, *MissCompute) {
	s := &Sources{Replica: db, Compute: &MissCompute{}}
	got := make(map[int]Entry, len(ids))
	if err := s.fillImageTags(context.Background(), ids, got, nil); err != nil {
		tb.Fatal(err)
	}
	out, err := imageTagsFrom(ids, got, votes)
	if err != nil {
		tb.Fatal(err)
	}
	if len(out) != len(ids) {
		tb.Fatalf("tags for %d images, want %d", len(out), len(ids))
	}
	return got, out, s.Compute
}

// cachedImageTagEntries are the fixture's image-tags entries as imageTagsCache holds them (msgpackr's
// bytes of `{imageId, tags, cachedAt}`, the tags in imageTagColumns order), by image id.
func cachedImageTagEntries(tb testing.TB, ids []int, rows [][]any) map[int]string {
	tb.Helper()
	perImage := map[int][]any{}
	for _, row := range rows {
		id := int(row[0].(int32))
		rec := make(jspack.Obj, 0, len(imageTagColumns))
		for i, k := range imageTagColumns {
			v := row[i+1]
			if n, ok := v.(int32); ok {
				v = int64(n)
			}
			rec = append(rec, jspack.KV{K: k, V: v})
		}
		perImage[id] = append(perImage[id], rec)
	}
	at := time.Date(2026, 12, 9, 19, 0, 0, 0, time.UTC)
	out := make(map[int]string, len(ids))
	for _, id := range ids {
		out[id] = string(jspack.Pack(jspack.O("imageId", id, "tags", perImage[id], "cachedAt", at)))
	}
	return out
}

// hydrateCachedTags is a page's image tags with every entry a cache hit: each entry decoded as the
// read path decodes it (decodeValue with the cache's options), then imageTagsFrom.
func hydrateCachedTags(tb testing.TB, ids []int, packed map[int]string, votes []ImageTagVote) (map[int]Entry, map[int][]any) {
	now := time.Date(2026, 12, 9, 19, 30, 0, 0, time.UTC)
	opts := optsFor(KeyImageTags)
	got := make(map[int]Entry, len(ids))
	for _, id := range ids {
		e, st := decodeValue(packed[id], 0, now, opts)
		if st != stateEntry {
			tb.Fatalf("image %d: state %d", id, st)
		}
		got[id] = e
	}
	out, err := imageTagsFrom(ids, got, votes)
	if err != nil {
		tb.Fatal(err)
	}
	return got, out
}

// tagsHeapCost measures run: the bytes it allocates in all, and the bytes still live after it
// returns while what it returned is held (a GC before and after), the smallest of five runs of each.
func tagsHeapCost(run func() any) (alloc, live uint64) {
	for i := range 5 {
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		held := run()
		runtime.ReadMemStats(&after)
		a := after.TotalAlloc - before.TotalAlloc
		runtime.GC()
		runtime.ReadMemStats(&after)
		var l uint64
		if after.HeapAlloc > before.HeapAlloc {
			l = after.HeapAlloc - before.HeapAlloc
		}
		runtime.KeepAlive(held)
		if i == 0 || a < alloc {
			alloc = a
		}
		if i == 0 || l < live {
			live = l
		}
	}
	return alloc, live
}

// What a page's image tags cost per tag, computed (a miss: the lookup through imageTagsFrom) and
// cached (a hit: the entry's decode through imageTagsFrom): the bytes allocated, and the bytes the
// request still holds once its tags are built (its entries, its wire tags, and for a computed page the
// records kept for recentTTL). With a map per tag (a row through Values, its record, its decoded
// entry) a computed tag cost 3317 B allocated and 2087 B live, a cached one 1299 B and 1298 B (CI,
// 2026-12-09, at the commit before the typed path); each bound sits between that and the typed
// path's cost (rows scanned into imageTagRow, entries decoded into imageTagRec slots).
func TestImageTagsHeapPerTag(t *testing.T) {
	const images, perImage = 40, 150
	const (
		maxComputedAlloc = 2500
		maxComputedLive  = 1700
		maxCachedAlloc   = 1100
		maxCachedLive    = 1100
	)
	ids, rows := imageTagFixture(images, perImage)
	votes := imageTagVotes(ids)
	db := pgxDB{rows: newPgxRows(t, imageTagPgxColumns, rows)}
	packed := cachedImageTagEntries(t, ids, rows)
	tags := uint64(images * perImage)
	for _, c := range []struct {
		name              string
		run               func() any
		maxAlloc, maxLive uint64
	}{
		{"computed", func() any {
			got, out, c := hydrateComputedTags(t, db, ids, votes)
			return []any{got, out, c}
		}, maxComputedAlloc, maxComputedLive},
		{"cached", func() any {
			got, out := hydrateCachedTags(t, ids, packed, votes)
			return []any{got, out}
		}, maxCachedAlloc, maxCachedLive},
	} {
		alloc, live := tagsHeapCost(c.run)
		t.Logf("%s: %d tags, %d B allocated (%d B/tag, bound %d), %d B live (%d B/tag, bound %d)", c.name, tags,
			alloc, alloc/tags, c.maxAlloc, live, live/tags, c.maxLive)
		if alloc/tags > c.maxAlloc {
			t.Errorf("%s: %d B allocated per tag, want at most %d (a map per tag?)", c.name, alloc/tags, c.maxAlloc)
		}
		if live/tags > c.maxLive {
			t.Errorf("%s: %d B live per tag, want at most %d (a map per tag?)", c.name, live/tags, c.maxLive)
		}
	}
}

// BenchmarkImageTagsHydrate is a full page of image tags (200 images, the /api/v1/images limit, of 50
// tags each): "computed" every entry a miss (the lookup over pgx's codecs through imageTagsFrom),
// "cached" every entry a hit (the entry's decode through imageTagsFrom).
func BenchmarkImageTagsHydrate(b *testing.B) {
	ids, rows := imageTagFixture(200, 50)
	votes := imageTagVotes(ids)
	b.Run("computed", func(b *testing.B) {
		db := pgxDB{rows: newPgxRows(b, imageTagPgxColumns, rows)}
		b.ReportAllocs()
		for b.Loop() {
			hydrateComputedTags(b, db, ids, votes)
		}
	})
	b.Run("cached", func(b *testing.B) {
		packed := cachedImageTagEntries(b, ids, rows)
		b.ReportAllocs()
		for b.Loop() {
			hydrateCachedTags(b, ids, packed, votes)
		}
	})
}

// The lookup over pgx's own codecs (the types sqlImageTags returns: int4 ids, bigint counts, a float8
// score, text, bool, a timestamp) answers the records Node's lookupFn builds, written out by hand: the
// packed bytes of `{imageId, tags}` with each tag's twelve members in imageTagCompositeSelect's order,
// NULL as null. A timestamptz lastUpvote reads the same instant. (An invariant guard: it held before
// the rows were scanned typed, and must hold after.)
func TestLookupImageTagsOverPgxCodecs(t *testing.T) {
	upvote := time.Date(2026, 12, 1, 9, 15, 0, 250_000_000, time.UTC)
	data := [][]any{
		{int32(41), int32(901), "1girl", "Label", float64(12), int64(4), int64(1), int32(1), true, false, true, upvote, "WD14"},
		{int32(41), int32(70_002), "outdoors", "UserGenerated", float64(-0.5), int64(5_000_000_000), int64(3), int32(16), nil, nil, false, nil, nil},
		{int32(40), int32(777), "castle", "Moderation", float64(3.25), int64(300), int64(-2), int32(4), false, true, nil, upvote.Add(time.Hour), "User"},
	}
	tag := func(tagID int64, name, typ string, score float64, up, down, level int64, automated, needsReview, concrete, last, source any) jspack.Obj {
		return jspack.O("tagId", tagID, "tagName", name, "tagType", typ, "score", score, "upVotes", up, "downVotes", down,
			"tagNsfwLevel", level, "automated", automated, "needsReview", needsReview, "concrete", concrete, "lastUpvote", last,
			"source", source)
	}
	want := map[int]jspack.Obj{
		41: jspack.O("imageId", 41, "tags", []any{
			tag(901, "1girl", "Label", 12, 4, 1, 1, true, false, true, upvote, "WD14"),
			tag(70_002, "outdoors", "UserGenerated", -0.5, 5_000_000_000, 3, 16, nil, nil, false, nil, nil),
		}),
		40: jspack.O("imageId", 40, "tags", []any{
			tag(777, "castle", "Moderation", 3.25, 300, -2, 4, false, true, nil, upvote.Add(time.Hour), "User"),
		}),
	}
	for _, tsOID := range []uint32{pgtype.TimestampOID, pgtype.TimestamptzOID} {
		cols := append([]pgxColumn(nil), imageTagPgxColumns...)
		cols[11].oid = tsOID
		s := &Sources{Replica: pgxDB{rows: newPgxRows(t, cols, data)}}
		got, err := s.lookupImageTags(context.Background(), []int{40, 41, 42})
		if err != nil {
			t.Fatalf("lastUpvote OID %d: %v", tsOID, err)
		}
		if len(got) != len(want) {
			t.Fatalf("lastUpvote OID %d: records for %d images, want %d", tsOID, len(got), len(want))
		}
		for id, w := range want {
			if g, ok := got[id]; !ok || string(jspack.Pack(g)) != string(jspack.Pack(w)) {
				t.Fatalf("lastUpvote OID %d: image %d record\n got %x\nwant %x", tsOID, id, jspack.Pack(got[id]), jspack.Pack(w))
			}
		}
	}
}
