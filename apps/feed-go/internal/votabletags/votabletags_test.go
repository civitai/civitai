package votabletags

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var now = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

func TestParseInput(t *testing.T) {
	n := func(s string) json.Number { return json.Number(s) }
	for _, c := range []struct {
		raw    map[string]any
		id     int
		reason string
	}{
		{map[string]any{"type": "image", "id": n("42")}, 42, ""},
		{map[string]any{"type": "image", "id": n("42"), "authed": true}, 42, ""},
		{map[string]any{"type": "image", "id": n("2147483647")}, math.MaxInt32, ""},
		{map[string]any{"type": "image"}, 0, "input-invalid"},
		{map[string]any{"type": "video", "id": n("1")}, 0, "input-invalid"},
		{map[string]any{"type": 1, "id": n("1")}, 0, "input-invalid"},
		{map[string]any{"type": "image", "id": "1"}, 0, "input-invalid"},
		{map[string]any{"type": "model", "id": "1"}, 0, "input-invalid"}, // the schema refuses before the model hand-back
		{map[string]any{"type": "image", "id": n("1"), "take": nil}, 0, "input-invalid"},
		{map[string]any{"type": "image", "id": n("1"), "other": 1}, 0, "input-unknown-key"},
		{map[string]any{"type": "model", "id": n("1")}, 0, ReasonModel},
		{map[string]any{"type": "image", "id": n("-3")}, 0, ReasonID},
		{map[string]any{"type": "image", "id": n("2147483648")}, 0, ReasonID},
		{map[string]any{"type": "image", "id": n("2.5")}, 0, ReasonID},
		{map[string]any{"type": "image", "id": n("1"), "take": n("10")}, 0, ReasonTake},
	} {
		id, err := ParseInput(c.raw)
		if got := fallback.Reason(err); got != c.reason || id != c.id {
			t.Errorf("%v: %d, %q (%v); want %d, %q", c.raw, id, got, err, c.id, c.reason)
		}
	}
}

// rec is a cached tag record in imageTagCompositeSelect's key order.
func rec(id int64, name, typ, source string, concrete bool, last any) superjson.Object {
	return superjson.Object{
		{Key: "tagId", Val: id}, {Key: "tagName", Val: name}, {Key: "tagType", Val: typ},
		{Key: "score", Val: 2.5}, {Key: "upVotes", Val: int64(1)}, {Key: "downVotes", Val: int64(0)},
		{Key: "tagNsfwLevel", Val: int64(1)}, {Key: "automated", Val: true}, {Key: "needsReview", Val: false},
		{Key: "concrete", Val: concrete}, {Key: "lastUpvote", Val: last}, {Key: "source", Val: source},
	}
}

// ids is the answer's tag ids, in order.
func ids(t *testing.T, out []any) []int64 {
	t.Helper()
	got := make([]int64, 0, len(out))
	for _, o := range out {
		v, _ := o.(superjson.Object).Get("id")
		got = append(got, v.(int64))
	}
	return got
}

func eqIDs(a, b []int64) bool {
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

// With a WD14 tag among the first 100, a Rekognition tag is kept only as a Moderation tag or one of
// alwaysIncludeTags; without one, every Rekognition tag is kept.
func TestAnswerRekognitionFilter(t *testing.T) {
	withWD := []superjson.Object{
		rec(1, "portrait", "UserGenerated", "WD14", true, nil),
		rec(2, "outdoors", "Label", "Rekognition", true, nil),
		rec(3, "nudity", "Moderation", "Rekognition", true, nil),
		rec(4, "men", "Label", "Rekognition", true, nil),
		rec(5, "Woman", "Label", "Rekognition", true, nil), // includes() is case-sensitive
	}
	out, err := answer(withWD, nil, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := ids(t, out); !eqIDs(got, []int64{1, 3, 4}) {
		t.Errorf("with WD14: %v, want [1 3 4]", got)
	}
	out, err = answer(withWD[1:], nil, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := ids(t, out); !eqIDs(got, []int64{2, 3, 4, 5}) {
		t.Errorf("without WD14: %v, want [2 3 4 5]", got)
	}
}

// The cut is DefaultTake, taken before the WD14 check: a WD14 tag at 101 filters nothing.
func TestAnswerTakesTheFirstHundred(t *testing.T) {
	var tags []superjson.Object
	for i := 0; i < DefaultTake; i++ {
		tags = append(tags, rec(int64(i+1), "x", "Label", "Rekognition", true, nil))
	}
	tags = append(tags, rec(1000, "late", "UserGenerated", "WD14", true, nil))
	out, err := answer(tags, nil, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != DefaultTake {
		t.Fatalf("%d tags, want %d", len(out), DefaultTake)
	}
	if got := ids(t, out); got[DefaultTake-1] != DefaultTake {
		t.Errorf("last tag %d, want %d", got[DefaultTake-1], DefaultTake)
	}
}

// Kept: concrete, upvoted after now + VoteDuration, or upvoted by the viewer. A downvote keeps nothing
// by itself but is merged as -1; a vote above 1 is 1; the first vote row of a tag wins.
func TestAnswerFilterAndVotes(t *testing.T) {
	tags := []superjson.Object{
		rec(1, "a", "UserGenerated", "User", true, nil),
		rec(2, "b", "UserGenerated", "User", false, now.Add(VoteDuration+time.Millisecond)),
		rec(3, "c", "UserGenerated", "User", false, now.Add(VoteDuration)), // not after the cutoff
		rec(4, "d", "UserGenerated", "User", false, nil),
		rec(5, "e", "UserGenerated", "User", false, nil),
		rec(6, "f", "UserGenerated", "User", true, nil),
	}
	votes := []vote{{4, 3}, {5, -1}, {6, -2}, {6, 5}}
	out, err := answer(tags, votes, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := ids(t, out); !eqIDs(got, []int64{1, 2, 4, 6}) {
		t.Fatalf("kept %v, want [1 2 4 6]", got)
	}
	want := map[int64]any{1: nil, 2: nil, 4: int64(1), 6: int64(-1)}
	for _, o := range out {
		obj := o.(superjson.Object)
		id, _ := obj.Get("id")
		v, has := obj.Get("vote")
		if w := want[id.(int64)]; (w == nil) == has || (has && v != w) {
			t.Errorf("tag %v vote %v (present %v), want %v", id, v, has, w)
		}
		if has && obj[len(obj)-1].Key != "vote" {
			t.Errorf("tag %v: vote is not the last key", id)
		}
	}
}

// The answer's key order: the record's rest keys in their own order (an extra one included), then id,
// type, nsfwLevel, name, then vote.
func TestAnswerKeyOrder(t *testing.T) {
	r := superjson.Object{
		{Key: "extra", Val: "x"}, {Key: "tagName", Val: "n"}, {Key: "score", Val: int64(3)},
		{Key: "tagId", Val: int64(9)}, {Key: "tagType", Val: "Label"}, {Key: "tagNsfwLevel", Val: int64(2)},
		{Key: "concrete", Val: true}, {Key: "source", Val: "User"},
	}
	out, err := answer([]superjson.Object{r}, []vote{{9, 1}}, now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(out)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":[{"extra":"x","score":3,"concrete":true,"id":9,"type":"Label","nsfwLevel":2,"name":"n","vote":1}]}`
	if string(b.Bytes()) != want {
		t.Errorf("\n got %s\nwant %s", b.Bytes(), want)
	}
}

// Records Node would read with a coercion or a throw this port does not model are handed back.
func TestAnswerHandBacks(t *testing.T) {
	good := rec(1, "a", "Label", "User", true, nil)
	with := func(k string, v any) superjson.Object {
		o := append(superjson.Object(nil), good...)
		for i := range o {
			if o[i].Key == k {
				o[i].Val = v
				return o
			}
		}
		return append(o, superjson.Field{Key: k, Val: v})
	}
	without := func(k string) superjson.Object {
		var o superjson.Object
		for _, f := range good {
			if f.Key != k {
				o = append(o, f)
			}
		}
		return o
	}
	for name, c := range map[string]struct {
		tag    superjson.Object
		reason string
	}{
		"no tagId":               {without("tagId"), ReasonCacheValue},
		"no tagNsfwLevel":        {without("tagNsfwLevel"), ReasonCacheValue},
		"a rest key name":        {with("name", "x"), ReasonCacheValue},
		"a rest key vote":        {with("vote", int64(1)), ReasonCacheValue},
		"a string lastUpvote":    {with("lastUpvote", "2026-12-06"), ReasonCacheValue},
		"a line separator":       {with("tagName", "a b"), ReasonValue},
		"NaN":                    {with("score", math.NaN()), ReasonValue},
		"negative zero":          {with("score", math.Copysign(0, -1)), ReasonValue},
		"a nested object":        {with("extra", superjson.Object{}), ReasonValue},
		"an unsafe uint64":       {with("upVotes", uint64(1<<53)), ReasonValue},
		"an unsafe int64":        {with("downVotes", int64(-1<<53)), ReasonValue},
		"a sub-millisecond Date": {with("lastUpvote", now.Add(-time.Hour+time.Microsecond)), ReasonValue},
	} {
		_, err := answer([]superjson.Object{c.tag}, nil, now)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", name, got, err, c.reason)
		}
	}
}

// visibleRow answers the visibility statement with one row owned by owner (none for owner 0).
func visibleRow(owner int) testkit.Route {
	return testkit.Route{Match: `FROM "Image" i`, Rows: func(args []any) (*testkit.Rows, error) {
		rows := testkit.NewRows([]string{"id", "userId", "nsfwLevel", "postId", "ingestion", "blockedFor", "visibleSignedOut"})
		if owner != 0 {
			rows.Data = append(rows.Data, []any{args[0], owner, 1, nil, "Scanned", nil, nil})
		}
		return rows, nil
	}}
}

func votesRoute() testkit.Route {
	return testkit.Route{Match: `from "TagsOnImageVote"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"tagId", "vote"}), nil
	}}
}

type lookupLog struct{ calls int }

func (l *lookupLog) route(rows ...[]any) testkit.Route {
	return testkit.Route{Match: `from "ImageTag"`, Rows: func(args []any) (*testkit.Rows, error) {
		l.calls++
		return testkit.NewRows([]string{"imageId", "tagId", "tagName", "tagType", "score", "upVotes", "downVotes",
			"tagNsfwLevel", "automated", "needsReview", "concrete", "lastUpvote", "source"}, rows...), nil
	}}
}

type stubPrefs struct {
	ids   []int
	ok    bool
	err   error
	calls int
}

func (p *stubPrefs) BlockedByUserIDs(context.Context, int) ([]int, bool, error) {
	p.calls++
	return p.ids, p.ok, p.err
}

func deps(rdb *testkit.Redis, prefs *stubPrefs, routes ...testkit.Route) *Deps {
	return &Deps{Cache: &hydrate.PackedReader{Redis: rdb}, Replica: &testkit.DB{Routes: routes}, Prefs: prefs}
}

const imageID = 11

// The viewer's own image is answered without its blocked-by list (amIBlockedByUser returns before
// reading it); another user's image needs it.
func TestServeOwnImageNeedsNoPrefs(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(Key+":11", jspack.Pack(jspack.O("imageId", 11.0, "notFound", true)))
	for _, c := range []struct {
		owner  int
		reason string
	}{{7, ""}, {8, ReasonPrefsMiss}} {
		_, err := Serve(context.Background(), deps(rdb, &stubPrefs{}, visibleRow(c.owner), votesRoute()), Request{ImageID: imageID, ViewerID: 7, Now: now})
		if got := fallback.Reason(err); got != c.reason || (c.reason == "" && err != nil) {
			t.Errorf("owner %d: %q (%v), want %q", c.owner, got, err, c.reason)
		}
	}
}

// Every way the cache does not answer is looked up once, with Node's statement for the id: no key, a
// debounce marker, an undecodable value, a failed read. A notFound marker and an entry are not.
func TestServeMissesLookedUp(t *testing.T) {
	entry := jspack.Pack(jspack.O("imageId", 11.0, "tags", []any{jspack.O("tagId", 1.0, "tagName", "a", "tagType",
		"Label", "tagNsfwLevel", 1.0, "concrete", true, "source", "User")}))
	for _, c := range []struct {
		name    string
		value   []byte
		keyErr  bool
		looked  int
		tags    int
		outcome string
	}{
		{"no key", nil, false, 1, 1, CacheLookup},
		{"debounce", jspack.Pack(jspack.O("imageId", 11.0, "debounce", true)), false, 1, 1, CacheLookup},
		{"undecodable", []byte{0xc1}, false, 1, 1, CacheLookup},
		{"read fails", entry, true, 1, 1, CacheLookup},
		{"notFound", jspack.Pack(jspack.O("imageId", 11.0, "notFound", true)), false, 0, 0, CacheNotFound},
		{"entry", entry, false, 0, 1, CacheHit},
	} {
		rdb := testkit.NewRedis()
		if c.value != nil {
			rdb.SetString(Key+":11", c.value)
		}
		if c.keyErr {
			rdb.KeyErr = func(string) error { return errors.New("shard down") }
		}
		l := &lookupLog{}
		d := deps(rdb, &stubPrefs{ok: true}, visibleRow(8), votesRoute(),
			l.route([]any{11, 2, "b", "Label", 1.5, 0, 0, 1, true, false, true, nil, "User"}))
		var observed []string
		d.Observe = func(o string) { observed = append(observed, o) }
		out, err := Serve(context.Background(), d, Request{ImageID: imageID, ViewerID: 7, Now: now})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if l.calls != c.looked || len(out) != c.tags {
			t.Errorf("%s: looked up %d times, %d tags; want %d and %d", c.name, l.calls, len(out), c.looked, c.tags)
		}
		if len(observed) != 1 || observed[0] != c.outcome {
			t.Errorf("%s: cache outcomes %v, want [%s]", c.name, observed, c.outcome)
		}
	}
}

// A failed statement is an error, not a hand-back: the visibility statement, the votes, the lookup.
func TestServeStatementErrors(t *testing.T) {
	boom := errors.New("replica down")
	fail := func(match string) testkit.Route {
		return testkit.Route{Match: match, Rows: func([]any) (*testkit.Rows, error) { return nil, boom }}
	}
	l := &lookupLog{}
	for name, routes := range map[string][]testkit.Route{
		"visibility": {fail(`FROM "Image" i`), votesRoute(), l.route()},
		"votes":      {visibleRow(8), fail(`from "TagsOnImageVote"`), l.route()},
		"lookup":     {visibleRow(8), votesRoute(), fail(`from "ImageTag"`)},
	} {
		_, err := Serve(context.Background(), deps(testkit.NewRedis(), &stubPrefs{ok: true}, routes...), Request{ImageID: imageID, ViewerID: 7, Now: now})
		if !errors.Is(err, boom) || fallback.Reason(err) != "" {
			t.Errorf("%s: %v, want the statement's error", name, err)
		}
	}
}

// The visibility verdict and the owner block check, in Node's order: not visible wins over a blocked
// owner and an unreadable list; then the list's read error, its miss, the block.
func TestServeVisibilityAndBlock(t *testing.T) {
	for _, c := range []struct {
		name   string
		owner  int
		prefs  *stubPrefs
		reason string
	}{
		{"not visible", 0, &stubPrefs{err: errors.New("x")}, ReasonImageNotVisible},
		{"unread", 8, &stubPrefs{err: errors.New("x")}, ReasonPrefsUnread},
		{"miss", 8, &stubPrefs{}, ReasonPrefsMiss},
		{"blocked", 8, &stubPrefs{ids: []int{3, 8}, ok: true}, ReasonOwnerBlocked},
		{"not blocked", 8, &stubPrefs{ids: []int{3}, ok: true}, ""},
	} {
		rdb := testkit.NewRedis()
		rdb.SetString(Key+":11", jspack.Pack(jspack.O("imageId", 11.0, "notFound", true)))
		_, err := Serve(context.Background(), deps(rdb, c.prefs, visibleRow(c.owner), votesRoute()), Request{ImageID: imageID, ViewerID: 7, Now: now})
		if got := fallback.Reason(err); got != c.reason || (c.reason == "" && err != nil) {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
		}
	}
}

// An entry is the id's only when its imageId is that number; tags must be a list of objects.
func TestCachedTagsShapes(t *testing.T) {
	for _, c := range []struct {
		name   string
		value  superjson.Object
		reason string
	}{
		{"another id", superjson.Object{{Key: "imageId", Val: int64(12)}, {Key: "tags", Val: []any{}}}, ReasonCacheID},
		{"a string id", superjson.Object{{Key: "imageId", Val: "11"}, {Key: "tags", Val: []any{}}}, ReasonCacheID},
		{"no tags", superjson.Object{{Key: "imageId", Val: int64(11)}}, ReasonCacheValue},
		{"a tag not an object", superjson.Object{{Key: "imageId", Val: int64(11)}, {Key: "tags", Val: []any{int64(1)}}}, ReasonCacheValue},
		{"a float id", superjson.Object{{Key: "imageId", Val: 11.0}, {Key: "tags", Val: []any{}}}, ""},
	} {
		_, hit, err := cachedTags(map[int]hydrate.OrderedEntry{11: {Value: c.value}}, 11)
		if got := fallback.Reason(err); got != c.reason || (c.reason == "" && !hit) {
			t.Errorf("%s: %q hit %v (%v), want %q", c.name, got, hit, err, c.reason)
		}
	}
}

// UnpackOrdered decodes msgpack uint8 and up (128 or more) as uint64: such a tag id, score or count is
// an ordinary number in the answer, and a vote on that tag id still matches. (The golden fixture
// slice-before-wd-check has scores past 127.)
func TestAnswerUnsignedIntegers(t *testing.T) {
	r := superjson.Object{
		{Key: "tagId", Val: uint64(1000)}, {Key: "tagName", Val: "n"}, {Key: "tagType", Val: "Label"},
		{Key: "score", Val: uint64(200)}, {Key: "tagNsfwLevel", Val: int64(1)}, {Key: "concrete", Val: false},
		{Key: "source", Val: "User"},
	}
	out, err := answer([]superjson.Object{r}, []vote{{1000, 1}}, now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(out)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":[{"score":200,"concrete":false,"id":1000,"type":"Label","nsfwLevel":1,"name":"n","vote":1}]}`
	if string(b.Bytes()) != want {
		t.Errorf("\n got %s\nwant %s", b.Bytes(), want)
	}
}
