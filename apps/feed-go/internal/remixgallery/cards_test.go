package remixgallery

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

func rawInput(t *testing.T, s string) map[string]any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func intp(i int) *int { return &i }

func TestParseCardsInput(t *testing.T) {
	hundred := "[" + strings.Repeat("1,", 99) + "1]"
	cases := []struct {
		in     string
		reason string
		ids    []int
		level  *int
	}{
		{`{"imageIds":[3,1,3]}`, "", []int{3, 1, 3}, nil},
		{`{"imageIds":[1],"browsingLevel":31}`, "", []int{1}, intp(31)},
		{`{"imageIds":[1],"browsingLevel":0}`, "", []int{1}, intp(0)},
		{`{"imageIds":[1.0, 2e1]}`, "", []int{1, 20}, nil},
		{`{"imageIds":[9007199254740991]}`, "", []int{9007199254740991}, nil},
		{`{"imageIds":` + hundred + `}`, "", nil, nil},
		{`{"imageIds":[1],"limit":2}`, "input-unknown-key", nil, nil},
		// `authed` is the key the site's tRPC client adds to a signed-in browser's input
		// (authedCacheBypassLink): the schema strips it whatever its value, so it is ignored.
		{`{"imageIds":[4],"authed":true}`, "", []int{4}, nil},
		{`{"imageIds":[5],"browsingLevel":3,"authed":false}`, "", []int{5}, intp(3)},
		{`{"authed":true}`, "input-invalid", nil, nil},
		{`{"imageIds":[1],"authed":true,"limit":2}`, "input-unknown-key", nil, nil},
		{`{"imageIds":[1],"direction":"forward"}`, "input-unknown-key", nil, nil},
		{`{"imageIds":[1],"Authed":true}`, "input-unknown-key", nil, nil},
		{`{}`, "input-invalid", nil, nil},
		{`{"imageIds":[]}`, "input-invalid", nil, nil},
		{`{"imageIds":[` + strings.Repeat("1,", 100) + `1]}`, "input-invalid", nil, nil},
		{`{"imageIds":[0]}`, "input-invalid", nil, nil},
		{`{"imageIds":[-1]}`, "input-invalid", nil, nil},
		{`{"imageIds":[1.5]}`, "input-invalid", nil, nil},
		{`{"imageIds":["1"]}`, "input-invalid", nil, nil},
		{`{"imageIds":[9007199254740992]}`, "input-invalid", nil, nil},
		{`{"imageIds":1}`, "input-invalid", nil, nil},
		{`{"imageIds":[1],"browsingLevel":null}`, "input-invalid", nil, nil},
		{`{"imageIds":[1],"browsingLevel":"3"}`, "input-invalid", nil, nil},
		{`{"imageIds":[1],"browsingLevel":-1}`, "input-invalid", nil, nil},
		{`{"imageIds":[1],"browsingLevel":1.5}`, "input-invalid", nil, nil},
		{`{"imageIds":[1],"browsingLevel":2147483648}`, "input-invalid", nil, nil},
	}
	for _, c := range cases {
		in, err := ParseCardsInput(rawInput(t, c.in))
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.in, got, err, c.reason)
			continue
		}
		if c.reason != "" {
			continue
		}
		if c.ids != nil && !slices.Equal(in.IDs, c.ids) {
			t.Errorf("%s: ids %v, want %v", c.in, in.IDs, c.ids)
		}
		if (in.Level == nil) != (c.level == nil) || (c.level != nil && *in.Level != *c.level) {
			t.Errorf("%s: level %v, want %v", c.in, in.Level, c.level)
		}
	}
}

// The level the router hands the service, for a viewer who is not a moderator: applyDomainFeature on
// the raw input, the schema's PG default, then viewerBrowsingLevel. Each case is worked from the Node
// code: stripBlockedForNonModerator (`& 31`), clampToDomainCap (`(level ?? 0) & cap || cap`, only
// where the domain has a cap), `.default(PG)`, and `& sfw` on green.
func TestCardsLevel(t *testing.T) {
	signedOut := browsing.DomainCap(false, false)    // PG
	greenSignedIn := browsing.DomainCap(true, false) // PG | PG13
	matureSignedIn := browsing.DomainCap(true, true) // no cap
	cases := []struct {
		name  string
		level *int
		cap   int
		green bool
		want  int
	}{
		{"signed out, absent: the cap", nil, signedOut, false, 1},
		{"signed out, every level: the cap", intp(31), signedOut, false, 1},
		{"signed out, R only: outside the cap, so the cap", intp(4), signedOut, false, 1},
		{"signed out, 0: the cap", intp(0), signedOut, false, 1},
		{"signed in mature, absent: the schema's PG", nil, matureSignedIn, false, 1},
		{"signed in mature, every level", intp(31), matureSignedIn, false, 31},
		{"signed in mature, Blocked bit stripped", intp(63), matureSignedIn, false, 31},
		{"signed in mature, 0 kept", intp(0), matureSignedIn, false, 0},
		{"signed in mature, R|X", intp(12), matureSignedIn, false, 12},
		{"signed in green, every level: PG|PG13", intp(31), greenSignedIn, true, 3},
		{"signed in green, absent: the cap", nil, greenSignedIn, true, 3},
		{"signed in green, R: the cap", intp(4), greenSignedIn, true, 3},
		{"signed in unknown host, every level: PG|PG13", intp(31), greenSignedIn, false, 3},
		{"signed out green: PG", intp(31), signedOut, true, 1},
	}
	for _, c := range cases {
		if got := (CardsInput{IDs: []int{1}, Level: c.level}).CardsLevel(c.cap, c.green); got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
	}
}

// hostsEntry packs a hosts-cache entry as Node's createCachedObject writes it.
func hostsEntry(id int, notFound bool) []byte {
	if notFound {
		return jspack.Pack(jspack.O("hostId", id, "notFound", true))
	}
	return jspack.Pack(jspack.O("hostId", id))
}

// fakeDB answers the three statements by their first distinctive text, recording each call's args.
type fakeDB struct {
	hosts      []int
	entries    [][]any
	storylines [][]any
	calls      map[string][][]any
	fail       error
	// onHosts runs inside the hosts lookup (a write racing it, e.g. Node's bust).
	onHosts func()
}

func (f *fakeDB) db() *testkit.DB {
	f.calls = map[string][][]any{}
	record := func(name string, rows func() *testkit.Rows) testkit.Route {
		return testkit.Route{Match: matchOf[name], Rows: func(args []any) (*testkit.Rows, error) {
			f.calls[name] = append(f.calls[name], args)
			if name == "hosts" && f.onHosts != nil {
				f.onHosts()
			}
			if f.fail != nil {
				return nil, f.fail
			}
			return rows(), nil
		}}
	}
	return &testkit.DB{Routes: []testkit.Route{
		record("hosts", func() *testkit.Rows {
			r := testkit.NewRows([]string{"hostId"})
			for _, h := range f.hosts {
				r.Data = append(r.Data, []any{h})
			}
			return r
		}),
		record("entries", func() *testkit.Rows {
			return testkit.NewRows([]string{"hostId", "imageId", "url", "type", "nsfwLevel", "username", "total"}, f.entries...)
		}),
		record("storylines", func() *testkit.Rows {
			return testkit.NewRows([]string{"storylineId", "title", "hostId", "username", "total", "previews"}, f.storylines...)
		}),
	}}
}

var matchOf = map[string]string{
	"hosts":      `SELECT DISTINCT pl."targetId"`,
	"entries":    `WITH visible AS`,
	"storylines": `WITH listed AS`,
}

type fakeHidden struct {
	ids   []int
	ok    bool
	err   error
	calls int
}

func (h *fakeHidden) HiddenUserIDs(context.Context, int) ([]int, bool, error) {
	h.calls++
	return h.ids, h.ok, h.err
}

func deps(rdb *testkit.Redis, f *fakeDB, hidden HiddenPrefs) *Deps {
	return &Deps{Replica: f.db(), Hosts: &hydrate.PackedReader{Redis: rdb}, Hidden: hidden}
}

func keysOf(o superjson.Object) []string {
	out := make([]string, 0, len(o))
	for _, f := range o {
		out = append(out, f.Key)
	}
	return out
}

// The hosts cache decides which hosts are queried: an entry is a host with a placement, a notFound
// marker one with none; only the misses are looked up, with the lookup's statement, and nothing is
// written back. An id past int4 is never read. The answer's hosts are ascending whatever order the
// rows or the request had.
func TestServeCardsHostsCacheAndOrder(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(HostsKey+":100", hostsEntry(100, false))
	rdb.SetString(HostsKey+":200", hostsEntry(200, true))
	rdb.SetString(HostsKey+":400", []byte(`not msgpack`)) // unreadable: a miss, as Node evicts it
	f := &fakeDB{
		hosts: []int{300},
		entries: [][]any{
			{300, 9003, "u3", "image", 1, "c", int64(1)},
			{100, 9001, "u1", "image", 1, nil, int64(2)},
		},
	}
	before := rdb.AllKeys()
	v, err := ServeCards(context.Background(), deps(rdb, f, nil), CardsRequest{
		Input: CardsInput{IDs: []int{300, 100, 200, 400, 100, 3000000000}}, Level: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := keysOf(v); !slices.Equal(got, []string{"100", "300"}) {
		t.Errorf("hosts %v, want [100 300]", got)
	}
	if got := f.calls["hosts"]; len(got) != 1 || !slices.Equal(got[0][2].([]int), []int{300, 400}) {
		t.Errorf("hosts lookup %v, want one over the misses [300 400]", got)
	}
	if got := f.calls["entries"]; len(got) != 1 || !slices.Equal(got[0][2:4], []any{300, 100}) {
		t.Errorf("entries statement %v, want the hosts with a placement in request order, 300 then 100", got)
	}
	if len(f.calls["storylines"]) != 0 {
		t.Errorf("storylines read with the storylines flags off")
	}
	if after := rdb.AllKeys(); !slices.Equal(slices.Sorted(slices.Values(after)), slices.Sorted(slices.Values(before))) {
		t.Errorf("the cache was written: %v -> %v", before, after)
	}
	h100, _ := v.Get("100")
	cnt, _ := h100.(superjson.Object).Get("count")
	if cnt != int64(2) {
		t.Errorf("count %v, want the row's total 2", cnt)
	}
}

// No host with a placement: no entries statement at all, and the answer is `{}`.
func TestServeCardsNothingCached(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(HostsKey+":1", hostsEntry(1, true))
	f := &fakeDB{}
	v, err := ServeCards(context.Background(), deps(rdb, f, nil), CardsRequest{Input: CardsInput{IDs: []int{1}}, Level: 1})
	if err != nil || len(v) != 0 || len(f.calls["entries"]) != 0 || len(f.calls["hosts"]) != 0 {
		t.Fatalf("v=%v err=%v calls=%v; want {} with no statement", v, err, f.calls)
	}
}

// Storylines: signed out the excluded list is empty and no hidden preferences are read; signed in it is
// the hidden users, then a block either way, each once; a host with storylines and no entry gets
// `{ count: 0, entries: [], storylines }`.
func TestServeCardsStorylines(t *testing.T) {
	previews := `[{"url": "p1", "type": "image", "nsfwLevel": 1}]`
	for _, c := range []struct {
		name     string
		viewer   int
		hidden   *fakeHidden
		excluded []int
	}{
		{"signed out", 0, &fakeHidden{ok: true, ids: []int{9}}, []int{}},
		{"signed in", 1001, &fakeHidden{ok: true, ids: []int{5, 6, 6, 7, 8, 5}}, []int{5, 6, 7, 8}},
	} {
		rdb := testkit.NewRedis()
		rdb.SetString(HostsKey+":10", hostsEntry(10, true))
		rdb.SetString(HostsKey+":11", hostsEntry(11, true))
		f := &fakeDB{storylines: [][]any{{71, "T", 11, nil, int64(4), previews}}}
		v, err := ServeCards(context.Background(), deps(rdb, f, c.hidden), CardsRequest{
			Input: CardsInput{IDs: []int{11, 10, 3000000000}}, Level: 1, ViewerID: c.viewer, Storylines: true,
		})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if (c.hidden.calls != 0) != (c.viewer != 0) {
			t.Errorf("%s: hidden preferences read %d times", c.name, c.hidden.calls)
		}
		calls := f.calls["storylines"]
		if len(calls) != 1 {
			t.Fatalf("%s: storylines statement sent %d times", c.name, len(calls))
		}
		if got := calls[0][0].([]int); !slices.Equal(got, []int{11, 10}) {
			t.Errorf("%s: ids %v, want the int4 ids [11 10]", c.name, got)
		}
		if got := calls[0][2].([]int); !slices.Equal(got, c.excluded) {
			t.Errorf("%s: excluded %v, want %v", c.name, got, c.excluded)
		}
		b, err := superjson.Serialize(v)
		if err != nil {
			t.Fatal(err)
		}
		want := `{"json":{"11":{"count":0,"entries":[],"storylines":{"count":4,"entries":[{"storylineId":71,"title":"T","username":null,"previews":[{"url":"p1","type":"image","nsfwLevel":1}]}]}}}}`
		if string(b) != want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, b, want)
		}
	}
}

// Every hand-back reason the service itself decides, and a read failure returned as an error.
func TestServeCardsHandsBack(t *testing.T) {
	storylineRow := func(previews string, title string) [][]any {
		return [][]any{{71, title, 11, nil, int64(1), previews}}
	}
	okPreviews := `[{"url": "p", "type": "image", "nsfwLevel": 1}]`
	cases := []struct {
		name   string
		viewer int
		hidden HiddenPrefs
		f      *fakeDB
		reason string
	}{
		{"hidden preferences not cached", 7, &fakeHidden{ok: false}, &fakeDB{}, "remix-gallery-hidden-prefs-miss"},
		{"no hidden-preferences reader", 7, nil, &fakeDB{}, "remix-gallery-hidden-prefs-miss"},
		{"hidden preferences unreadable", 7, &fakeHidden{err: errors.New("down")}, &fakeDB{}, "remix-gallery-hidden-prefs-failed"},
		{"past the excluded cap", 7, &fakeHidden{ok: true, ids: make([]int, maxExcluded+1)}, &fakeDB{}, "remix-gallery-excluded-cap"},
		{"previews not an array", 0, nil, &fakeDB{storylines: storylineRow(`{}`, "T")}, "remix-gallery-previews"},
		{"previews member missing", 0, nil, &fakeDB{storylines: storylineRow(`[{"url": "p", "type": "image"}]`, "T")}, "remix-gallery-previews"},
		{"previews extra member", 0, nil, &fakeDB{storylines: storylineRow(`[{"x": 1, "url": "p", "type": "image", "nsfwLevel": 1}]`, "T")}, "remix-gallery-previews"},
		{"previews level not an integer", 0, nil, &fakeDB{storylines: storylineRow(`[{"url": "p", "type": "image", "nsfwLevel": 1.5}]`, "T")}, "remix-gallery-previews"},
		{"title with U+2028", 0, nil, &fakeDB{storylines: storylineRow(okPreviews, "a\u2028b")}, "remix-gallery-value"},
		{"preview url with U+2029", 0, nil, &fakeDB{storylines: storylineRow(`[{"url": "a\u2029b", "type": "image", "nsfwLevel": 1}]`, "T")}, "remix-gallery-value"},
	}
	for _, c := range cases {
		rdb := testkit.NewRedis()
		rdb.SetString(HostsKey+":11", hostsEntry(11, true))
		_, err := ServeCards(context.Background(), deps(rdb, c.f, c.hidden), CardsRequest{
			Input: CardsInput{IDs: []int{11}}, Level: 1, ViewerID: c.viewer, Storylines: true,
		})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
	}
	// An entry username holding U+2028.
	rdb := testkit.NewRedis()
	rdb.SetString(HostsKey+":11", hostsEntry(11, false))
	f := &fakeDB{entries: [][]any{{11, 1, "u", "image", 1, "x\u2028", int64(1)}}}
	if _, err := ServeCards(context.Background(), deps(rdb, f, nil), CardsRequest{Input: CardsInput{IDs: []int{11}}, Level: 1}); fallback.Reason(err) != "remix-gallery-value" {
		t.Errorf("entry username with U+2028: %v, want remix-gallery-value", err)
	}
	// A failed statement is an error, not a fallback reason.
	f = &fakeDB{fail: errors.New("replica down")}
	if _, err := ServeCards(context.Background(), deps(rdb, f, nil), CardsRequest{Input: CardsInput{IDs: []int{11}}, Level: 1}); err == nil || fallback.Reason(err) != "" {
		t.Errorf("failed statement: %v, want a plain error", err)
	}
}

// The statements are Node's: TestRemixCardsGolden (internal/server) holds the text and arguments
// to the golden, written from the Node templates; this pins what the golden cannot see, that the level
// and ids land where the statement binds them.
func TestStatementArgs(t *testing.T) {
	_, args := entriesSQL([]int{7, 8}, 12)
	if !slices.Equal(args, []any{Surface, TargetType, 7, 8, "Private", 12, browsing.NSFWLevels, 2, Surface, Surface, Surface, "atOrBelow", CardThumbs}) {
		t.Errorf("entries args %v", args)
	}
	sql, args := storylinesSQL([]int{1}, 3, []int{9})
	if n := strings.Count(sql, "$"); n != len(args) {
		t.Errorf("storylines: %d placeholders, %d args", n, len(args))
	}
	if !strings.Contains(NodeText(sql), `$11::"Availability"`) || strings.Contains(NodeText(sql), "::text::") {
		t.Errorf("NodeText does not undo the Availability cast:\n%s", NodeText(sql))
	}
}

// With the write-back on, each looked-up miss Node's fetch would write gets the bytes msgpackr packs
// for it (testdata/golden/remix-gallery/writes/hosts.json), SET NX with the day's EX: a found host
// `{ hostId, cachedAt }`, one the lookup did not find a notFound marker. A debounce marker's id is
// looked up and not written (Node's dontCache); a cached entry is not touched; off, nothing is written.
func TestHostsWriteBack(t *testing.T) {
	var golden struct {
		WrittenAt string `json:"writtenAt"`
		Writes    []struct {
			Key    string `json:"key"`
			EX     int    `json:"ex"`
			Packed string `json:"packed"`
		} `json:"writes"`
	}
	b, err := os.ReadFile("../../testdata/golden/remix-gallery/writes/hosts.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &golden); err != nil || len(golden.Writes) != 2 {
		t.Fatalf("golden: %v (%d writes)", err, len(golden.Writes))
	}
	at, err := time.Parse(time.RFC3339Nano, golden.WrittenAt)
	if err != nil {
		t.Fatal(err)
	}
	debounce := jspack.Pack(jspack.O("debounce", true))
	for _, on := range []bool{true, false} {
		rdb := testkit.NewRedis()
		rdb.SetString(HostsKey+":100", hostsEntry(100, false))
		rdb.SetString(HostsKey+":500", debounce)
		f := &fakeDB{hosts: []int{300, 500}}
		d := deps(rdb, f, nil)
		if on {
			d.HostsWriter, d.Now = rdb, func() time.Time { return at }
		}
		if _, err := ServeCards(context.Background(), d, CardsRequest{Input: CardsInput{IDs: []int{100, 300, 400, 500}}, Level: 1}); err != nil {
			t.Fatal(err)
		}
		if got := f.calls["hosts"]; len(got) != 1 || !slices.Equal(got[0][2].([]int), []int{300, 400, 500}) {
			t.Fatalf("on=%v: lookup %v, want one over the misses [300 400 500]", on, got)
		}
		for _, w := range golden.Writes {
			v, ok := rdb.String(w.Key)
			if !on {
				if ok {
					t.Errorf("off: %s written", w.Key)
				}
				continue
			}
			want, _ := base64.StdEncoding.DecodeString(w.Packed)
			if !ok || string(v) != string(want) {
				t.Errorf("%s = %x, want msgpackr's %x", w.Key, v, want)
			}
			if got := rdb.Expiry(w.Key); got != time.Duration(w.EX)*time.Second {
				t.Errorf("%s EX %v, want %ds", w.Key, got, w.EX)
			}
		}
		if v, _ := rdb.String(HostsKey + ":500"); string(v) != string(debounce) {
			t.Errorf("on=%v: the debounce marker was overwritten", on)
		}
		if v, _ := rdb.String(HostsKey + ":100"); string(v) != string(hostsEntry(100, false)) {
			t.Errorf("on=%v: a cached entry was rewritten", on)
		}
	}
}

// The write-back under a racing writer, on a prefixed keyspace (CACHE_KEY_PREFIX): a bust that lands on
// a miss while it is being looked up keeps its marker (the write is SET NX, as Node's fill), and an id
// read as a debounce marker is not written even once the marker is gone (Node's dontCache). Every key
// is written under the reader's prefix, never bare.
func TestHostsWriteBackRaces(t *testing.T) {
	const prefix = "preview:"
	at := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	debounce := jspack.Pack(jspack.O("debounce", true))
	rdb := testkit.NewRedis()
	rdb.SetString(prefix+HostsKey+":500", debounce)
	f := &fakeDB{hosts: []int{300}}
	f.onHosts = func() {
		rdb.SetString(prefix+HostsKey+":300", debounce) // a bust after the read, before the fill
		rdb.DelKey(prefix + HostsKey + ":500")          // the marker read earlier expires
	}
	d := &Deps{Replica: f.db(), Hosts: &hydrate.PackedReader{Redis: rdb, Prefix: prefix}, HostsWriter: rdb,
		Now: func() time.Time { return at }}
	if _, err := ServeCards(context.Background(), d, CardsRequest{Input: CardsInput{IDs: []int{300, 400, 500}}, Level: 1}); err != nil {
		t.Fatal(err)
	}
	if v, _ := rdb.String(prefix + HostsKey + ":300"); string(v) != string(debounce) {
		t.Errorf("300: the bust's marker was overwritten (%x): the fill must be SET NX", v)
	}
	if _, ok := rdb.String(prefix + HostsKey + ":500"); ok {
		t.Errorf("500: written after a debounce read; Node does not cache it")
	}
	// Positive control: the one id with neither race is written, under the prefix only.
	if _, ok := rdb.String(prefix + HostsKey + ":400"); !ok {
		t.Errorf("400: not written")
	}
	if _, ok := rdb.String(HostsKey + ":400"); ok {
		t.Errorf("400: written outside the prefix")
	}
}
