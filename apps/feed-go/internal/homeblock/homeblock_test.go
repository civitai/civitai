package homeblock

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// num is a JSON number as trpc.ParseInput decodes it (json.Decoder.UseNumber).
func num(s string) json.Number { return json.Number(s) }

// The input getHomeBlockByIdInputSchema accepts (`{ id?: number, domain?: DomainColor }`): an id that
// is a positive int4 is read; the schema's refusals are `input-invalid`, a key it would strip is
// handed back (`input-unknown-key`) except the client's `authed`, which is ignored, and an id the schema accepts but that cannot name a row Node
// reads the way this service does is `home-block-id` (a fraction or a value past int4 makes the
// replica statement fail in Node, which then asks the primary) or `home-block-no-id` (no id: Node
// takes the Prisma path, which rejects it).
func TestParseInput(t *testing.T) {
	cases := []struct {
		name   string
		raw    map[string]any
		id     int
		reason string
	}{
		{"an id", map[string]any{"id": num("7")}, 7, ""},
		{"the largest int4", map[string]any{"id": num("2147483647")}, 2147483647, ""},
		{"an exponent form", map[string]any{"id": num("1e3")}, 1000, ""},
		{"a trailing zero fraction", map[string]any{"id": num("12.0")}, 12, ""},
		{"a domain the enum holds", map[string]any{"id": num("7"), "domain": "red"}, 7, ""},
		{"the domain all", map[string]any{"id": num("7"), "domain": "all"}, 7, ""},
		{"a domain outside the enum", map[string]any{"id": num("7"), "domain": "purple"}, 0, "input-invalid"},
		{"a null domain", map[string]any{"id": num("7"), "domain": nil}, 0, "input-invalid"},
		{"a numeric domain", map[string]any{"id": num("7"), "domain": num("1")}, 0, "input-invalid"},
		{"a string id", map[string]any{"id": "7"}, 0, "input-invalid"},
		{"a null id", map[string]any{"id": nil}, 0, "input-invalid"},
		{"a boolean id", map[string]any{"id": true}, 0, "input-invalid"},
		{"no id", map[string]any{}, 0, "home-block-no-id"},
		{"only a domain", map[string]any{"domain": "green"}, 0, "home-block-no-id"},
		{"a fraction", map[string]any{"id": num("1.5")}, 0, "home-block-id"},
		{"zero", map[string]any{"id": num("0")}, 0, "home-block-id"},
		{"a negative id", map[string]any{"id": num("-3")}, 0, "home-block-id"},
		{"past int4", map[string]any{"id": num("2147483648")}, 0, "home-block-id"},
		{"a key the schema strips", map[string]any{"id": num("7"), "limit": num("2")}, 0, "input-unknown-key"},
		// `authed` is the key the site's tRPC client adds to a signed-in browser's input
		// (authedCacheBypassLink): the schema strips it whatever its value, so it is ignored.
		{"the client's authed", map[string]any{"id": num("7"), "authed": true}, 7, ""},
		{"authed false", map[string]any{"id": num("9"), "authed": false}, 9, ""},
		{"authed beside a domain", map[string]any{"id": num("11"), "authed": true, "domain": "blue"}, 11, ""},
		{"authed with no id", map[string]any{"authed": true}, 0, "home-block-no-id"},
		{"authed with an invalid domain", map[string]any{"id": num("7"), "authed": true, "domain": "purple"}, 0, "input-invalid"},
		{"another key beside authed", map[string]any{"id": num("7"), "authed": true, "limit": num("2")}, 0, "input-unknown-key"},
		{"an infinite query's direction", map[string]any{"id": num("7"), "direction": "forward"}, 0, "input-unknown-key"},
		{"authed spelled otherwise", map[string]any{"id": num("7"), "Authed": true}, 0, "input-unknown-key"},
	}
	for _, c := range cases {
		id, err := ParseInput(c.raw)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (err %v), want %q", c.name, got, err, c.reason)
			continue
		}
		if c.reason == "" && id != c.id {
			t.Errorf("%s: id %d, want %d", c.name, id, c.id)
		}
	}
}

// row is a HomeBlock row as the statement returns it: id, metadata (jsonb text), type, userId,
// sourceId (nil = NULL).
type row struct {
	id       int
	metadata string
	typ      string
	userID   int
	sourceID any
}

// store is a replica holding rows (by id) and a cache cluster holding entries (by key).
func store(rows []row, entries map[string][]byte) (*Deps, *testkit.DB, *testkit.Redis) {
	db := &testkit.DB{Routes: []testkit.Route{{
		Match: `FROM "HomeBlock"`,
		Rows: func(args []any) (*testkit.Rows, error) {
			out := testkit.NewRows([]string{"id", "metadata", "type", "userId", "sourceId"})
			for _, r := range rows {
				if id, ok := args[0].(int); ok && id == r.id {
					out.Data = append(out.Data, []any{r.id, r.metadata, r.typ, r.userID, r.sourceID})
				}
			}
			return out, nil
		},
	}}}
	rdb := testkit.NewRedis()
	for k, v := range entries {
		rdb.SetString(k, v)
	}
	return &Deps{Replica: db, Cache: rdb}, db, rdb
}

// entry is a cached block as msgpackr's `pack` writes it (jspack.Pack: byte for byte, its goldens).
func entry(o jspack.Obj) []byte { return jspack.Pack(o) }

var (
	created = time.Date(2026, 11, 30, 10, 0, 0, 123e6, time.UTC)
	// feedRow is a system Feed block, ungated, with no source.
	feedRow = row{id: 7, metadata: `{"title": "Feed", "feed": {"entity": "images"}}`, typ: "Feed", userID: -1}
	// feedEntry is its shared entry: a stale metadata and userId the row replaces, a Date and an
	// undefined member in the content.
	feedEntry = entry(jspack.O(
		"id", float64(7),
		"metadata", jspack.O("title", "old"),
		"type", "Feed",
		"userId", float64(55),
		"sourceId", nil,
		"feedItems", jspack.O("entity", "images", "items", []any{
			jspack.O("id", float64(8001), "createdAt", created, "meta", jspack.Undefined{}),
		}),
	))
)

// feedAnswer is the superjson envelope Node writes for feedRow over feedEntry: the entry's members in
// its order, the row's id, type, userId and sourceId and the row's metadata in their places.
const feedAnswer = `{"json":{"id":7,"metadata":{"title":"Feed","feed":{"entity":"images"}},"type":"Feed","userId":-1,"sourceId":null,` +
	`"feedItems":{"entity":"images","items":[{"id":8001,"createdAt":"2026-11-30T10:00:00.123Z","meta":null}]}},` +
	`"meta":{"values":{"feedItems.items.0.createdAt":["Date"],"feedItems.items.0.meta":["undefined"]},"v":1}}`

func serialize(t *testing.T, v any) string {
	t.Helper()
	b, err := superjson.Serialize(v)
	if err != nil {
		t.Fatalf("superjson: %v", err)
	}
	return string(b)
}

// A hit is answered as getHomeBlockCached's `{ ...cachedHomeBlock, ...homeBlock, metadata }`, read
// from the key homeBlockCacheKey builds for the block's type, identifier and the request's domain
// (`unscoped` for none), behind the deployment's key prefix.
func TestServeHit(t *testing.T) {
	for _, c := range []struct {
		domain, prefix, key string
	}{
		{"green", "", "packed:home-blocks:Feed:7:green"},
		{"red", "", "packed:home-blocks:Feed:7:red"},
		{"", "", "packed:home-blocks:Feed:7:unscoped"},
		{"blue", "dev:", "dev:packed:home-blocks:Feed:7:blue"},
	} {
		d, _, _ := store([]row{feedRow}, map[string][]byte{c.key: feedEntry})
		d.Prefix = c.prefix
		v, err := Serve(context.Background(), d, Request{ID: 7, Domain: c.domain})
		if err != nil {
			t.Errorf("%q%s: %v", c.prefix, c.domain, err)
			continue
		}
		if got := serialize(t, v); got != feedAnswer {
			t.Errorf("%q%s:\n got %s\nwant %s", c.prefix, c.domain, got, feedAnswer)
		}
	}
	// Control: the same entry under another domain's key is a miss for this one.
	d, _, _ := store([]row{feedRow}, map[string][]byte{"packed:home-blocks:Feed:7:green": feedEntry})
	if _, err := Serve(context.Background(), d, Request{ID: 7, Domain: "red"}); fallback.Reason(err) != "home-block-cache-miss" {
		t.Errorf("a green entry read for red: %v, want home-block-cache-miss", err)
	}
}

// Each block type's identifier (getHomeBlockIdentifier) for a row with no source: a Collection by its
// collection id, a FeaturedModelVersion by the fixed `pg`, the others by the row's id.
func TestServeIdentifiers(t *testing.T) {
	for _, c := range []struct {
		r   row
		key string
	}{
		{row{id: 9, metadata: `{"collection": {"id": 42}}`, typ: "Collection", userID: -1}, "packed:home-blocks:Collection:42:green"},
		{row{id: 9, metadata: `{}`, typ: "Leaderboard", userID: -1}, "packed:home-blocks:Leaderboard:9:green"},
		{row{id: 9, metadata: `{}`, typ: "FeaturedModelVersion", userID: -1}, "packed:home-blocks:FeaturedModelVersion:pg:green"},
		{row{id: 9, metadata: `{}`, typ: "FeaturedCollections", userID: -1}, "packed:home-blocks:FeaturedCollections:9:green"},
		{row{id: 9, metadata: `{}`, typ: "Feed", userID: 1001}, "packed:home-blocks:Feed:9:green"},
	} {
		d, _, _ := store([]row{c.r}, map[string][]byte{c.key: entry(jspack.O("id", float64(1), "x", created))})
		v, err := Serve(context.Background(), d, Request{ID: 9, Domain: "green"})
		if err != nil {
			t.Errorf("%s: %v, want a hit on %s", c.r.typ, err, c.key)
			continue
		}
		obj, _ := v.(superjson.Object)
		if got, _ := obj.Get("type"); got != c.r.typ {
			t.Errorf("%s: type %v in the answer", c.r.typ, got)
		}
	}
}

// Every case the port does not answer is handed back under its own reason, and the shared entry is
// never written: a miss, an unreadable entry and every refusal leave the cache as it was.
func TestServeHandsBack(t *testing.T) {
	key := "packed:home-blocks:Feed:7:green"
	withMeta := func(meta string) row { r := feedRow; r.metadata = meta; return r }
	withType := func(typ, meta string) row { r := feedRow; r.typ = typ; r.metadata = meta; return r }
	bin := append([]byte{0xde, 0x00, 0x02, 0xa2, 'i', 'd', 0x07, 0xa1, 'b', 0xc4, 0x01}, 'x')
	nan := append([]byte{0xde, 0x00, 0x01, 0xa1, 'n', 0xcb}, f64(math.NaN())...)
	// {"t": "\ud800"} as msgpackr packs it: the surrogate's code unit in the 3-byte UTF-8 form.
	loneSurrogate := []byte{0xde, 0x00, 0x01, 0xa1, 't', 0xa3, 0xed, 0xa0, 0x80}
	// {"id": 7, "v": 5n} and {"id": 7, "v": 2n ** 64n - 1n} as msgpackr packs a BigInt (int64 0xd3 /
	// uint64 0xcf; a plain number past 32 bits is a float64 0xcb). msgpackr reads them back as BigInt,
	// which superjson writes as a string with a `bigint` annotation; the bytes were written by msgpackr
	// 1.11 itself.
	bigInt := []byte{0xde, 0x00, 0x02, 0xa2, 'i', 'd', 0x07, 0xa1, 'v', 0xd3, 0, 0, 0, 0, 0, 0, 0, 0x05}
	bigUint := []byte{0xde, 0x00, 0x02, 0xa2, 'i', 'd', 0x07, 0xa1, 'v', 0xcf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff}
	// A 96-bit timestamp carrying nanoseconds below a millisecond (msgpackr never writes one).
	subMilli := append([]byte{0xde, 0x00, 0x01, 0xa1, 'd', 0xc7, 0x0c, 0xff, 0x00, 0x00, 0x00, 0x01}, 0, 0, 0, 0, 0x69, 0x2c, 0x1b, 0x80)
	cases := []struct {
		name    string
		rows    []row
		entries map[string][]byte
		redErr  error
		dbErr   error
		reason  string
	}{
		{"no row", nil, map[string][]byte{key: feedEntry}, nil, nil, "home-block-row-miss"},
		{"the replica fails", []row{feedRow}, map[string][]byte{key: feedEntry}, nil, errors.New("replica down"), "home-block-row-failed"},
		{"a clone (sourceId) with no system-metadata entry", []row{{id: 7, metadata: `{}`, typ: "Feed", userID: 1001, sourceID: 3}}, map[string][]byte{key: feedEntry}, nil, nil, "home-block-source-miss"},
		{"null metadata", []row{withMeta(`null`)}, map[string][]byte{key: feedEntry}, nil, nil, "home-block-metadata"},
		{"array metadata", []row{withMeta(`[]`)}, map[string][]byte{key: feedEntry}, nil, nil, "home-block-metadata"},
		{"a feature flag", []row{withMeta(`{"featureFlag": "someFlag"}`)}, map[string][]byte{key: feedEntry}, nil, nil, "home-block-gated"},
		{"a null feature flag (present: gated)", []row{withMeta(`{"featureFlag": null}`)}, map[string][]byte{key: feedEntry}, nil, nil, "home-block-gated"},
		{"an Event block", []row{withType("Event", `{"event": "x"}`)}, nil, nil, nil, "home-block-event"},
		{"an Announcement block", []row{withType("Announcement", `{}`)}, map[string][]byte{"packed:home-blocks:Announcement:7:green": feedEntry}, nil, nil, "home-block-announcement"},
		{"a CosmeticShop block", []row{withType("CosmeticShop", `{"cosmeticShopSection": {"id": 3}}`)}, map[string][]byte{"packed:home-blocks:CosmeticShop:3:green": feedEntry}, nil, nil, "home-block-cosmetic-shop"},
		{"a Social block", []row{withType("Social", `{}`)}, nil, nil, nil, "home-block-type"},
		{"an unknown type", []row{withType("Bogus", `{}`)}, nil, nil, nil, "home-block-type"},
		{"a user's Collection block", []row{{id: 7, metadata: `{"collection": {"id": 42}}`, typ: "Collection", userID: 1001}}, map[string][]byte{"packed:home-blocks:Collection:42:green": feedEntry}, nil, nil, "home-block-collection-audience"},
		{"a Collection with no collection", []row{withType("Collection", `{}`)}, nil, nil, nil, "home-block-identifier"},
		{"a Collection id of 0", []row{withType("Collection", `{"collection": {"id": 0}}`)}, nil, nil, nil, "home-block-identifier"},
		{"a string Collection id", []row{withType("Collection", `{"collection": {"id": "42"}}`)}, nil, nil, nil, "home-block-identifier"},
		{"a fractional Collection id", []row{withType("Collection", `{"collection": {"id": 4.5}}`)}, nil, nil, nil, "home-block-identifier"},
		{"no entry", []row{feedRow}, nil, nil, nil, "home-block-cache-miss"},
		{"the cache fails", []row{feedRow}, map[string][]byte{key: feedEntry}, errors.New("cluster down"), nil, "home-block-cache-failed"},
		{"an entry that is not msgpack", []row{feedRow}, map[string][]byte{key: {0xc1}}, nil, nil, "home-block-cache-decode"},
		{"an entry that is a number (msgpack 1, not the brotli sentinel)", []row{feedRow}, map[string][]byte{key: {0x01}}, nil, nil, "home-block-cache-decode"},
		{"an entry that is an array", []row{feedRow}, map[string][]byte{key: {0x91, 0x01}}, nil, nil, "home-block-cache-decode"},
		{"a Buffer in the entry", []row{feedRow}, map[string][]byte{key: bin}, nil, nil, "home-block-value"},
		{"a NaN in the entry", []row{feedRow}, map[string][]byte{key: nan}, nil, nil, "home-block-value"},
		{"a Date finer than a millisecond", []row{feedRow}, map[string][]byte{key: subMilli}, nil, nil, "home-block-value"},
		{"a __proto__ key in the entry", []row{feedRow}, map[string][]byte{key: entry(jspack.O("id", float64(7), "__proto__", jspack.O("x", float64(1))))}, nil, nil, "home-block-value"},
		{"a -0 in the metadata", []row{withMeta(`{"n": -0}`)}, map[string][]byte{key: feedEntry}, nil, nil, "home-block-value"},
		// JSON.stringify writes U+2028 and U+2029 raw, the superjson writer here as \u escapes.
		{"a line separator in an entry string", []row{feedRow}, map[string][]byte{key: entry(jspack.O("id", float64(7), "t", "a\u2028b"))}, nil, nil, "home-block-value"},
		{"a paragraph separator in a metadata key", []row{withMeta(`{"a\u2029b": 1}`)}, map[string][]byte{key: feedEntry}, nil, nil, "home-block-value"},
		// msgpackr writes a lone surrogate in a 3-byte form that is not UTF-8 (and reads it back as three
		// U+FFFD, which JSON.stringify writes raw); the writer here would write three \ufffd escapes.
		{"a lone surrogate in an entry string", []row{feedRow}, map[string][]byte{key: loneSurrogate}, nil, nil, "home-block-value"},
		{"a BigInt (int64) in the entry", []row{feedRow}, map[string][]byte{key: bigInt}, nil, nil, "home-block-value"},
		{"a BigInt (uint64) in the entry", []row{feedRow}, map[string][]byte{key: bigUint}, nil, nil, "home-block-value"},
	}
	for _, c := range cases {
		d, db, rdb := store(c.rows, c.entries)
		if c.dbErr != nil {
			db.Routes[0].Rows = func([]any) (*testkit.Rows, error) { return nil, c.dbErr }
		}
		rdb.Err = c.redErr
		before := snapshot(rdb)
		_, err := Serve(context.Background(), d, Request{ID: 7, Domain: "green"})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (err %v), want %q", c.name, got, err, c.reason)
		}
		if after := snapshot(rdb); after != before {
			t.Errorf("%s: the cache changed:\n before %s\n after  %s", c.name, before, after)
		}
	}
}

func f64(f float64) []byte {
	b := math.Float64bits(f)
	out := make([]byte, 8)
	for i := 7; i >= 0; i-- {
		out[i] = byte(b)
		b >>= 8
	}
	return out
}

// snapshot is every key the fake cache holds and its value.
func snapshot(r *testkit.Redis) string {
	var b strings.Builder
	for _, k := range r.AllKeys() {
		v, _ := r.String(k)
		b.WriteString(k + "=" + strconv.Quote(string(v)) + ";")
	}
	return b.String()
}
