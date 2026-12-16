package stickerplacements

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

const viewer = 7001

var listingCols = []string{"id", "targetId", "placerId", "ownerId", "status", "amount", "free", "data", "createdAt"}

func parse(t *testing.T, s string) map[string]any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestParseInput(t *testing.T) {
	for in, want := range map[string][]int{
		`{"imageIds":[3,1,3]}`:                    {3, 1, 3},
		`{"imageIds":[2147483647],"authed":true}`: {2147483647},
		`{"imageIds":[1.0],"authed":false}`:       {1},
	} {
		got, err := ParseInput(parse(t, in))
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v %v, want %v", in, got, err, want)
		}
	}
	ids := make([]string, MaxIDs+1)
	for i := range ids {
		ids[i] = "1"
	}
	atCap := strings.Join(ids[:MaxIDs], ",")
	if got, err := ParseInput(parse(t, `{"imageIds":[`+atCap+`]}`)); err != nil || len(got) != MaxIDs {
		t.Errorf("%d ids: %d, %v; want them all", MaxIDs, len(got), err)
	}
	for in, reason := range map[string]string{
		`{}`:                   "input-invalid",
		`{"imageIds":null}`:    "input-invalid",
		`{"imageIds":[]}`:      "input-invalid", // .min(1)
		`{"imageIds":{"0":1}}`: "input-invalid",
		`{"imageIds":[true]}`:  "input-invalid",
		`{"imageIds":[0]}`:     "input-invalid", // .positive()
		`{"imageIds":[-1]}`:    "input-invalid",
		`{"imageIds":[1.25]}`:  "input-invalid", // .int()
		`{"imageIds":[` + strings.Join(ids, ",") + `]}`: "input-invalid",
		`{"imageIds":[1],"limit":2}`:                    "input-unknown-key",
		`{"imageIds":[2147483648]}`:                     ReasonID,
		// A refused element anywhere wins over an id this port does not answer: both are the schema's.
		`{"imageIds":[2147483648,0]}`: "input-invalid",
	} {
		_, err := ParseInput(parse(t, in))
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: %q (%v), want %q", in, got, err, reason)
		}
	}
}

// The statement's placeholders: the two constants, one per id (duplicates kept), then the viewer's
// three branches.
func TestListingSQL(t *testing.T) {
	sql, args := ListingSQL([]int{12, 10, 12}, 42)
	want := `select "id", "targetId", "placerId", "ownerId", "status", "amount", "free", "data", "createdAt" from "Placement" where "surface" = $1 and "targetType" = $2 and "targetId" in ($3, $4, $5) and ("status" = $6 or ("status" = $7 and "placerId" = $8) or ("status" = $9 and "ownerId" = $10)) order by "createdAt" asc`
	if sql != want {
		t.Errorf("sql\n got %s\nwant %s", sql, want)
	}
	if !reflect.DeepEqual(args, []any{"sticker", "image", 12, 10, 12, "approved", "pending", 42, "pending", 42}) {
		t.Errorf("args %v", args)
	}
}

func obj(t *testing.T, s string) any {
	t.Helper()
	v, err := jspack.FromJSON(s)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func wire(t *testing.T, o jspack.Obj) string {
	t.Helper()
	w, err := jspack.Wire(o)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(w.(superjson.Object))
	if err != nil {
		t.Fatal(err)
	}
	return string(b.Bytes())
}

// parseStickerPlacementData: the geometry clamped and defaulted in place, missing members appended in
// Node's order, every other member carried through; a row without the required numbers is nil.
func TestParseData(t *testing.T) {
	for in, want := range map[string]string{
		// In bounds, every member present: unchanged, in place.
		`{"x": 0.25, "y": 0.5, "flip": true, "scale": 0.2, "opacity": 0.8, "rotation": 15, "cosmeticId": 9}`: `{"json":{"x":0.25,"y":0.5,"flip":true,"scale":0.2,"opacity":0.8,"rotation":15,"cosmeticId":9}}`,
		// Out of bounds: clamped; flip not `true` is false; opacity below the floor raised.
		`{"x": 1.5, "y": -1, "flip": "yes", "scale": 0.01, "opacity": 0.1, "rotation": 400, "cosmeticId": 9}`: `{"json":{"x":1,"y":0,"flip":false,"scale":0.05,"opacity":0.3,"rotation":180,"cosmeticId":9}}`,
		// Written before flip and opacity: both appended, opacity 1.
		`{"x": 0, "y": 0, "scale": 0.4, "rotation": -180, "cosmeticId": 9}`: `{"json":{"x":0,"y":0,"scale":0.4,"rotation":-180,"cosmeticId":9,"flip":false,"opacity":1}}`,
		// A non-finite opacity is the default; an integer-like key first; a note carried through.
		`{"2": "a", "x": 0.5, "y": 0.5, "scale": 0.3, "comment": "hi", "opacity": "1", "rotation": 0, "cosmeticId": 9}`: `{"json":{"2":"a","x":0.5,"y":0.5,"scale":0.3,"comment":"hi","opacity":1,"rotation":0,"cosmeticId":9,"flip":false}}`,
	} {
		got := ParseData(obj(t, in))
		if got == nil {
			t.Errorf("%s: nil", in)
			continue
		}
		if b := wire(t, got); b != want {
			t.Errorf("%s\n got %s\nwant %s", in, b, want)
		}
	}
	for _, in := range []string{
		`{"x": 0, "y": 0, "scale": 0.2, "rotation": 0}`,                      // no cosmeticId
		`{"x": 0, "y": 0, "scale": 0.2, "rotation": 0, "cosmeticId": "9"}`,   // a string id
		`{"x": "0", "y": 0, "scale": 0.2, "rotation": 0, "cosmeticId": 9}`,   // a string coordinate
		`{"x": 1e400, "y": 0, "scale": 0.2, "rotation": 0, "cosmeticId": 9}`, // Infinity
		`{"y": 0, "scale": 0.2, "rotation": 0, "cosmeticId": 9}`,             // no x
		`[1, 2]`, `null`, `"data"`, `7`,
	} {
		if got := ParseData(obj(t, in)); got != nil {
			t.Errorf("%s: %v, want nil", in, got)
		}
	}
}

func TestIsKeptOffImage(t *testing.T) {
	for _, c := range []struct {
		flags, level int
		want         bool
	}{
		{0, 0, false}, // no rating: never kept off, even unrated
		{4, 0, false}, // Withheld alone is not a placement rating
		{1, 0, true},  // unrated: kept off either way
		{2, 0, true},
		{1, 1, false},  // SFW-only on PG
		{1, 2, false},  // and PG-13
		{1, 4, true},   // on R
		{1, 32, true},  // on Blocked
		{2, 1, true},   // NSFW-only on PG
		{2, 8, false},  // on X
		{2, 16, false}, // on XXX
		{5, 4, true},   // Withheld | SFW-only on R
		{3, 4, true},   // both bits: SFW-only wins on an unsafe image
		{3, 1, true},   // and NSFW-only on a safe one
	} {
		if got := IsKeptOffImage(c.flags, c.level); got != c.want {
			t.Errorf("IsKeptOffImage(%d, %d) = %v, want %v", c.flags, c.level, got, c.want)
		}
	}
}

// listingRow is one row as the replica answers the listing.
func listingRow(id, target, placer, owner int, status, data string) []any {
	return []any{id, target, placer, owner, status, 100, false, data, time.Date(2026, 12, 1, 10, 0, id, 0, time.UTC)}
}

func geom(cosmetic string) string {
	return `{"x": 0.5, "y": 0.5, "flip": false, "scale": 0.2, "opacity": 1, "rotation": 0, "cosmeticId": ` + cosmetic + `}`
}

func cosmeticEntry(kv ...any) []byte { return jspack.Pack(jspack.O(kv...)) }

// fakeDB answers the listing with rows, the cosmetic lookup with flags by id, the image lookup with
// levels by id, and records each lookup's ids.
type fakeDB struct {
	rows                  [][]any
	flags, levels         map[int]int
	cosmeticIDs, imageIDs [][]int
	listingErr, lookupErr error
}

func (f *fakeDB) db() *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `from "Placement"`, Rows: func([]any) (*testkit.Rows, error) {
			if f.listingErr != nil {
				return nil, f.listingErr
			}
			return testkit.NewRows(listingCols, f.rows...), nil
		}},
		{Match: `FROM "Cosmetic"`, Rows: func(args []any) (*testkit.Rows, error) {
			if f.lookupErr != nil {
				return nil, f.lookupErr
			}
			ids := args[0].([]int)
			f.cosmeticIDs = append(f.cosmeticIDs, ids)
			out := testkit.NewRows([]string{"id", "flags"})
			for _, id := range ids {
				if v, ok := f.flags[id]; ok {
					out.Data = append(out.Data, []any{id, v})
				}
			}
			return out, nil
		}},
		{Match: `FROM "Image"`, Rows: func(args []any) (*testkit.Rows, error) {
			ids := args[0].([]int)
			f.imageIDs = append(f.imageIDs, ids)
			out := testkit.NewRows([]string{"id", "nsfwLevel"})
			for _, id := range ids {
				if v, ok := f.levels[id]; ok {
					out.Data = append(out.Data, []any{id, v})
				}
			}
			return out, nil
		}},
	}}
}

func serve(t *testing.T, rdb *testkit.Redis, f *fakeDB, ids []int) (string, error) {
	t.Helper()
	got, err := Serve(context.Background(), &Deps{Cache: &hydrate.PackedReader{Redis: rdb}, Replica: f.db()}, ids, viewer)
	if err != nil {
		return "", err
	}
	b, err := superjson.SerializeBuffer(got)
	if err != nil {
		t.Fatal(err)
	}
	return string(b.Bytes()), nil
}

// The kept-off check reads each cosmetic once, in row order; looks up every miss (no key, a debounce
// marker, an undecodable value) once, in that order; reads a notFound marker as no flags; and reads
// the images under a flagged sticker once each, in row order.
func TestServeKeptOffReads(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(hydrate.KeyCosmetics+":1", cosmeticEntry("id", 1.0, "flags", 1.0))
	rdb.SetString(hydrate.KeyCosmetics+":2", cosmeticEntry("id", 2.0, "notFound", true))
	rdb.SetString(hydrate.KeyCosmetics+":3", cosmeticEntry("id", 3.0, "debounce", true))
	rdb.SetString(hydrate.KeyCosmetics+":4", []byte{0xc1})
	f := &fakeDB{
		rows: [][]any{
			listingRow(11, 100, 9, 8, "approved", geom("1")), // SFW-only on R: kept off
			listingRow(12, 101, 9, 8, "approved", geom("2")), // no row: shown
			listingRow(13, 102, 9, 8, "approved", geom("3")), // looked up NSFW-only on X: shown
			listingRow(14, 103, 9, 8, "approved", geom("4")), // looked up, no row: shown
			listingRow(15, 104, 9, 8, "approved", geom("5")), // no key, looked up SFW-only, image missing: kept off
			listingRow(16, 100, 9, 8, "approved", geom("1")), // the same cosmetic and image again
			listingRow(17, 102, 9, 8, "approved", geom("3")),
		},
		flags:  map[int]int{3: 2, 5: 1},
		levels: map[int]int{100: 4, 102: 8},
	}
	body, err := serve(t, rdb, f, []int{100, 101, 102, 103, 104})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(f.cosmeticIDs, [][]int{{3, 4, 5}}) {
		t.Errorf("cosmetic lookups %v, want [[3 4 5]]", f.cosmeticIDs)
	}
	if !reflect.DeepEqual(f.imageIDs, [][]int{{100, 102, 104}}) {
		t.Errorf("image lookups %v, want [[100 102 104]]", f.imageIDs)
	}
	for _, kept := range []string{`"id":11,`, `"id":15,`, `"id":16,`} {
		if strings.Contains(body, kept) {
			t.Errorf("kept-off placement %s listed: %s", kept, body)
		}
	}
	for _, shown := range []string{`"id":12,`, `"id":13,`, `"id":14,`, `"id":17,`} {
		if !strings.Contains(body, shown) {
			t.Errorf("placement %s missing: %s", shown, body)
		}
	}
	if !strings.Contains(body, `"counts":{"101":1,"102":2,"103":1}}`) {
		t.Errorf("counts: %s", body)
	}
	if len(rdb.AllKeys()) != 4 {
		t.Errorf("the cache holds %v; nothing is written", rdb.AllKeys())
	}
}

// No flagged cosmetic: no image is read. No parsed row: no cosmetic is read either, and a row whose
// data does not parse is counted but not listed.
func TestServeSkipsUnneededReads(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(hydrate.KeyCosmetics+":1", cosmeticEntry("id", 1.0, "flags", 4.0))
	f := &fakeDB{rows: [][]any{listingRow(11, 100, 9, 8, "approved", geom("1"))}}
	if _, err := serve(t, rdb, f, []int{100}); err != nil || f.imageIDs != nil || f.cosmeticIDs != nil {
		t.Errorf("unflagged: %v, image lookups %v, cosmetic lookups %v; want none", err, f.imageIDs, f.cosmeticIDs)
	}
	rdb = testkit.NewRedis()
	f = &fakeDB{rows: [][]any{listingRow(11, 100, 9, 8, "approved", `{"x": 1}`), listingRow(12, 100, 9, 8, "pending", `{}`)}}
	body, err := serve(t, rdb, f, []int{100})
	if err != nil || rdb.Calls != 0 || f.cosmeticIDs != nil {
		t.Errorf("unparsed: %v, %d cache reads, lookups %v; want none", err, rdb.Calls, f.cosmeticIDs)
	}
	if want := `{"json":{"placements":[],"counts":{"100":1}}}`; body != want {
		t.Errorf("unparsed\n got %s\nwant %s", body, want)
	}
}

// A view: the party rules for a hidden note, the pending flag, the note's text and hidden flag written
// as undefined.
func TestServeViews(t *testing.T) {
	rdb := testkit.NewRedis()
	note := func(c, hidden string) string {
		return `{"x": 0.5, "y": 0.5, "scale": 0.2, "comment": ` + c + `, "rotation": 0, "cosmeticId": 1, "commentHidden": ` + hidden + `}`
	}
	f := &fakeDB{rows: [][]any{
		listingRow(11, 100, 9, 8, "approved", note(`"hi"`, "true")),      // hidden, a stranger: no
		listingRow(12, 100, viewer, 8, "approved", note(`"hi"`, "true")), // hidden, the placer: yes
		listingRow(13, 100, 9, viewer, "pending", note(`"hi"`, "true")),  // hidden, the owner: yes
		listingRow(14, 100, 9, 8, "approved", note(`"hi"`, `"true"`)),    // not `true`: yes
		listingRow(15, 100, 9, 8, "approved", note(`""`, "false")),       // empty: no
		listingRow(16, 100, 9, 8, "approved", note(`5`, "false")),        // not a string: no
	}}
	body, err := serve(t, rdb, f, []int{100})
	if err != nil {
		t.Fatal(err)
	}
	matches := regexp.MustCompile(`"id":(\d+),[^]]*?"isPending":(\w+),"hasComment":(\w+)`).FindAllStringSubmatch(body, -1)
	got := make([]string, 0, len(matches))
	for _, m := range matches {
		got = append(got, m[1]+" "+m[2]+" "+m[3])
	}
	want := []string{"11 false false", "12 false true", "13 true true", "14 false true", "15 false false", "16 false false"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("views (id, isPending, hasComment) %v, want %v", got, want)
	}
	first := `{"id":11,"imageId":100,"placerId":9,"ownerId":8,"status":"approved","amount":100,"free":false,"placedAt":"2026-12-01T10:00:11.000Z","data":{"x":0.5,"y":0.5,"scale":0.2,"comment":null,"rotation":0,"cosmeticId":1,"commentHidden":null,"flip":false,"opacity":1},"isPending":false,"hasComment":false}`
	if !strings.Contains(body, first) {
		t.Errorf("first view\n got %s\nwant it to hold %s", body, first)
	}
	for _, path := range []string{`"placements.0.data.comment":["undefined"]`, `"placements.0.data.commentHidden":["undefined"]`, `"placements.0.placedAt":["Date"]`} {
		if !strings.Contains(body, path) {
			t.Errorf("meta lacks %s: %s", path, body)
		}
	}
}

// Rows and entries this port does not read as Node does are handed back by name; a failed statement
// is an error; a failed cache read is a miss.
func TestServeHandBacksAndFailures(t *testing.T) {
	for name, c := range map[string]struct {
		data   string
		entry  []byte
		reason string
	}{
		"a fractional cosmetic id": {geom("1.5"), nil, ReasonCosmeticID},
		"a zero cosmetic id":       {geom("0"), nil, ReasonCosmeticID},
		"a cosmetic id past int4":  {geom("2147483648"), nil, ReasonCosmeticID},
		"an entry of another id":   {geom("1"), cosmeticEntry("id", 2.0, "flags", 0.0), ReasonCosmeticCacheID},
		"a marker of another id":   {geom("1"), cosmeticEntry("id", 2.0, "notFound", true), ReasonCosmeticCacheID},
		"an entry without an id":   {geom("1"), cosmeticEntry("flags", 0.0), ReasonCosmeticCacheID},
		"string flags":             {geom("1"), cosmeticEntry("id", 1.0, "flags", "1"), ReasonCosmeticFlags},
		"fractional flags":         {geom("1"), cosmeticEntry("id", 1.0, "flags", 1.5), ReasonCosmeticFlags},
		"a -0 rotation":            {`{"x": 0, "y": 0, "scale": 0.2, "rotation": -0, "cosmeticId": 1}`, cosmeticEntry("id", 1.0, "flags", 0.0), ReasonValue},
		"a __proto__ member":       {`{"x": 0, "y": 0, "scale": 0.2, "rotation": 0, "cosmeticId": 1, "__proto__": 1}`, cosmeticEntry("id", 1.0, "flags", 0.0), ReasonValue},
		"an infinite extra member": {`{"x": 0, "y": 0, "big": 1e400, "scale": 0.2, "rotation": 0, "cosmeticId": 1}`, cosmeticEntry("id", 1.0, "flags", 0.0), ReasonValue},
	} {
		rdb := testkit.NewRedis()
		if c.entry != nil {
			rdb.SetString(hydrate.KeyCosmetics+":1", c.entry)
		}
		f := &fakeDB{rows: [][]any{listingRow(11, 100, 9, 8, "approved", c.data)}}
		_, err := serve(t, rdb, f, []int{100})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", name, got, err, c.reason)
		}
	}
	// Flags absent or null are 0: shown, no image read.
	for _, e := range [][]byte{cosmeticEntry("id", 1.0), cosmeticEntry("id", 1.0, "flags", nil)} {
		rdb := testkit.NewRedis()
		rdb.SetString(hydrate.KeyCosmetics+":1", e)
		f := &fakeDB{rows: [][]any{listingRow(11, 100, 9, 8, "approved", geom("1"))}}
		if body, err := serve(t, rdb, f, []int{100}); err != nil || f.imageIDs != nil || !strings.Contains(body, `"id":11,`) {
			t.Errorf("flags %v: %s %v, image lookups %v; want the row shown, nothing looked up", e, body, err, f.imageIDs)
		}
	}
	// A failed cache read: every cosmetic looked up.
	rdb := testkit.NewRedis()
	rdb.SetString(hydrate.KeyCosmetics+":1", cosmeticEntry("id", 1.0, "flags", 0.0))
	rdb.Err = errors.New("cluster down")
	f := &fakeDB{rows: [][]any{listingRow(11, 100, 9, 8, "approved", geom("1"))}}
	if _, err := serve(t, rdb, f, []int{100}); err != nil || !reflect.DeepEqual(f.cosmeticIDs, [][]int{{1}}) {
		t.Errorf("failed read: %v, lookups %v; want an answer from one lookup of [1]", err, f.cosmeticIDs)
	}
	// A failed listing or lookup: a plain error.
	for _, f := range []*fakeDB{
		{listingErr: errors.New("replica down")},
		{rows: [][]any{listingRow(11, 100, 9, 8, "approved", geom("1"))}, lookupErr: errors.New("replica down")},
	} {
		if _, err := serve(t, testkit.NewRedis(), f, []int{100}); err == nil || fallback.Reason(err) != "" {
			t.Errorf("failed statement: %v, want a plain error", err)
		}
	}
}

// A stale cosmetic entry (older than CosmeticTTL) is a miss: its flags are re-read on the replica and
// the replica's win, as when a moderator's rating refresh failed and invalidate() left the old record
// with a backdated cachedAt. Here the cache says unflagged and the replica NSFW-only, on a PG image:
// stale, the placement is kept off; the same entry fresh (the control) is trusted and shown, with
// nothing looked up. Nothing is written either way.
func TestServeStaleCosmeticIsLookedUp(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	for name, c := range map[string]struct {
		age        time.Duration
		lookups    [][]int
		keptOff    bool
		imageReads int
	}{
		"stale": {CosmeticTTL + time.Hour, [][]int{{1}}, true, 1},
		"fresh": {time.Hour, nil, false, 0},
	} {
		rdb := testkit.NewRedis()
		rdb.SetString(hydrate.KeyCosmetics+":1", cosmeticEntry("id", 1.0, "flags", 0.0, "cachedAt", now.Add(-c.age)))
		f := &fakeDB{
			rows:   [][]any{listingRow(11, 100, 9, 8, "approved", geom("1"))},
			flags:  map[int]int{1: 2},
			levels: map[int]int{100: 1},
		}
		d := &Deps{Cache: &hydrate.PackedReader{Redis: rdb, Now: func() time.Time { return now }}, Replica: f.db()}
		got, err := Serve(context.Background(), d, []int{100}, viewer)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		b, err := superjson.SerializeBuffer(got)
		if err != nil {
			t.Fatal(err)
		}
		body := string(b.Bytes())
		if !reflect.DeepEqual(f.cosmeticIDs, c.lookups) || len(f.imageIDs) != c.imageReads {
			t.Errorf("%s: cosmetic lookups %v, %d image reads; want %v, %d", name, f.cosmeticIDs, len(f.imageIDs), c.lookups, c.imageReads)
		}
		if listed := strings.Contains(body, `"id":11,`); listed == c.keptOff {
			t.Errorf("%s: placement 11 listed %v, want %v: %s", name, listed, !c.keptOff, body)
		}
		if len(rdb.AllKeys()) != 1 {
			t.Errorf("%s: the cache holds %v; nothing is written", name, rdb.AllKeys())
		}
	}
}
