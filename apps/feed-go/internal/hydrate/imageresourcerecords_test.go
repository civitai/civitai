package hydrate

import (
	"context"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// recordsLookup is an ImageResourceLookup over rr's replica rows and r's cache (the lag flags), its
// flag answer fromReplica.
func recordsLookup(rr *resourceRows, fromReplica func() bool) (*ImageResourceLookup, *testkit.Redis) {
	r := testkit.NewRedis()
	return &ImageResourceLookup{
		Sources:     &Sources{Packed: &PackedReader{Redis: r, Prefix: pageNS}, Replica: &testkit.DB{Routes: []testkit.Route{rr.route()}}},
		FromReplica: fromReplica,
	}, r
}

// The lookup reads the image's rows with the Node lookup's query (one id, as a list) and returns each
// as the record Node caches: the query's columns in order, the integers as int64 (the replica's int4
// arrives as int32), strength nil for NULL, text and bools as they are. An image with no row has none.
func TestImageResourceRecordsReadTheReplica(t *testing.T) {
	rr := &resourceRows{rows: map[int][][]any{
		21: {
			{int32(21), int32(931), int32(45), true, int32(81), "Fox Style", "LORA", "v4", "SDXL 1.0", false, true},
			{int32(21), int32(932), nil, false, int32(82), "Base Real", "Checkpoint", "v2", nil, true, false},
		},
	}}
	l, _ := recordsLookup(rr, flagOff)
	got, ok, err := l.Records(context.Background(), 21, true)
	if err != nil || !ok {
		t.Fatalf("Records: ok %v, err %v; want the rows", ok, err)
	}
	rec := func(vals ...any) superjson.Object {
		o := make(superjson.Object, len(vals))
		for i, v := range vals {
			o[i] = superjson.Field{Key: ImageResourceColumns[i], Val: v}
		}
		return o
	}
	want := []superjson.Object{
		rec(int64(21), int64(931), int64(45), true, int64(81), "Fox Style", "LORA", "v4", "SDXL 1.0", false, true),
		rec(int64(21), int64(932), nil, false, int64(82), "Base Real", "Checkpoint", "v2", nil, true, false),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("records\n got %#v\nwant %#v", got, want)
	}
	if q := rr.queries(); !reflect.DeepEqual(q, [][]int{{21}}) {
		t.Fatalf("queries %v, want one for [21]", q)
	}
	if !reflect.DeepEqual(ImageResourceColumns, resourceCols) {
		t.Fatalf("columns %v, want imageResourcesQuery's %v", ImageResourceColumns, resourceCols)
	}

	got, ok, err = l.Records(context.Background(), 22, true)
	if err != nil || !ok || len(got) != 0 {
		t.Fatalf("no row: %v, ok %v, err %v; want none, ok", got, ok, err)
	}
}

// Every miss Node's lookup would not read on the replica is refused (ok false) with no query: no
// flag reader, the flag on or not known, a miss Node would not write back (a debounce marker or a
// failed read), the image's lag flag set, or the flag read failing.
func TestImageResourceRecordsRefusedWhereNodeReadsElsewhere(t *testing.T) {
	for _, c := range []struct {
		name        string
		fromReplica func() bool
		notWritable bool
		redis       func(*testkit.Redis)
	}{
		{name: "no flag reader"},
		{name: "flag on or unknown", fromReplica: flagOn},
		{name: "not writable", fromReplica: flagOff, notWritable: true},
		{name: "lag flag", fromReplica: flagOff, redis: func(r *testkit.Redis) {
			r.SetString(pageNS+"lag-helper:imageResource:21", []byte("1"))
		}},
		{name: "lag flag read fails", fromReplica: flagOff, redis: func(r *testkit.Redis) {
			failKeys(r, pageNS+"lag-helper:imageResource:21")
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			rr := &resourceRows{rows: map[int][][]any{21: {{21, 931, nil, false, 81, "m", "LORA", "v", "SDXL 1.0", false, false}}}}
			l, r := recordsLookup(rr, c.fromReplica)
			if c.redis != nil {
				c.redis(r)
			}
			got, ok, err := l.Records(context.Background(), 21, !c.notWritable)
			if ok || err != nil || got != nil {
				t.Fatalf("Records = %v, ok %v, err %v; want refused", got, ok, err)
			}
			if q := rr.queries(); len(q) != 0 {
				t.Fatalf("queried %v, want nothing", q)
			}
		})
	}
	// Control: the same fixture with the flag known off, writable, and a lag flag on ANOTHER image
	// (or an empty flag value) is looked up.
	for _, key := range []string{pageNS + "lag-helper:imageResource:22", pageNS + "lag-helper:imageResource:21"} {
		rr := &resourceRows{rows: map[int][][]any{21: {{21, 931, nil, false, 81, "m", "LORA", "v", "SDXL 1.0", false, false}}}}
		l, r := recordsLookup(rr, flagOff)
		val := "1"
		if key == pageNS+"lag-helper:imageResource:21" {
			val = ""
		}
		r.SetString(key, []byte(val))
		if got, ok, err := l.Records(context.Background(), 21, true); !ok || err != nil || len(got) != 1 {
			t.Fatalf("%s=%q: %v, ok %v, err %v; want the row", key, val, got, ok, err)
		}
	}
	// No lookup, no sources, no replica: refused.
	for _, l := range []*ImageResourceLookup{nil, {FromReplica: flagOff}, {Sources: &Sources{}, FromReplica: flagOff}} {
		if got, ok, err := l.Records(context.Background(), 21, true); ok || err != nil || got != nil {
			t.Fatalf("%+v: %v, ok %v, err %v; want refused", l, got, ok, err)
		}
	}
}

// A failed query, a row filed under another image and a column value no int4/text/bool column holds
// are errors (ok true: the lookup ran).
func TestImageResourceRecordsErrors(t *testing.T) {
	rr := &resourceRows{fail: true}
	l, _ := recordsLookup(rr, flagOff)
	if _, ok, err := l.Records(context.Background(), 21, true); !ok || err == nil {
		t.Fatalf("failed query: ok %v, err %v; want an error", ok, err)
	}
	for name, row := range map[string][]any{
		"another image":    {22, 931, nil, false, 81, "m", "LORA", "v", "SDXL 1.0", false, false},
		"fractional value": {21, 931, 0.8, false, 81, "m", "LORA", "v", "SDXL 1.0", false, false},
		"unexpected type":  {21, 931, nil, false, 81, []byte("m"), "LORA", "v", "SDXL 1.0", false, false},
	} {
		rr := &resourceRows{rows: map[int][][]any{21: {row}}}
		l, _ := recordsLookup(rr, flagOff)
		if got, ok, err := l.Records(context.Background(), 21, true); !ok || err == nil || got != nil {
			t.Errorf("%s: %v, ok %v, err %v; want an error", name, got, ok, err)
		}
	}
}
