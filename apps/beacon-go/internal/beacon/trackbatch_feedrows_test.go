package beacon

import (
	"context"
	"reflect"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/beacon-go/internal/auth"
	"github.com/civitai/civitai/apps/beacon-go/internal/fallback"
	"github.com/civitai/civitai/apps/beacon-go/internal/flipt"
)

// feedRowClock is a clock whose milliseconds Format must keep and not round: .9876 s is `.987`.
var feedRowClock = time.Date(2026, 5, 28, 9, 7, 3, 987_600_000, time.FixedZone("UTC+2", 2*3600))

// feedRowsEngine is sinkEngine at feedRowClock with every session sampled.
func feedRowsEngine(calls *atomic.Int32, user *auth.SessionUser, token bool) *Engine {
	e := sinkEngine(calls, user)
	e.Sessions = countingUser{u: user, calls: calls, token: token}
	e.FeedSampleRate = rate(1)
	e.Now = func() time.Time { return feedRowClock }
	return e
}

// feedRowsWrites is the feed rows of an outcome.
func feedRowsWrites(t *testing.T, ws []Write) []string {
	t.Helper()
	var out []string
	for _, w := range ws {
		if w.Table != TableFeedEvents {
			continue
		}
		if w.Sink != SinkClickHouse || w.Insert != 0 {
			t.Fatalf("feed row %s: sink %d insert %d", w.Body, w.Sink, w.Insert)
		}
		out = append(out, string(w.Body))
	}
	return out
}

// buildFeedEventRow's rows (src/server/services/feed-events-row.ts), written by hand from that code,
// not from the generator: the buffer clock in UTC to the millisecond (truncated), the viewer
// signed out, the page label, sort empty or of the pattern else 'other', the feed's filter allow-list in its
// order, the click and seen fields zeroed off their kind.
func TestTrackBatchFeedRowsLiteral(t *testing.T) {
	const prefix = `{"time":"2026-05-28 07:07:03.987",`
	const viewer = `"userId":0,"memberType":"undefined",`
	cases := []struct {
		name string
		data string
		want string
	}{
		{
			name: "a load: defaults, the click and seen fields zeroed",
			data: `{"event":"load","sessionKey":"s","feed":"images","page":"/images","entityType":"Image","entityId":4,"position":2,"seenIds":[1]}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"images","page":"/images","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "a seen: its ids kept, the click fields zeroed",
			data: `{"event":"seen","sessionKey":"s","feed":"posts","page":"/posts","seenIds":[3,2147483647],"entityId":4}`,
			want: prefix + `"event":"seen",` + viewer + `"sessionKey":"s","feed":"posts","page":"/posts","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[3,2147483647],"personalHotLead":null}`,
		},
		{
			name: "a seen without ids",
			data: `{"event":"seen","sessionKey":"s","feed":"posts","page":"/posts"}`,
			want: prefix + `"event":"seen",` + viewer + `"sessionKey":"s","feed":"posts","page":"/posts","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "a click: its fields kept, absent ones zeroed",
			data: `{"event":"click","sessionKey":"s","feed":"articles","page":"/articles","entityId":12,"pageIndex":7,"seenIds":[1]}`,
			want: prefix + `"event":"click",` + viewer + `"sessionKey":"s","feed":"articles","page":"/articles","sort":"","pageIndex":7,"filters":{},"entityType":"","entityId":12,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "filters: the feed's allow-list order, each value shaped like a control's",
			data: `{"event":"load","sessionKey":"s","feed":"models","page":"/models","filters":{"hidden":"true","types":"Checkpoint,LORA","query":"free text","period":"AllTime","baseModels":"SDXL 1.0:x+y-z.","followed":"a/b","fileFormats":"é","availability":"","earlyAccess":"` + strings.Repeat("a", 200) + `","paidAccess":"` + strings.Repeat("a", 201) + `","__proto__":"x"}}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"models","page":"/models","sort":"","pageIndex":0,"filters":{"period":"AllTime","types":"Checkpoint,LORA","baseModels":"SDXL 1.0:x+y-z.","earlyAccess":"` + strings.Repeat("a", 200) + `","hidden":"true"},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "filters of another feed's keys are dropped",
			data: `{"event":"load","sessionKey":"s","feed":"posts","page":"/posts","filters":{"types":"x","followed":"true","index":"i"}}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"posts","page":"/posts","sort":"","pageIndex":0,"filters":{"followed":"true"},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "a sort of the pattern is kept (40 units, spaces)",
			data: `{"event":"load","sessionKey":"s","feed":"images","page":"/images","sort":"Most Reactions ` + strings.Repeat("x", 25) + `"}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"images","page":"/images","sort":"Most Reactions ` + strings.Repeat("x", 25) + `","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "a sort past 40 units is 'other'",
			data: `{"event":"load","sessionKey":"s","feed":"images","page":"/images","sort":"` + strings.Repeat("x", 41) + `"}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"images","page":"/images","sort":"other","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "a sort off the pattern is 'other'",
			data: `{"event":"load","sessionKey":"s","feed":"images","page":"/images","sort":"new-est"}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"images","page":"/images","sort":"other","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "no page is 'none'; a dynamic route is itself",
			data: `{"event":"load","sessionKey":"s","feed":"models","page":""}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"models","page":"none","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
		{
			name: "a dynamic route is itself",
			data: `{"event":"load","sessionKey":"s","feed":"models","page":"/models/[id]/[[...slug]]"}`,
			want: prefix + `"event":"load",` + viewer + `"sessionKey":"s","feed":"models","page":"/models/[id]/[[...slug]]","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			calls := &atomic.Int32{}
			e := feedRowsEngine(calls, nil, false)
			out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(`[{"kind":"feed","data":`+c.data+`}]`, nil))
			if err != nil {
				t.Fatal(err)
			}
			got := feedRowsWrites(t, out.Writes)
			if len(got) != 1 || got[0] != c.want {
				t.Fatalf("rows\n got  %v\n want %s", got, c.want)
			}
			if out.Sinks != (Sinks{Feed: true, FeedRows: true}) || calls.Load() != 1 {
				t.Fatalf("sinks %+v, %d session reads", out.Sinks, calls.Load())
			}
		})
	}
}

// A batch's feed rows keep the event order and come after its tracker and impression rows; the
// session is read once.
func TestTrackBatchFeedRowsOrder(t *testing.T) {
	calls := &atomic.Int32{}
	e := feedRowsEngine(calls, nil, false)
	body := `[{"kind":"feed","data":{"event":"load","sessionKey":"a","feed":"images","page":"/images"}},` +
		`{"kind":"search","data":{"query":"q","index":"i"}},` +
		`{"kind":"impression","data":{"sessionKey":"a","surface":"images","entities":[{"entityType":"Post","entityId":1}]}},` +
		`{"kind":"feed","data":{"event":"load","sessionKey":"b","feed":"images","page":"/images"}}]`
	out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(body, nil))
	if err != nil {
		t.Fatal(err)
	}
	tables, keys := make([]string, 0, len(out.Writes)), make([]string, 0, len(out.Writes))
	for _, w := range out.Writes {
		tables = append(tables, w.Table)
		if w.Table == TableFeedEvents {
			keys = append(keys, string(w.Body[strings.Index(string(w.Body), `"sessionKey":"`)+14]))
		}
	}
	if !reflect.DeepEqual(tables, []string{"search", "impressions", "feedEvents", "feedEvents"}) || !reflect.DeepEqual(keys, []string{"a", "b"}) {
		t.Fatalf("tables %v, feed sessions %v", tables, keys)
	}
	// A signed-out viewer's batch never needs the signed-in feed rows sink.
	if out.Sinks != (Sinks{Impressions: true, Feed: true, FeedRows: true}) || SinksLabel(out.Sinks) != "impressions-feed-rows" || calls.Load() != 1 {
		t.Fatalf("sinks %+v, %d session reads", out.Sinks, calls.Load())
	}
	// Without the tracker the feed rows stay (they are a direct insert), the search row goes.
	e.TrackerEnabled = false
	out, err = e.Compute(context.Background(), EndpointTrackBatch, batchReq(body, map[string]string{"cf-connecting-ip": drop}))
	if err != nil || len(out.Writes) != 3 || len(feedRowsWrites(t, out.Writes)) != 2 {
		t.Fatalf("no tracker: %v %s", err, writesString(out.Writes))
	}
}

// What the viewer decides, once the session is read: signed in falls back (personalHotLead is a
// per-user Flipt evaluation); signed out with a session token present is getViewer's null viewer, so
// the batch is answered and its feed events dropped, its other rows kept; signed out without one is
// recorded. An unsampled batch never reads the session for its feed events.
func TestTrackBatchFeedRowsViewer(t *testing.T) {
	body := `[{"kind":"feed","data":{"event":"load","sessionKey":"s","feed":"images","page":"/images"}},{"kind":"search","data":{"query":"q","index":"i"}}]`
	cases := []struct {
		name   string
		user   *auth.SessionUser
		token  bool
		reason string
		tables []string
	}{
		{"signed in", &auth.SessionUser{ID: 7, Tier: "gold", TierSet: true}, true, ReasonTrackFeedHotLead, nil},
		{"signed in, token not reported", &auth.SessionUser{ID: 7}, false, ReasonTrackFeedHotLead, nil},
		{"signed out, a token present", nil, true, "", []string{"search"}},
		{"signed out, no token", nil, false, "", []string{"search", "feedEvents"}},
	}
	for _, c := range cases {
		calls := &atomic.Int32{}
		e := feedRowsEngine(calls, c.user, c.token)
		out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(body, nil))
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
			continue
		}
		var tables []string
		for _, w := range out.Writes {
			tables = append(tables, w.Table)
		}
		if !reflect.DeepEqual(tables, c.tables) || calls.Load() != 1 {
			t.Errorf("%s: tables %v, %d session reads", c.name, tables, calls.Load())
		}
		// A batch whose sampled feed events were dropped still needed the rows sink to be answered.
		if c.reason == "" && out.Sinks != (Sinks{Feed: true, FeedRows: true}) {
			t.Errorf("%s: sinks %+v", c.name, out.Sinks)
		}
	}
	// The same batch unsampled: answered, the feed event writes nothing, and only the search row
	// reads the session.
	calls := &atomic.Int32{}
	e := feedRowsEngine(calls, &auth.SessionUser{ID: 7}, true)
	e.FeedSampleRate = rate(0)
	out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(body, nil))
	if err != nil || len(out.Writes) != 1 || out.Sinks != (Sinks{Feed: true}) {
		t.Fatalf("unsampled: %v %+v", err, out)
	}
	// Only feed events, unsampled: no session read at all.
	calls.Store(0)
	out, err = e.Compute(context.Background(), EndpointTrackBatch, batchReq(`[{"kind":"feed","data":{"event":"load","sessionKey":"s","feed":"images","page":"/images"}}]`, nil))
	if err != nil || len(out.Writes) != 0 || calls.Load() != 0 {
		t.Fatalf("feed only, unsampled: %v %d writes %d session reads", err, len(out.Writes), calls.Load())
	}
}

// The dial's bounds: unsampled at hi records nothing; sampled at lo is recorded; in between is Node's
// to decide. `k1` hashes to 0.5947, `tab-0` to 0.1103.
func TestTrackBatchFeedRowsRateBounds(t *testing.T) {
	feed := func(key string) string {
		return `[{"kind":"feed","data":{"event":"load","sessionKey":"` + key + `","feed":"models","page":"/models"}}]`
	}
	cases := []struct {
		key    string
		lo, hi float64
		rows   int
		reason string
	}{
		{"tab-0", 0.25, 0.25, 1, ""},
		{"tab-0", 0.2, 0.75, 1, ""},
		{"tab-0", 0.05, 0.25, 0, ReasonTrackFeedRateChanging},
		{"tab-0", 0, 0.25, 0, ReasonTrackFeedRateChanging},
		{"k1", 0.25, 0.5, 0, ""},
		{"k1", 0.25, 0.75, 0, ReasonTrackFeedRateChanging},
		{"k1", 0.5946884605, 0.75, 1, ""},
		{"k1", 0.5946884604, 0.75, 0, ReasonTrackFeedRateChanging},
		{"k1", 0, 0, 0, ""},
		// The warm-up band (flipt.Rate.Bounds before the pod held readings for DecreaseHold): every
		// session is between, sampled or not at the dial's actual value.
		{"tab-0", 0, 1, 0, ReasonTrackFeedRateChanging},
		{"k1", 0, 1, 0, ReasonTrackFeedRateChanging},
	}
	for _, c := range cases {
		e := feedRowsEngine(&atomic.Int32{}, nil, false)
		e.FeedSampleRate = func() (float64, float64, bool) { return c.lo, c.hi, true }
		out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(feed(c.key), nil))
		if got := fallback.Reason(err); got != c.reason || len(out.Writes) != c.rows {
			t.Errorf("%s at %v..%v: %q with %d rows, want %q with %d", c.key, c.lo, c.hi, got, len(out.Writes), c.reason, c.rows)
		}
	}
}

// A pod that starts reading the dial (a real flipt.Rate, at 0.25 throughout) decides no feed session
// for DecreaseHold after its first reading, the boundary exact: `tab-0` (0.1103, sampled at 0.25) would
// write a row and `k1` (0.5947, unsampled) none, and both are Node's (track-feed-rate-changing; with
// the rows sink off, track-feed-sampled, which outranks it). From the boundary on the 0.25 decides.
func TestTrackBatchFeedRowsWarmup(t *testing.T) {
	feed := func(key string) string {
		return `[{"kind":"feed","data":{"event":"load","sessionKey":"` + key + `","feed":"models","page":"/models"}}]`
	}
	r := flipt.NewRate(func(context.Context) (bool, string, error) { return true, "0.25", nil }, ParseSampleRate)
	t0 := time.Unix(50000, 0)
	now := t0
	r.Now = func() time.Time { return now }
	check := func(at time.Duration, sinks Sinks, key string, wantReason string, wantRows int) {
		t.Helper()
		now = t0.Add(at)
		e := feedRowsEngine(&atomic.Int32{}, nil, false)
		e.TrackBatchSinks = sinks
		e.FeedSampleRate = r.Bounds
		out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq(feed(key), nil))
		if got := fallback.Reason(err); got != wantReason || len(out.Writes) != wantRows {
			t.Errorf("%v %s (%+v): %q with %d rows, want %q with %d", at, key, sinks, got, len(out.Writes), wantReason, wantRows)
		}
	}
	for s := 0; s <= 105; s += 15 {
		now = t0.Add(time.Duration(s) * time.Second)
		r.Refresh(context.Background())
	}
	for _, at := range []time.Duration{0, time.Minute, 2*time.Minute - time.Nanosecond} {
		check(at, AllSinks, "tab-0", ReasonTrackFeedRateChanging, 0)
		check(at, AllSinks, "k1", ReasonTrackFeedRateChanging, 0)
		check(at, feedRowsOff, "tab-0", ReasonTrackFeedSampled, 0)
		check(at, feedRowsOff, "k1", ReasonTrackFeedSampled, 0)
	}
	check(2*time.Minute, AllSinks, "tab-0", "", 1)
	check(2*time.Minute, AllSinks, "k1", "", 0)
	check(2*time.Minute, feedRowsOff, "tab-0", ReasonTrackFeedSampled, 0)
	check(2*time.Minute, feedRowsOff, "k1", "", 0)
}

// A sampled event's page outside the route copy falls back; so does every other feed rows reason,
// and the ranking among them (rows sink off, the dial moving, an unknown page) does not depend on the
// order of the events. They are all decided before the session is read.
func TestTrackBatchFeedRowsReasons(t *testing.T) {
	const (
		known    = `{"kind":"feed","data":{"event":"load","sessionKey":"tab-0","feed":"images","page":"/images"}}`
		unknown  = `{"kind":"feed","data":{"event":"load","sessionKey":"tab-0","feed":"images","page":"/images/123"}}`
		moving   = `{"kind":"feed","data":{"event":"load","sessionKey":"k1","feed":"images","page":"/images"}}`
		invalid  = `{"kind":"action","data":{"type":"Tip_Click","details":"x"}}`
		unported = `{"kind":"action","data":{"type":"Experiment_Exposure"}}`
	)
	// tab-0 (0.1103) under lo 0.25; k1 (0.5947) between lo and hi 0.75.
	cases := []struct {
		name   string
		sinks  Sinks
		events []string
		reason string
	}{
		{"an unknown page", AllSinks, []string{unknown}, ReasonTrackFeedPage},
		{"a page with a query", AllSinks, []string{strings.Replace(known, "/images", "/images?x=1", 1)}, ReasonTrackFeedPage},
		{"rows off beats a moving dial", feedRowsOff, []string{moving, known}, ReasonTrackFeedSampled},
		{"a moving dial beats an unknown page", AllSinks, []string{unknown, moving}, ReasonTrackFeedRateChanging},
		{"an unknown page beats unported", AllSinks, []string{unported, unknown}, ReasonTrackFeedPage},
		{"an unknown page beats invalid", AllSinks, []string{invalid, unknown}, ReasonTrackFeedPage},
		{"known pages are answered", AllSinks, []string{known, known}, ""},
	}
	for _, c := range cases {
		calls := &atomic.Int32{}
		e := feedRowsEngine(calls, nil, false)
		e.TrackBatchSinks = c.sinks
		e.FeedSampleRate = func() (float64, float64, bool) { return 0.25, 0.75, true }
		out, err := e.Compute(context.Background(), EndpointTrackBatch, batchReq("["+strings.Join(c.events, ",")+"]", nil))
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q, want %q", c.name, got, c.reason)
			continue
		}
		if c.reason != "" && (len(out.Writes) != 0 || calls.Load() != 0) {
			t.Errorf("%s: a fallback wrote %d rows / read the session %d times", c.name, len(out.Writes), calls.Load())
		}
		if c.reason == "" && len(feedRowsWrites(t, out.Writes)) != 2 {
			t.Errorf("%s: %s", c.name, writesString(out.Writes))
		}
	}
}

// The feed row copies (trackbatch_sinks.go, trackbatch_pages.go) equal what gen.ts recorded from the
// Node code: FEED_EVENT_FILTER_KEYS, the value bound and both patterns' sources, the page labels and
// the build's page routes.
func TestFeedRowConstants(t *testing.T) {
	v := readVectors(t)
	keys := get(t, v, "feedEventFilterKeys")
	if keys.O.Len() != len(feedEventFilterKeys) {
		t.Fatalf("%d feeds here, Node %d", len(feedEventFilterKeys), keys.O.Len())
	}
	for _, feed := range keys.O.Keys() {
		fv, _ := keys.O.Get(feed)
		if node := strs(t, fv); !reflect.DeepEqual(feedEventFilterKeys[feed], node) {
			t.Errorf("filter keys of %s\n here %v\n Node %v", feed, feedEventFilterKeys[feed], node)
		}
	}
	if n := get(t, v, "feedEventFilterValueMax").N; n != feedEventFilterValueMax {
		t.Errorf("filter value max here %v, Node %v", feedEventFilterValueMax, n)
	}
	for name, here := range map[string]string{
		"feedEventFilterValuePattern": feedEventFilterValueSource,
		"feedEventSortPattern":        feedEventSortSource,
		"pageRouteNone":               pageRouteNone,
		"pageRouteOther":              pageRouteOther,
	} {
		if node := get(t, v, name).S; node != here {
			t.Errorf("%s here %q, Node %q", name, here, node)
		}
	}
	node := strs(t, get(t, v, "pageRoutes"))
	here := append([]string(nil), pageRoutes...)
	sort.Strings(here)
	if !reflect.DeepEqual(here, node) || !reflect.DeepEqual(pageRoutes, node) {
		t.Fatalf("page routes: %d here, %d Node (trackbatch_pages.go is gen.ts output: re-run it)", len(pageRoutes), len(node))
	}
	// Literal anchors: a positive control that the recording is the build's page set, its internals
	// and API routes filtered out as readPageRoutes filters them.
	for _, r := range []string{"/", "/images", "/models", "/models/[id]/[[...slug]]", "/search/models", "/_error"} {
		if !pageRouteSet[r] {
			t.Errorf("page routes lack %s", r)
		}
	}
	for _, r := range []string{"/_app", "/_document", "/api/track/batch", "/models/123", ""} {
		if pageRouteSet[r] {
			t.Errorf("page routes hold %q", r)
		}
	}
	if len(pageRoutes) < 200 || len(feedEventFilterKeys["models"]) != 16 || feedEventFilterKeys["images"][13] != "hideManualResources" {
		t.Fatalf("anchors: %d routes, %d model filter keys", len(pageRoutes), len(feedEventFilterKeys["models"]))
	}
}

// row equals buildFeedEventRow for every vector gen.ts recorded from the Node code (each kind, the
// filter and sort rules, a clock with a fraction of a millisecond, which the format truncates), so a
// change to the Node row fails here once gen.ts is re-run; beacon-go-track-batch-vectors.test.ts pins
// the recording against the live Node code.
func TestFeedRowVectors(t *testing.T) {
	v := readVectors(t)
	rows := get(t, v, "feedRows")
	if len(rows.A) < 6 {
		t.Fatalf("%d feed row vectors", len(rows.A))
	}
	for i, r := range rows.A {
		ev, ok := parseFeedEvent(get(t, r.O, "data"))
		if !ok {
			t.Fatalf("vector %d: not accepted", i)
		}
		label, known := feedPageLabel(ev.page)
		if !known {
			t.Fatalf("vector %d: page %q", i, ev.page)
		}
		ev.pageLabel = label
		at := time.Unix(0, int64(get(t, r.O, "at").N*1e6))
		if got, want := string(ev.row(at, signedOutViewer)), get(t, r.O, "row").S; got != want {
			t.Errorf("vector %d\n got  %s\n Node %s", i, got, want)
		}
	}
	// Literal anchor: the first vector's row as the recording holds it.
	const first = `{"time":"2026-05-28 07:07:03.987","event":"load","userId":0,"memberType":"undefined","sessionKey":"s","feed":"images","page":"none","sort":"","pageIndex":0,"filters":{},"entityType":"","entityId":0,"position":0,"seenIds":[],"personalHotLead":null}`
	if got := get(t, rows.A[0].O, "row").S; got != first {
		t.Fatalf("first vector %s", got)
	}
}
