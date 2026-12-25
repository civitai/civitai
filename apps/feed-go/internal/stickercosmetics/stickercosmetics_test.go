package stickercosmetics

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"testing"

	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

func reason(err error) string {
	var fe *fallback.Error
	if errors.As(err, &fe) {
		return fe.Reason
	}
	return ""
}

func TestParseInput(t *testing.T) {
	n := func(s string) json.Number { return json.Number(s) }
	ok := map[string]any{"ids": []any{n("3"), n("1"), 2.0}, "authed": true}
	if ids, err := ParseInput(ok); err != nil || len(ids) != 3 || ids[0] != 3 || ids[2] != 2 {
		t.Fatalf("ids %v, %v", ids, err)
	}
	many := make([]any, MaxIDs+1)
	for i := range many {
		many[i] = n("1")
	}
	for _, c := range []struct {
		name   string
		raw    map[string]any
		reason string
	}{
		{"no ids", map[string]any{}, "input-invalid"},
		{"not an array", map[string]any{"ids": n("1")}, "input-invalid"},
		{"too many", map[string]any{"ids": many}, "input-invalid"},
		{"negative", map[string]any{"ids": []any{n("-1")}}, "input-invalid"},
		{"a string", map[string]any{"ids": []any{"1"}}, "input-invalid"},
		{"unknown key", map[string]any{"ids": []any{n("1")}, "x": 1}, "input-unknown-key"},
		{"past int4", map[string]any{"ids": []any{n("2147483648")}}, ReasonID},
	} {
		if _, err := ParseInput(c.raw); reason(err) != c.reason {
			t.Errorf("%s: %v, want %s", c.name, err, c.reason)
		}
	}
}

func put(t *testing.T, rdb *testkit.Redis, id int, v map[string]any) {
	t.Helper()
	b, err := msgpack.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	rdb.SetString(hydrate.KeyCosmetics+":"+itoa(id), b)
}

func itoa(i int) string { return json.Number(jsonInt(i)).String() }

func jsonInt(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

// Serve: ascending distinct ids, the type and truthiness filters, the anchor and content-scale
// parsers, notFound markers left out, a miss handed back.
func TestServe(t *testing.T) {
	rdb := testkit.NewRedis()
	put(t, rdb, 5, map[string]any{"id": 5, "name": "five", "type": "Sticker", "data": map[string]any{
		"slug": "s5", "url": "u5", "animated": true, "anchor": map[string]any{"x": -0.9, "y": 0.1},
		"event": TreeFarmEvent, "ornament": true, "contentScale": 0.1}})
	put(t, rdb, 2, map[string]any{"id": 2, "type": "Sticker", "data": map[string]any{"slug": "s2", "url": "u2"}})
	put(t, rdb, 3, map[string]any{"id": 3, "notFound": true})
	put(t, rdb, 4, map[string]any{"id": 4, "type": "Badge", "data": map[string]any{"slug": "s", "url": "u"}})
	put(t, rdb, 6, map[string]any{"id": 6, "type": "Sticker", "data": "a string"})
	put(t, rdb, 7, map[string]any{"id": 7, "data": map[string]any{"slug": "s", "url": "u"}})
	d := &Deps{Cache: &hydrate.PackedReader{Redis: rdb}}
	got, err := Serve(context.Background(), d, []int{5, 2, 3, 4, 6, 7, 5})
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.Serialize(got)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":[{"id":2,"name":null,"slug":"s2","url":"u2","animated":null,"anchor":null,"contentScale":1},` +
		`{"id":5,"name":"five","slug":"s5","url":"u5","animated":true,"anchor":{"x":-0.5,"y":0.1},"contentScale":0.5}],` +
		`"meta":{"values":{"0.name":["undefined"],"0.animated":["undefined"],"0.anchor":["undefined"]},"v":1}}`
	if string(b) != want {
		t.Errorf("answer\n got %s\nwant %s", b, want)
	}
	if _, err := Serve(context.Background(), d, []int{2, 99}); reason(err) != ReasonMiss {
		t.Errorf("a miss: %v", err)
	}
	put(t, rdb, 8, map[string]any{"id": 8, "type": 1})
	if _, err := Serve(context.Background(), d, []int{8}); reason(err) != ReasonValue {
		t.Errorf("a numeric type: %v", err)
	}
	if len(Reasons) != 4 {
		t.Errorf("Reasons %v", Reasons)
	}
}

func TestContentScaleAndAnchor(t *testing.T) {
	o := func(kv ...any) superjson.Object {
		var out superjson.Object
		for i := 0; i < len(kv); i += 2 {
			out = append(out, superjson.Field{Key: kv[i].(string), Val: kv[i+1]})
		}
		return out
	}
	orn := func(v any) superjson.Object { return o("event", TreeFarmEvent, "ornament", true, "contentScale", v) }
	for _, c := range []struct {
		data superjson.Object
		want any
	}{
		{orn(3.0), 2.0}, {orn(1.25), 1.25}, {orn(math.Inf(1)), int64(1)}, {orn("2"), int64(1)},
		{o("event", TreeFarmEvent, "ornament", "true", "contentScale", 1.5), int64(1)},
		{o("contentScale", 1.5), int64(1)},
	} {
		if got := contentScale(c.data); got != c.want {
			t.Errorf("contentScale(%v) = %v, want %v", c.data, got, c.want)
		}
	}
	if a, _ := parseAnchor(o("anchor", o("x", math.NaN(), "y", 0.0))); a != (superjson.Undefined{}) {
		t.Errorf("NaN anchor: %v", a)
	}
	if a, _ := parseAnchor(o("anchor", o("y", int64(1)))); !equalObj(a, o("x", 0.0, "y", 0.5)) {
		t.Errorf("int y: %v", a)
	}
}

func equalObj(a any, b superjson.Object) bool {
	x, ok := a.(superjson.Object)
	if !ok || len(x) != len(b) {
		return false
	}
	for i := range x {
		if x[i] != b[i] {
			return false
		}
	}
	return true
}
