package homeblock

import (
	"context"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// shopRow is a system CosmeticShop block (id 7) whose metadata names section 23, so the row id and the
// section id differ: an entry read under the row's id would be the wrong key.
func shopRow(meta string) row {
	return row{id: 7, metadata: meta, typ: "CosmeticShop", userID: -1}
}

// shopKey is homeBlockCacheKey for section 23 on green.
const shopKey = "packed:home-blocks:CosmeticShop:23:green"

var (
	// emptyShopEntry is what getHomeBlockCached stores for a section with nothing to show: the row
	// that filled it and its metadata, with no cosmeticShopSection (`{ ...(null || {}), ...homeBlock,
	// metadata }`).
	emptyShopEntry = entry(jspack.O(
		"id", float64(7),
		"metadata", jspack.O("cosmeticShopSection", jspack.O("id", float64(23))),
		"type", "CosmeticShop",
		"userId", float64(-1),
		"sourceId", nil,
	))
	// fullShopEntry is a section with items: getHomeBlockData's `{ ...homeBlock, metadata,
	// cosmeticShopSection }` under the same spread.
	fullShopEntry = entry(jspack.O(
		"id", float64(7),
		"metadata", jspack.O("cosmeticShopSection", jspack.O("id", float64(23))),
		"type", "CosmeticShop",
		"userId", float64(-1),
		"sourceId", nil,
		"cosmeticShopSection", jspack.O("id", float64(23), "title", "Featured", "items", []any{
			jspack.O("index", float64(0), "shopItem", jspack.O("id", float64(501), "createdAt", created)),
		}),
	))
)

// The answers Node writes for shopRow over each entry with the metadata of the case (the row's
// metadata replaces the entry's in place).
const (
	emptyShopAnswer = `{"json":{"id":7,"metadata":{"cosmeticShopSection":{"id":23,"maxItems":6}},"type":"CosmeticShop","userId":-1,"sourceId":null}}`
	fullShopAnswer  = `{"json":{"id":7,"metadata":{"cosmeticShopSection":{"id":23,"maxItems":6}},"type":"CosmeticShop","userId":-1,"sourceId":null,` +
		`"cosmeticShopSection":{"id":23,"title":"Featured","items":[{"index":0,"shopItem":{"id":501,"createdAt":"2026-11-30T10:00:00.123Z"}}]}},` +
		`"meta":{"values":{"cosmeticShopSection.items.0.shopItem.createdAt":["Date"]},"v":1}}`
)

// With ServeCosmeticShop on, a CosmeticShop block is answered from the entry keyed by its metadata's
// section id (getHomeBlockIdentifier), as `{ ...cached, ...row, metadata }`: an empty section's entry
// and a section that does not rotate, the empty one whatever `random` says (getHomeBlockById returns
// a block with no section unrotated). Off, it is handed back before anything is read, as before.
func TestServeCosmeticShop(t *testing.T) {
	for _, c := range []struct {
		name, meta string
		entries    map[string][]byte
		want       string
	}{
		{"an empty section", `{"cosmeticShopSection": {"id": 23, "maxItems": 6}}`, map[string][]byte{shopKey: emptyShopEntry}, emptyShopAnswer},
		{"an empty section marked random", `{"cosmeticShopSection": {"id": 23, "random": true}}`, map[string][]byte{shopKey: emptyShopEntry},
			`{"json":{"id":7,"metadata":{"cosmeticShopSection":{"id":23,"random":true}},"type":"CosmeticShop","userId":-1,"sourceId":null}}`},
		{"a section that does not rotate", `{"cosmeticShopSection": {"id": 23, "maxItems": 6}}`, map[string][]byte{shopKey: fullShopEntry}, fullShopAnswer},
	} {
		d, _, rdb := store([]row{shopRow(c.meta)}, c.entries)
		d.ServeCosmeticShop = true
		before := snapshot(rdb)
		v, err := Serve(context.Background(), d, Request{ID: 7, Domain: "green"})
		if err != nil {
			t.Errorf("%s: %v (reason %q), want the answer", c.name, err, fallback.Reason(err))
			continue
		}
		if got := serialize(t, v); got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, got, c.want)
		}
		if after := snapshot(rdb); after != before {
			t.Errorf("%s: the cache changed", c.name)
		}
	}
}

// A `random` the metadata spells falsy (JS truthiness: false, 0, "", null) does not rotate, so the
// section is served; any truthy one does, so it is handed back.
func TestServeCosmeticShopRandomTruthiness(t *testing.T) {
	for _, c := range []struct {
		random, reason string
	}{
		{`false`, ""},
		{`0`, ""},
		{`""`, ""},
		{`null`, ""},
		{`true`, "home-block-cosmetic-shop-rotation"},
		{`1`, "home-block-cosmetic-shop-rotation"},
		{`"yes"`, "home-block-cosmetic-shop-rotation"},
		{`{}`, "home-block-cosmetic-shop-rotation"},
	} {
		d, _, _ := store([]row{shopRow(`{"cosmeticShopSection": {"id": 23, "random": ` + c.random + `}}`)},
			map[string][]byte{shopKey: fullShopEntry})
		d.ServeCosmeticShop = true
		_, err := Serve(context.Background(), d, Request{ID: 7, Domain: "green"})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("random %s: reason %q (%v), want %q", c.random, got, err, c.reason)
		}
	}
}

// Every CosmeticShop case the switch does not answer is handed back under its own reason, and the
// cache is left as it was.
func TestServeCosmeticShopHandsBack(t *testing.T) {
	meta := `{"cosmeticShopSection": {"id": 23}}`
	for _, c := range []struct {
		name    string
		serve   bool
		meta    string
		entries map[string][]byte
		reason  string
	}{
		{"the switch off, entry present", false, meta, map[string][]byte{shopKey: emptyShopEntry}, "home-block-cosmetic-shop"},
		{"no entry (Node builds and writes it)", true, meta, nil, "home-block-cache-miss"},
		{"an entry under the row's id, not the section's", true, meta, map[string][]byte{"packed:home-blocks:CosmeticShop:7:green": emptyShopEntry}, "home-block-cache-miss"},
		{"an entry under another domain", true, meta, map[string][]byte{"packed:home-blocks:CosmeticShop:23:red": emptyShopEntry}, "home-block-cache-miss"},
		{"a rotating section", true, `{"cosmeticShopSection": {"id": 23, "random": true}}`, map[string][]byte{shopKey: fullShopEntry}, "home-block-cosmetic-shop-rotation"},
		{"no cosmeticShopSection", true, `{}`, nil, "home-block-identifier"},
		{"a section id of 0", true, `{"cosmeticShopSection": {"id": 0}}`, nil, "home-block-identifier"},
		{"a string section id", true, `{"cosmeticShopSection": {"id": "23"}}`, nil, "home-block-identifier"},
		{"a fractional section id", true, `{"cosmeticShopSection": {"id": 2.5}}`, nil, "home-block-identifier"},
		{"a section that is not an object", true, `{"cosmeticShopSection": 23}`, nil, "home-block-identifier"},
		{"an entry that is not an object", true, meta, map[string][]byte{shopKey: {0x91, 0x01}}, "home-block-cache-decode"},
		{"a gated block", true, `{"featureFlag": "x", "cosmeticShopSection": {"id": 23}}`, map[string][]byte{shopKey: emptyShopEntry}, "home-block-gated"},
	} {
		d, _, rdb := store([]row{shopRow(c.meta)}, c.entries)
		d.ServeCosmeticShop = c.serve
		before := snapshot(rdb)
		_, err := Serve(context.Background(), d, Request{ID: 7, Domain: "green"})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if after := snapshot(rdb); after != before {
			t.Errorf("%s: the cache changed", c.name)
		}
	}
}

// A clone of a system CosmeticShop block resolves its source's metadata, so its entry is the source
// section's, and the answer carries the clone's row.
func TestServeCloneOfCosmeticShop(t *testing.T) {
	sys := jspack.O("7", jspack.O("cosmeticShopSection", jspack.O("id", float64(23), "maxItems", float64(6))))
	d, _ := cloneStore([]row{{id: 30, metadata: `{}`, typ: "CosmeticShop", userID: 1001, sourceID: 7}}, map[string][]byte{
		systemKey: systemEntry(sys, time.Minute),
		shopKey:   emptyShopEntry,
	})
	d.ServeCosmeticShop = true
	v, err := Serve(context.Background(), d, Request{ID: 30, Domain: "green"})
	if err != nil {
		t.Fatalf("%v (reason %q), want the answer", err, fallback.Reason(err))
	}
	want := `{"json":{"id":30,"metadata":{"cosmeticShopSection":{"id":23,"maxItems":6}},"type":"CosmeticShop","userId":1001,"sourceId":7}}`
	if got := serialize(t, v); got != want {
		t.Errorf("\n got %s\nwant %s", got, want)
	}
}
