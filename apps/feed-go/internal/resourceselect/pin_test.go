package resourceselect

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var pinCachedAt = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

// pinRecord is a cache entry for a pinned record of id, type typ, one version per base model (pricing
// as given), with the members a built record carries that Node's unpack reads back as Dates and
// undefined.
func pinRecord(id int, typ string, versions ...jspack.Obj) jspack.Obj {
	vs := make([]any, len(versions))
	for i, v := range versions {
		vs[i] = v
	}
	return jspack.O(
		"id", id, "name", "Official "+strconv.Itoa(id), "type", typ,
		"nsfwLevel", []any{1, 2},
		"createdAt", time.Date(2025, 1, 2, 3, 4, 5, 6e6, time.UTC),
		"lastVersionAt", time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		"publishedAt", nil,
		"category", jspack.O("id", jspack.Undefined{}, "name", jspack.Undefined{}),
		"versions", vs,
		"tags", []any{jspack.O("id", 3, "name", "base model")},
		"cannotPromote", jspack.Undefined{},
		"images", []any{jspack.O("id", id*100, "tags", jspack.Undefined{})},
		"cachedAt", pinCachedAt,
	)
}

func version(baseModel string, pricing any) jspack.Obj {
	return jspack.O("id", 1, "baseModel", baseModel, "pricing", pricing)
}

func notFound(id int) jspack.Obj {
	return jspack.O("id", id, "notFound", true, "cachedAt", pinCachedAt)
}

func debounced(id int) jspack.Obj { return jspack.O("id", id, "debounce", true) }

// pinStore is an in-memory cache holding entries (packed as msgpackr packs them) under prefix.
func pinStore(prefix string, entries map[int]any) *testkit.Redis {
	rdb := testkit.NewRedis()
	for id, v := range entries {
		var b []byte
		if raw, ok := v.([]byte); ok {
			b = raw
		} else {
			b = jspack.Pack(v)
		}
		rdb.SetString(prefix+KeyOfficialPin+":"+strconv.Itoa(id), b)
	}
	return rdb
}

// An entry is read as Node's fetch reads it: a record (cachedAt removed; its Dates and undefined
// members kept), a notFound marker, and as misses a debounce marker, another id's value, a non-object,
// bytes that do not decode and a value Node's writers would write otherwise (a BigInt).
func TestPinEntry(t *testing.T) {
	rec, nf, ok := pinEntry(jspack.Pack(pinRecord(7, "Checkpoint")), 7)
	if !ok || nf {
		t.Fatalf("record: ok %v notFound %v", ok, nf)
	}
	if _, has := get(rec, "cachedAt"); has {
		t.Error("cachedAt kept")
	}
	if v, _ := get(rec, "createdAt"); v != time.Date(2025, 1, 2, 3, 4, 5, 6e6, time.UTC) {
		t.Errorf("createdAt %v (%T), want the Date", v, v)
	}
	cat, _ := get(rec, "category")
	if id, has := get(cat.(superjson.Object), "id"); !has || id != (superjson.Undefined{}) {
		t.Errorf("category.id %v (present %v), want an undefined member", id, has)
	}
	if v, _ := get(rec, "id"); v != float64(7) {
		t.Errorf("id %v (%T), want a JS number", v, v)
	}
	if _, nf, ok := pinEntry(jspack.Pack(notFound(7)), 7); !ok || !nf {
		t.Errorf("notFound marker: ok %v notFound %v", ok, nf)
	}
	misses := map[string][]byte{
		"debounce marker":   jspack.Pack(debounced(7)),
		"another id's":      jspack.Pack(pinRecord(8, "Checkpoint")),
		"another id marker": jspack.Pack(notFound(8)),
		"not an object":     jspack.Pack([]any{7}),
		"undecodable":       {0xc1},
		"truncated":         jspack.Pack(pinRecord(7, "Checkpoint"))[:20],
		// {id: 7, n: 2n ** 63n}: msgpackr writes a BigInt as uint64, superjson writes it as a string.
		"a BigInt": append(append([]byte{0xde, 0x00, 0x02, 0xa2, 'i', 'd', 0x07, 0xa1, 'n', 0xcf}, 0x80), make([]byte, 7)...),
	}
	for name, b := range misses {
		if _, _, ok := pinEntry(b, 7); ok {
			t.Errorf("%s: read as an entry, want a miss", name)
		}
	}
}

func pinDeps(rdb *testkit.Redis, official []hydrate.OfficialModel, on bool, search *stubSearch) *Deps {
	return &Deps{
		Search:           search,
		Official:         func(context.Context) ([]hydrate.OfficialModel, error) { return official, nil },
		CoverageNext:     true,
		LoadingOpenToAll: true,
		ServeOfficialPin: on,
		Pin:              &PackedPin{Redis: rdb, Prefix: "ns:"},
	}
}

var pinInput = Input{
	Tab: "all", SelectSource: "generation", Limit: 20,
	Resources: []Resource{{Type: "Checkpoint", BaseModels: []string{"Pony"}}},
}

// The first page leads with the cached records, in the official list's order (a repeated id
// repeated, a notFound one left out, one of another base model filtered out), before the stream's
// hits; the stream excludes every pinned id.
func TestServeOfficialPin(t *testing.T) {
	official := []hydrate.OfficialModel{{ID: 3, Type: "Checkpoint"}, {ID: 1, Type: "Checkpoint"}, {ID: 9, Type: "LORA"}, {ID: 2, Type: "Checkpoint"}, {ID: 3, Type: "Checkpoint"}}
	rdb := pinStore("ns:", map[int]any{
		1: pinRecord(1, "Checkpoint", version("Pony", []any{})),
		2: notFound(2),
		3: pinRecord(3, "Checkpoint", version("SDXL 1.0", nil), version("Pony", jspack.Undefined{})),
	})
	search := &stubSearch{resp: `{"hits":[{"id":50,"nsfwLevel":[1],"tags":[]}]}`}
	v, err := Serve(context.Background(), pinDeps(rdb, official, true, search), Request{Input: pinInput})
	if err != nil {
		t.Fatal(err)
	}
	items, _ := get(v, "items")
	var ids []any
	for _, it := range items.([]any) {
		id, _ := get(it.(superjson.Object), "id")
		ids = append(ids, id)
	}
	if want := []any{float64(3), float64(1), float64(3), float64(50)}; !equalAny(ids, want) {
		t.Errorf("items %v, want %v", ids, want)
	}
	if search.calls != 1 {
		t.Errorf("%d searches, want 1", search.calls)
	}
	// Positive control for the filter: with the record of 1 on Flux only, 1 drops out.
	rdb = pinStore("ns:", map[int]any{
		1: pinRecord(1, "Checkpoint", version("Flux.1 D", nil)),
		2: notFound(2),
		3: pinRecord(3, "Checkpoint", version("Pony", nil)),
	})
	v, err = Serve(context.Background(), pinDeps(rdb, official, true, &stubSearch{resp: `{"hits":[]}`}), Request{Input: pinInput})
	if err != nil {
		t.Fatal(err)
	}
	items, _ = get(v, "items")
	if n := len(items.([]any)); n != 2 {
		t.Errorf("%d items, want 2 (3 twice)", n)
	}
}

// Every pinned id must be answered by the cache; anything else hands the page back before the search.
func TestServeOfficialPinHandsBack(t *testing.T) {
	official := []hydrate.OfficialModel{{ID: 1, Type: "Checkpoint"}, {ID: 2, Type: "Checkpoint"}}
	full := map[int]any{1: pinRecord(1, "Checkpoint", version("Pony", nil)), 2: notFound(2)}
	with := func(id int, v any) map[int]any {
		m := map[int]any{1: full[1], 2: full[2]}
		if v == nil {
			delete(m, id)
		} else {
			m[id] = v
		}
		return m
	}
	failing := pinStore("ns:", full)
	failing.Err = errors.New("cluster down")
	cases := []struct {
		name   string
		rdb    *testkit.Redis
		on     bool
		nilPin bool
		reason string
	}{
		{"switch off, cache warm", pinStore("ns:", full), false, false, "resource-select-official-pin"},
		{"no reader", pinStore("ns:", full), true, true, "resource-select-official-pin"},
		{"one id absent", pinStore("ns:", with(2, nil)), true, false, "resource-select-official-pin"},
		{"a debounce marker", pinStore("ns:", with(1, debounced(1))), true, false, "resource-select-official-pin"},
		{"another id's value", pinStore("ns:", with(1, pinRecord(5, "Checkpoint"))), true, false, "resource-select-official-pin"},
		{"undecodable", pinStore("ns:", with(1, []byte{0xc1})), true, false, "resource-select-official-pin"},
		{"read fails", failing, true, false, "resource-select-official-pin"},
		{"unprefixed keys", pinStore("", full), true, false, "resource-select-official-pin"},
		{"a record the transform throws on", pinStore("ns:", with(1, jspack.O("id", 1, "nsfwLevel", []any{1}))), true, false, "resource-select-hit"},
	}
	for _, c := range cases {
		search := &stubSearch{resp: `{"hits":[]}`}
		d := pinDeps(c.rdb, official, c.on, search)
		if c.nilPin {
			d.Pin = nil
		}
		_, err := Serve(context.Background(), d, Request{Input: pinInput})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if search.calls != 0 {
			t.Errorf("%s: %d searches, want none (the pin is read first)", c.name, search.calls)
		}
	}
	// Positive control: the same deps with the full cache serve the page.
	if _, err := Serve(context.Background(), pinDeps(pinStore("ns:", full), official, true, &stubSearch{resp: `{"hits":[]}`}), Request{Input: pinInput}); err != nil {
		t.Errorf("full cache: %v", err)
	}
	// Past the first page nothing is read from the pin cache (the stream alone, ids excluded).
	cursor := 20
	in := pinInput
	in.Cursor = &cursor
	if _, err := Serve(context.Background(), pinDeps(pinStore("ns:", nil), official, true, &stubSearch{resp: `{"hits":[]}`}), Request{Input: in}); err != nil {
		t.Errorf("page 2 with an empty pin cache: %v", err)
	}
}

// keepPinned is the pin's per-request filter: hide-paid keeps a model with a version that is free or
// carries no pricing; the requested type's base models keep a model with a matching version.
func TestKeepPinned(t *testing.T) {
	yes, no := true, false
	m := func(typ string, versions ...any) superjson.Object {
		return superjson.Object{{Key: "type", Val: typ}, {Key: "versions", Val: versions}}
	}
	v := func(baseModel any, pricing any) any {
		o := superjson.Object{{Key: "baseModel", Val: baseModel}}
		if pricing != "absent" {
			o = append(o, superjson.Field{Key: "pricing", Val: pricing})
		}
		return o
	}
	lora := []Resource{{Type: "LORA", BaseModels: []string{"Pony"}}, {Type: "Checkpoint"}, {Type: "LORA", BaseModels: []string{"Illustrious"}}}
	cases := []struct {
		name     string
		hidePaid *bool
		m        superjson.Object
		keep     bool
		reason   string
	}{
		{"no base models for the type", nil, m("Checkpoint", v("Flux.1 D", nil)), true, ""},
		{"a matching base model", nil, m("LORA", v("SDXL 1.0", nil), v("Illustrious", nil)), true, ""},
		{"no matching base model", nil, m("LORA", v("SDXL 1.0", nil)), false, ""},
		{"a type not requested", nil, m("VAE", v("SDXL 1.0", nil)), true, ""},
		{"hide paid, a free version", &yes, m("Checkpoint", v("x", []any{float64(1)}), v("x", []any{float64(0), float64(3)})), true, ""},
		{"hide paid, only paid", &yes, m("Checkpoint", v("x", []any{float64(1)})), false, ""},
		{"hide paid, no signals (empty)", &yes, m("Checkpoint", v("x", []any{})), true, ""},
		{"hide paid, no signals (absent)", &yes, m("Checkpoint", v("x", "absent")), true, ""},
		{"hide paid, no signals (undefined)", &yes, m("Checkpoint", v("x", superjson.Undefined{})), true, ""},
		{"hide paid off, only paid", &no, m("Checkpoint", v("x", []any{float64(1)})), true, ""},
		{"hide paid, paid, then base model", &yes, m("LORA", v("Pony", []any{float64(1)})), false, ""},
		{"hide paid, pricing a string", &yes, m("Checkpoint", v("x", "3")), false, "resource-select-hit"},
		{"versions not a list, read", nil, superjson.Object{{Key: "type", Val: "LORA"}}, false, "resource-select-hit"},
		{"versions not a list, unread", nil, superjson.Object{{Key: "type", Val: "Checkpoint"}}, true, ""},
		{"a version not an object", nil, m("LORA", nil), false, "resource-select-hit"},
	}
	for _, c := range cases {
		keep, err := keepPinned(Input{Resources: lora, HidePaid: c.hidePaid}, c.m)
		if fallback.Reason(err) != c.reason || (err == nil && keep != c.keep) {
			t.Errorf("%s: keep %v err %v, want %v %q", c.name, keep, err, c.keep, c.reason)
		}
	}
}

func equalAny(a, b []any) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
