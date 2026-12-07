package homeblock

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// cloneNow is the instant the clone tests run at.
var cloneNow = time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

// systemKey is REDIS_KEYS.CACHES.HOME_BLOCKS_SYSTEM.
const systemKey = "packed:caches:home-blocks-system"

// systemEntry is getSystemBlockMetadata's fetchThroughCache entry: `{ data, cachedAt }`, cachedAt in
// epoch milliseconds, filled age before cloneNow.
func systemEntry(data any, age time.Duration) []byte {
	return entry(jspack.O("data", data, "cachedAt", float64(cloneNow.Add(-age).UnixMilli())))
}

// systemMap is the system blocks' metadata by id: 7 a Feed's, 9 a Collection's, 11 a gated one's.
var systemMap = jspack.O(
	"7", jspack.O("title", "Feed", "feed", jspack.O("entity", "images")),
	"9", jspack.O("title", "Featured", "collection", jspack.O("id", float64(42))),
	"11", jspack.O("title", "Members", "featureFlag", "someFlag"),
)

// cloneStore is store with the system-metadata entry and the clock at cloneNow.
func cloneStore(rows []row, entries map[string][]byte) (*Deps, *testkit.Redis) {
	d, _, rdb := store(rows, entries)
	d.Now = func() time.Time { return cloneNow }
	return d, rdb
}

// A clone (sourceId set) is answered as getHomeBlockById answers it: resolveHomeBlockSource reads the
// source's metadata from the system-metadata cache, the entry is the source's (its identifier is
// sourceId, or the resolved collection id), and the answer is `{ ...cached, ...row, metadata }` with
// the CLONE's row (its id, its owner, its sourceId) and the RESOLVED metadata. The clone's own
// metadata column is never read, so a null one is no hand-back.
func TestServeClone(t *testing.T) {
	sourceEntry := entry(jspack.O(
		"id", float64(7), "metadata", jspack.O("title", "old"), "type", "Feed", "userId", float64(-1), "sourceId", nil,
		"feedItems", jspack.O("items", []any{jspack.O("id", float64(8001), "createdAt", created)}),
	))
	want := `{"json":{"id":30,"metadata":{"title":"Feed","feed":{"entity":"images"}},"type":"Feed","userId":1001,"sourceId":7,` +
		`"feedItems":{"items":[{"id":8001,"createdAt":"2026-11-30T10:00:00.123Z"}]}},` +
		`"meta":{"values":{"feedItems.items.0.createdAt":["Date"]},"v":1}}`
	for _, own := range []string{`{}`, `null`, `{"title": "the clone's stale copy"}`} {
		d, _ := cloneStore([]row{{id: 30, metadata: own, typ: "Feed", userID: 1001, sourceID: 7}}, map[string][]byte{
			systemKey:                         systemEntry(systemMap, time.Minute),
			"packed:home-blocks:Feed:7:green": sourceEntry,
		})
		v, err := Serve(context.Background(), d, Request{ID: 30, Domain: "green"})
		if err != nil {
			t.Errorf("own metadata %s: %v, want the answer", own, err)
			continue
		}
		if got := serialize(t, v); got != want {
			t.Errorf("own metadata %s:\n got %s\nwant %s", own, got, want)
		}
	}
}

// A clone of the system Collection block: fromSystem, so getCollectionBlockAudience runs with
// blockUserId -1 and answers `shared` without a read, whoever owns the clone; the entry is keyed by
// the resolved collection id.
func TestServeCloneOfSystemCollection(t *testing.T) {
	d, _ := cloneStore([]row{{id: 31, metadata: `{}`, typ: "Collection", userID: 1001, sourceID: 9}}, map[string][]byte{
		systemKey:                                systemEntry(systemMap, time.Minute),
		"packed:home-blocks:Collection:42:green": entry(jspack.O("id", float64(9), "collection", jspack.O("id", float64(42)))),
	})
	v, err := Serve(context.Background(), d, Request{ID: 31, Domain: "green"})
	if err != nil {
		t.Fatalf("%v, want the answer", err)
	}
	obj, _ := v.(superjson.Object)
	if id, _ := obj.Get("id"); id != float64(31) {
		t.Errorf("id %v, want the clone's 31", id)
	}
	if src, _ := obj.Get("sourceId"); src != float64(9) {
		t.Errorf("sourceId %v, want 9", src)
	}
}

// The system-metadata entry is fresh while it is no older than its ttl (CacheTTL.sm, 180 s):
// fetchThroughCache refreshes it from the database once `now - ttl*1000 > cachedAt`, which is never
// done here.
func TestServeCloneFreshness(t *testing.T) {
	for _, c := range []struct {
		age    time.Duration
		reason string
	}{
		{0, ""},
		{180 * time.Second, ""},
		{180*time.Second + time.Millisecond, "home-block-source-stale"},
		{6 * time.Minute, "home-block-source-stale"},
	} {
		d, _ := cloneStore([]row{{id: 30, metadata: `{}`, typ: "Feed", userID: 1001, sourceID: 7}}, map[string][]byte{
			systemKey:                         systemEntry(systemMap, c.age),
			"packed:home-blocks:Feed:7:green": entry(jspack.O("id", float64(7))),
		})
		_, err := Serve(context.Background(), d, Request{ID: 30, Domain: "green"})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("an entry %v old: reason %q (%v), want %q", c.age, got, err, c.reason)
		}
	}
}

// Every clone the system-metadata entry cannot resolve as Node would is handed back under its own
// reason, and the rules after the resolution apply to the resolved metadata.
func TestServeCloneHandsBack(t *testing.T) {
	feedEntryKey := "packed:home-blocks:Feed:7:green"
	clone := func(typ string, source int) []row {
		return []row{{id: 30, metadata: `{}`, typ: typ, userID: 1001, sourceID: source}}
	}
	cases := []struct {
		name   string
		rows   []row
		system []byte // nil = no system entry
		keyErr bool
		reason string
	}{
		{"no system entry", clone("Feed", 7), nil, false, "home-block-source-miss"},
		{"a source the map does not hold", clone("Feed", 8), systemEntry(systemMap, time.Minute), false, "home-block-source-miss"},
		{"a null source", clone("Feed", 7), systemEntry(jspack.O("7", nil), time.Minute), false, "home-block-source-miss"},
		{"the system read fails", clone("Feed", 7), systemEntry(systemMap, time.Minute), true, "home-block-source-failed"},
		{"an entry that is not msgpack", clone("Feed", 7), []byte{0xc1}, false, "home-block-source-decode"},
		{"an entry with no data", clone("Feed", 7), entry(jspack.O("cachedAt", float64(cloneNow.UnixMilli()))), false, "home-block-source-decode"},
		{"an undefined data", clone("Feed", 7), entry(jspack.O("data", jspack.Undefined{}, "cachedAt", float64(cloneNow.UnixMilli()))), false, "home-block-source-decode"},
		{"a cachedAt that is not a number", clone("Feed", 7), entry(jspack.O("data", systemMap, "cachedAt", "now")), false, "home-block-source-decode"},
		{"a data that is not an object", clone("Feed", 7), entry(jspack.O("data", []any{}, "cachedAt", float64(cloneNow.UnixMilli()))), false, "home-block-source-decode"},
		{"a null data", clone("Feed", 7), entry(jspack.O("data", nil, "cachedAt", float64(cloneNow.UnixMilli()))), false, "home-block-source-decode"},
		{"a source metadata that is not an object", clone("Feed", 7), systemEntry(jspack.O("7", "x"), time.Minute), false, "home-block-metadata"},
		{"a gated source", clone("Feed", 11), systemEntry(systemMap, time.Minute), false, "home-block-gated"},
		{"a clone of an Announcement", clone("Announcement", 7), systemEntry(systemMap, time.Minute), false, "home-block-announcement"},
		{"a clone of a CosmeticShop", clone("CosmeticShop", 7), systemEntry(systemMap, time.Minute), false, "home-block-cosmetic-shop"},
		{"a clone of a Collection whose source has no collection", clone("Collection", 7), systemEntry(systemMap, time.Minute), false, "home-block-identifier"},
		{"the source's entry is missing", clone("Leaderboard", 7), systemEntry(systemMap, time.Minute), false, "home-block-cache-miss"},
	}
	for _, c := range cases {
		entries := map[string][]byte{feedEntryKey: entry(jspack.O("id", float64(7)))}
		if c.system != nil {
			entries[systemKey] = c.system
		}
		d, rdb := cloneStore(c.rows, entries)
		if c.keyErr {
			rdb.KeyErr = func(key string) error {
				if key == systemKey {
					return errors.New("shard down")
				}
				return nil
			}
		}
		before := snapshot(rdb)
		_, err := Serve(context.Background(), d, Request{ID: 30, Domain: "green"})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if after := snapshot(rdb); after != before {
			t.Errorf("%s: the cache changed", c.name)
		}
	}
}
