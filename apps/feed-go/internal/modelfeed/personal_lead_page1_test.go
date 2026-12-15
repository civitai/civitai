package modelfeed

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// fakeLeadSources answers computePersonalLead's reads from literals; delay holds the stake read (the
// compute's slow part in these tests) for that long.
type fakeLeadSources struct {
	candidates []PersonalLeadCandidate
	candErr    error
	stake      []PersonalLeadStake
	stakeErr   error
	follows    []PersonalLeadFollow
	hidden     PersonalLeadHidden
	hiddenErr  error
	delay      time.Duration

	mu    sync.Mutex
	calls []string
}

func (f *fakeLeadSources) called(name string) {
	f.mu.Lock()
	f.calls = append(f.calls, name)
	f.mu.Unlock()
}

func (f *fakeLeadSources) Candidates(context.Context) ([]PersonalLeadCandidate, error) {
	f.called("candidates")
	return f.candidates, f.candErr
}

// Stake holds for delay, or until the compute is cancelled (the budget passed), as a database read
// under a cancelled context ends.
func (f *fakeLeadSources) Stake(ctx context.Context, _ int) ([]PersonalLeadStake, error) {
	f.called("stake")
	if f.delay > 0 {
		select {
		case <-time.After(f.delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return f.stake, f.stakeErr
}

func (f *fakeLeadSources) Follows(context.Context, int, int64) ([]PersonalLeadFollow, error) {
	f.called("follows")
	return f.follows, nil
}

func (f *fakeLeadSources) Hidden(context.Context, int) (PersonalLeadHidden, error) {
	f.called("hidden")
	return f.hidden, f.hiddenErr
}

func (f *fakeLeadSources) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

// leadSources computes the lead [13, 12] for viewer 4101 at level 3: 13 is a staked model (touched at
// 1000) with a newer version (2000), 12 is by a creator (502) followed a minute ago.
func leadSources() *fakeLeadSources {
	return &fakeLeadSources{
		candidates: []PersonalLeadCandidate{
			{ModelID: 12, UserID: 502, HotScore: 4, VersionNsfwLevel: 1},
			{ModelID: 13, UserID: 501, HotScore: 5, VersionPublishedMs: 2000, VersionNsfwLevel: 1},
		},
		stake:   []PersonalLeadStake{{ModelID: 13, UserID: 501, TouchedMs: 1000}},
		follows: []PersonalLeadFollow{{UserID: 502, FollowedMs: time.Now().Add(-time.Minute).UnixMilli()}},
	}
}

// page1Env is leadEnv with page 1's lead wired: the same fake Redis for the per-viewer entry, src for
// the compute.
func page1Env(src PersonalLeadSources, pages ...[]testRow) (*env, *testkit.Redis) {
	e, cache := leadEnv(pages...)
	e.deps.PersonalLeadPage1 = &PersonalLeadPage1{Cache: &PackedPersonalLeads{Redis: cache, Prefix: "ns:"}, Sources: src}
	return e, cache
}

// leadPage1Input is leadCursorInput's page 1: Hot, Pony (official pin 3, 1, 99), limit 2, level 35
// resolving to 3.
func leadPage1Input() *Input {
	in := leadCursorInput()
	in.Cursor = ""
	return in
}

func servePage1(e *env, in *Input, noCompute bool) (*Answer, error) {
	return Serve(context.Background(), e.deps, Request{Input: in, Viewer: &Viewer{ID: leadViewerID},
		PersonalLeadFirstPage: true, PersonalLeadNoCompute: noCompute})
}

// A cached lead [13, 3, 12] (3 also official): the lead is fetched alone (take 3), its items put back
// in the lead's order from the query's Hot order; then the official ids the lead does not hold (1,
// 99); then the main page excluding the lead then the official ids, each once. Nothing is computed.
func TestServePersonalLeadPage1CachedLead(t *testing.T) {
	src := leadSources()
	e, cache := page1Env(src,
		[]testRow{{id: 12, owner: 9, cursor: "9|12"}, {id: 3, owner: 9, cursor: "8|3"}, {id: 13, owner: 9, cursor: "7|13"}},
		[]testRow{{id: 1, owner: 9, cursor: "6|1"}},
		[]testRow{{id: 10, owner: 9, cursor: "5|10"}, {id: 11, owner: 9, cursor: "4|11"}},
	)
	cache.SetString(leadKey, jspack.Pack([]any{13, 3, 12}))
	e.deps.ObservePersonalLeadCompute = func(o string, _ time.Duration) { t.Errorf("cached lead observed as a %q compute", o) }
	ans, err := servePage1(e, leadPage1Input(), false)
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{13, 3, 12, 1, 10, 11}) {
		t.Fatalf("items %v, want [13 3 12 1 10 11]", got)
	}
	if len(e.queries) != 3 {
		t.Fatalf("%d page queries, want 3", len(e.queries))
	}
	for i, want := range [][]int{{13, 3, 12}, {1, 99}} {
		if got := idArg(t, e.queries[i], e.args[i], "= ANY"); !reflect.DeepEqual(got, want) {
			t.Fatalf("pinned page %d binds %v, want %v", i, got, want)
		}
	}
	if got := idArg(t, e.queries[2], e.args[2], "!= ALL"); !reflect.DeepEqual(got, []int{13, 3, 12, 1, 99}) {
		t.Fatalf("main page excludes %v, want [13 3 12 1 99]", got)
	}
	if n := src.callCount(); n != 0 {
		t.Fatalf("%d compute reads on a cached lead, want 0", n)
	}
}

// No entry: the lead is computed ([13, 12]), written at the viewer's key as msgpackr packs `[13, 12]`
// (92 0d 0c) for an hour, and leads the page.
func TestServePersonalLeadPage1ComputesAndCaches(t *testing.T) {
	e, cache := page1Env(leadSources(),
		[]testRow{{id: 12, owner: 9, cursor: "9|12"}, {id: 13, owner: 9, cursor: "8|13"}},
		[]testRow{{id: 3, owner: 9, cursor: "7|3"}, {id: 1, owner: 9, cursor: "6|1"}},
		[]testRow{{id: 10, owner: 9, cursor: "5|10"}, {id: 11, owner: 9, cursor: "4|11"}},
	)
	ans, err := servePage1(e, leadPage1Input(), false)
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{13, 12, 3, 1, 10, 11}) {
		t.Fatalf("items %v, want [13 12 3 1 10 11]", got)
	}
	if got := idArg(t, e.queries[2], e.args[2], "!= ALL"); !reflect.DeepEqual(got, []int{13, 12, 3, 1, 99}) {
		t.Fatalf("main page excludes %v, want [13 12 3 1 99]", got)
	}
	raw, ok := cache.String(leadKey)
	if !ok || !reflect.DeepEqual(raw, []byte{0x92, 0x0d, 0x0c}) {
		t.Fatalf("cached %x (present %v), want 920d0c", raw, ok)
	}
	if ttl := cache.Expiry(leadKey); ttl != 3600*time.Second {
		t.Fatalf("cached for %v, want 1h0m0s", ttl)
	}
}

// A page 1 entry that is not a list is no lead to page 1 (`Array.isArray(cached)` false), which then
// computes and overwrites it; a cached empty list is a lead of nothing, served without a compute.
func TestServePersonalLeadPage1EntryShapes(t *testing.T) {
	src := leadSources()
	e, cache := page1Env(src,
		[]testRow{{id: 12, owner: 9, cursor: "9|12"}, {id: 13, owner: 9, cursor: "8|13"}},
		[]testRow{{id: 3, owner: 9, cursor: "7|3"}},
		[]testRow{{id: 10, owner: 9, cursor: "5|10"}},
	)
	cache.SetString(leadKey, jspack.Pack(jspack.O("ids", []any{7})))
	ans, err := servePage1(e, leadPage1Input(), false)
	if err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{13, 12, 3, 10}) {
		t.Fatalf("not a list: items %v, want [13 12 3 10]", got)
	}
	if raw, _ := cache.String(leadKey); !reflect.DeepEqual(raw, []byte{0x92, 0x0d, 0x0c}) {
		t.Fatalf("not a list: cached %x after, want 920d0c", raw)
	}

	src = leadSources()
	e, cache = page1Env(src,
		[]testRow{{id: 3, owner: 9, cursor: "7|3"}, {id: 1, owner: 9, cursor: "6|1"}},
		[]testRow{{id: 10, owner: 9, cursor: "5|10"}, {id: 11, owner: 9, cursor: "4|11"}},
	)
	cache.SetString(leadKey, jspack.Pack([]any{}))
	ans, err = servePage1(e, leadPage1Input(), false)
	if err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{3, 1, 10, 11}) || len(e.queries) != 2 {
		t.Fatalf("empty list: items %v after %d queries, want [3 1 10 11] after 2", got, len(e.queries))
	}
	if got := idArg(t, e.queries[0], e.args[0], "= ANY"); !reflect.DeepEqual(got, []int{3, 1, 99}) {
		t.Fatalf("empty list: pinned page binds %v, want [3 1 99]", got)
	}
	if n := src.callCount(); n != 0 {
		t.Fatalf("empty list: %d compute reads, want 0", n)
	}
}

// The budget is 150 ms (PERSONAL_LEAD_BUDGET_MS). A compute that ends at 149 ms leads the page and is
// cached for an hour; one that ends at 151 ms is a page with no lead, and `[]` (90) is cached for
// 60 s (PERSONAL_LEAD_TIMEOUT_TTL_S). Fake clock: synctest.
func TestServePersonalLeadPage1Budget(t *testing.T) {
	for _, c := range []struct {
		delay   time.Duration
		items   []int64
		cached  []byte
		ttl     time.Duration
		outcome string
		took    time.Duration
	}{
		{149 * time.Millisecond, []int64{13, 12, 3, 10}, []byte{0x92, 0x0d, 0x0c}, 3600 * time.Second, "computed", 149 * time.Millisecond},
		{151 * time.Millisecond, []int64{3, 10}, []byte{0x90}, 60 * time.Second, "timeout", 150 * time.Millisecond},
	} {
		t.Run(c.delay.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				src := leadSources()
				src.delay = c.delay
				var pages [][]testRow
				if c.delay < 150*time.Millisecond {
					pages = append(pages, []testRow{{id: 12, owner: 9, cursor: "9|12"}, {id: 13, owner: 9, cursor: "8|13"}})
				}
				pages = append(pages, []testRow{{id: 3, owner: 9, cursor: "7|3"}}, []testRow{{id: 10, owner: 9, cursor: "5|10"}})
				e, cache := page1Env(src, pages...)
				var observed []string
				e.deps.ObservePersonalLeadCompute = func(o string, took time.Duration) {
					observed = append(observed, o+" "+took.String())
				}
				start := time.Now()
				ans, err := servePage1(e, leadPage1Input(), false)
				if err != nil {
					t.Fatalf("Serve: %v", err)
				}
				if took := time.Since(start); c.delay > 150*time.Millisecond && took != 150*time.Millisecond {
					t.Fatalf("answered after %v, want at the 150ms budget", took)
				}
				if want := []string{c.outcome + " " + c.took.String()}; !reflect.DeepEqual(observed, want) {
					t.Fatalf("compute observed %v, want %v", observed, want)
				}
				if got := itemIDs(t, ans); !reflect.DeepEqual(got, c.items) {
					t.Fatalf("items %v, want %v", got, c.items)
				}
				if raw, _ := cache.String(leadKey); !reflect.DeepEqual(raw, c.cached) {
					t.Fatalf("cached %x, want %x", raw, c.cached)
				}
				if ttl := cache.Expiry(leadKey); ttl != c.ttl {
					t.Fatalf("cached for %v, want %v", ttl, c.ttl)
				}
			})
		})
	}
}

// A request that ends mid-compute is observed as canceled, timed to the end of the request.
func TestServePersonalLeadPage1CanceledObserved(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		src := leadSources()
		src.delay = 100 * time.Millisecond
		e, _ := page1Env(src, []testRow{{id: 3, owner: 9, cursor: "7|3"}})
		var observed []string
		e.deps.ObservePersonalLeadCompute = func(o string, took time.Duration) { observed = append(observed, o+" "+took.String()) }
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		if _, err := Serve(ctx, e.deps, Request{Input: leadPage1Input(), Viewer: &Viewer{ID: leadViewerID}, PersonalLeadFirstPage: true}); err == nil {
			t.Fatal("Serve answered a cancelled request")
		}
		if want := []string{"canceled 50ms"}; !reflect.DeepEqual(observed, want) {
			t.Fatalf("compute observed %v, want %v", observed, want)
		}
	})
}

// What hands page 1 back, before any page query and with nothing written: a stale or missing
// candidate list, a hidden-preferences miss, a failed read, an unreadable or undecodable per-viewer
// entry, and an unconfigured compute.
func TestServePersonalLeadPage1Fallbacks(t *testing.T) {
	for _, c := range []struct {
		name    string
		src     func() *fakeLeadSources
		val     []byte
		err     error
		reason  string
		outcome string // the compute's observed outcome; "" = no compute ran
	}{
		{"candidates", func() *fakeLeadSources {
			s := leadSources()
			s.candErr = fallback.New(ReasonPersonalLeadCandidates)
			return s
		}, nil, nil, ReasonPersonalLeadCandidates, "failed"},
		{"hidden miss", func() *fakeLeadSources {
			s := leadSources()
			s.hiddenErr = fallback.New(ReasonPersonalLeadHidden)
			return s
		}, nil, nil, ReasonPersonalLeadHidden, "failed"},
		{"stake error", func() *fakeLeadSources {
			s := leadSources()
			s.stakeErr = errors.New("pg: connection reset")
			return s
		}, nil, nil, ReasonPersonalLeadFailed, "failed"},
		{"entry read error", leadSources, nil, errors.New("redis: connection refused"), ReasonPersonalLeadReadFailed, ""},
		{"entry undecodable", leadSources, []byte{0xc1}, nil, ReasonPersonalLeadUndecodable, ""},
		{"entry fraction", leadSources, jspack.Pack([]any{7, 2.5}), nil, ReasonPersonalLeadUndecodable, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			e, cache := page1Env(c.src(), []testRow{{id: 3, owner: 9, cursor: "7|3"}})
			if c.val != nil {
				cache.SetString(leadKey, c.val)
			}
			cache.Err = c.err
			var observed []string
			e.deps.ObservePersonalLeadCompute = func(o string, _ time.Duration) { observed = append(observed, o) }
			_, err := servePage1(e, leadPage1Input(), false)
			if got := fallback.Reason(err); got != c.reason {
				t.Fatalf("reason %q (%v), want %q", got, err, c.reason)
			}
			if want := []string{c.outcome}; c.outcome == "" && len(observed) != 0 || c.outcome != "" && !reflect.DeepEqual(observed, want) {
				t.Fatalf("compute observed %v, want %q", observed, c.outcome)
			}
			if len(e.queries) != 0 {
				t.Fatalf("%d page queries before the fallback, want 0", len(e.queries))
			}
			cache.Err = nil
			if raw, ok := cache.String(leadKey); ok && !reflect.DeepEqual(raw, c.val) {
				t.Fatalf("entry rewritten to %x", raw)
			}
		})
	}
	e, _ := page1Env(leadSources(), []testRow{{id: 3, owner: 9, cursor: "7|3"}})
	e.deps.PersonalLeadPage1 = nil
	if _, err := servePage1(e, leadPage1Input(), false); fallback.Reason(err) != ReasonPersonalHotLead {
		t.Fatalf("unconfigured: %v, want %q", err, ReasonPersonalHotLead)
	}
}

// A shadow sample (noCompute) reads the entry Node cached and serves it, but hands a miss back
// rather than computing and writing a lead Node did not.
func TestServePersonalLeadPage1NoCompute(t *testing.T) {
	src := leadSources()
	e, cache := page1Env(src, []testRow{{id: 3, owner: 9, cursor: "7|3"}})
	if _, err := servePage1(e, leadPage1Input(), true); fallback.Reason(err) != ReasonPersonalHotLead {
		t.Fatalf("miss: %v, want %q", err, ReasonPersonalHotLead)
	}
	if n := src.callCount(); n != 0 || cache.Has(leadKey) {
		t.Fatalf("miss: %d compute reads, entry written %v; want 0, false", n, cache.Has(leadKey))
	}

	e, cache = page1Env(src,
		[]testRow{{id: 13, owner: 9, cursor: "8|13"}},
		[]testRow{{id: 3, owner: 9, cursor: "7|3"}},
		[]testRow{{id: 10, owner: 9, cursor: "5|10"}},
	)
	cache.SetString(leadKey, jspack.Pack([]any{13}))
	ans, err := servePage1(e, leadPage1Input(), true)
	if err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{13, 3, 10}) {
		t.Fatalf("hit: items %v, want [13 3 10]", got)
	}
}

// A resolved level of 0 is `!browsingLevel`: no lead, no read, no compute, the plain page.
func TestServePersonalLeadPage1LevelZero(t *testing.T) {
	src := leadSources()
	e, cache := page1Env(src, []testRow{{id: 3, owner: 9, cursor: "7|3"}}, []testRow{{id: 10, owner: 9, cursor: "5|10"}})
	in := leadPage1Input()
	lv := 32
	in.BrowsingLevel = &lv
	if _, err := servePage1(e, in, false); err != nil {
		t.Fatal(err)
	}
	if cache.Calls != 0 || src.callCount() != 0 {
		t.Fatalf("%d cache calls, %d compute reads at level 0, want 0 and 0", cache.Calls, src.callCount())
	}
}

// A later page with the page-1 mark (never set by the gate) falls back rather than reading as page 1.
func TestServePersonalLeadPage1MarkOnLaterPage(t *testing.T) {
	e, _ := page1Env(leadSources(), []testRow{{id: 12, owner: 9, cursor: "5|12"}})
	if _, err := servePage1(e, leadCursorInput(), false); fallback.Reason(err) != ReasonPersonalHotLead {
		t.Fatalf("%v, want %q", err, ReasonPersonalHotLead)
	}
}

// pickPersonalLead over a list that exercises every rule (viewer 100, level 3 = PG|PG13):
//
//	 1 u10 hot 50 v3000  staked at 2000         stake arm
//	 2 u10 hot 90 v1500  staked at 2000         version not newer: dropped (and not a creator pick)
//	 3 u11 hot 70 v5000  staked at 1000 nsfw 4  outside the level
//	 4 u12 hot 80 v5000  staked at 1000 and 6000: the latest touch wins, not newer
//	 5 u10 hot 60                               creator u10 (via stake), beaten by 6
//	 6 u10 hot 65                               creator pick for u10
//	 7 u13 hot null                             followed creator, hot 0
//	 8 u100 hot 99                              the viewer's own (also followed)
//	 9 u14 hot 95                               followed but hidden user
//	10 u13 hot 40                               hidden model
//	11 u15 hot 30       liked and muted         muted (u15 still a creator, via the like)
//	12 u15 hot 20                               creator pick for u15
//	13 u10 hot 50 v4000 staked at 3000          stake arm, before 1 (same hot, touched later)
//	14 u16 hot 10       muted only              muted; u16 is no creator
//	15 u16 hot 5                                u16 is no creator
//
// Stake arm [13, 1], creator arm [6, 12, 7]: [13 1 6 12 7]; with k 3, [13 1 6].
func TestPickPersonalLead(t *testing.T) {
	cands := []PersonalLeadCandidate{
		{ModelID: 1, UserID: 10, HotScore: 50, VersionPublishedMs: 3000, VersionNsfwLevel: 1},
		{ModelID: 2, UserID: 10, HotScore: 90, VersionPublishedMs: 1500, VersionNsfwLevel: 1},
		{ModelID: 3, UserID: 11, HotScore: 70, VersionPublishedMs: 5000, VersionNsfwLevel: 4},
		{ModelID: 4, UserID: 12, HotScore: 80, VersionPublishedMs: 5000, VersionNsfwLevel: 2},
		{ModelID: 5, UserID: 10, HotScore: 60, VersionNsfwLevel: 1},
		{ModelID: 6, UserID: 10, HotScore: 65, VersionNsfwLevel: 1},
		{ModelID: 7, UserID: 13, VersionNsfwLevel: 2},
		{ModelID: 8, UserID: 100, HotScore: 99, VersionNsfwLevel: 1},
		{ModelID: 9, UserID: 14, HotScore: 95, VersionNsfwLevel: 1},
		{ModelID: 10, UserID: 13, HotScore: 40, VersionNsfwLevel: 1},
		{ModelID: 11, UserID: 15, HotScore: 30, VersionNsfwLevel: 1},
		{ModelID: 12, UserID: 15, HotScore: 20, VersionNsfwLevel: 1},
		{ModelID: 13, UserID: 10, HotScore: 50, VersionPublishedMs: 4000, VersionNsfwLevel: 1},
		{ModelID: 14, UserID: 16, HotScore: 10, VersionNsfwLevel: 1},
		{ModelID: 15, UserID: 16, HotScore: 5, VersionNsfwLevel: 1},
	}
	stake := []PersonalLeadStake{
		{ModelID: 1, UserID: 10, TouchedMs: 2000},
		{ModelID: 2, UserID: 10, TouchedMs: 2000},
		{ModelID: 3, UserID: 11, TouchedMs: 1000},
		{ModelID: 4, UserID: 12, TouchedMs: 6000},
		{ModelID: 4, UserID: 12, TouchedMs: 1000},
		{ModelID: 11, UserID: 15, TouchedMs: 1000},
		{ModelID: 13, UserID: 10, TouchedMs: 3000},
		{ModelID: 11, UserID: 15, TouchedMs: 1000, Muted: true},
		{ModelID: 14, UserID: 16, TouchedMs: 1000, Muted: true},
	}
	hidden := PersonalLeadHidden{ModelIDs: []int{10}, UserIDs: []int{14}}
	// Every touch and follow within seconds of now, so each weight is just under 1 and Hot order holds.
	follows := []PersonalLeadFollow{{UserID: 13}, {UserID: 14}, {UserID: 100}}
	const now = 10_000
	if got := pickPersonalLead(100, 3, stake, follows, hidden, cands, now, 6); !reflect.DeepEqual(got, []int{13, 1, 6, 12, 7}) {
		t.Fatalf("k 6: %v, want [13 1 6 12 7]", got)
	}
	if got := pickPersonalLead(100, 3, stake, follows, hidden, cands, now, 3); !reflect.DeepEqual(got, []int{13, 1, 6}) {
		t.Fatalf("k 3: %v, want [13 1 6]", got)
	}
	if got := pickPersonalLead(100, 3, stake, follows, hidden, cands, now, 1); !reflect.DeepEqual(got, []int{13}) {
		t.Fatalf("k 1: %v, want [13]", got)
	}
	// Eight stake-arm models cap at k = 7 (PERSONAL_LEAD_K), creators never reached.
	var many []PersonalLeadCandidate
	var manyStake []PersonalLeadStake
	for id := 20; id <= 27; id++ {
		many = append(many, PersonalLeadCandidate{ModelID: id, UserID: 30, HotScore: float64(id), VersionPublishedMs: 2, VersionNsfwLevel: 1})
		manyStake = append(manyStake, PersonalLeadStake{ModelID: id, UserID: 30, TouchedMs: 1})
	}
	many = append(many, PersonalLeadCandidate{ModelID: 28, UserID: 30, HotScore: 99, VersionNsfwLevel: 1})
	if got := pickPersonalLead(100, 1, manyStake, nil, PersonalLeadHidden{}, many, now, personalLeadK); !reflect.DeepEqual(got, []int{27, 26, 25, 24, 23, 22, 21}) {
		t.Fatalf("capped: %v, want [27 26 25 24 23 22 21]", got)
	}
}

// candidateEntry is the candidate entry as Node writes it: msgpackr's `{ data, cachedAt }`, rows of
// listRecentlyVersionedModels with Dates as the timestamp extension.
func candidateEntry(cachedAt time.Time) []byte {
	return jspack.Pack(jspack.O(
		"data", []any{
			jspack.O("modelId", 13, "userId", 501, "hotScore", 5.5, "versionPublishedAt", time.UnixMilli(1700000000123).UTC(),
				"versionNsfwLevel", 1),
			jspack.O("modelId", 12, "userId", 502, "hotScore", nil, "versionPublishedAt", nil, "versionNsfwLevel", 2),
		},
		"cachedAt", float64(cachedAt.UnixMilli()),
	))
}

var wantCandidates = []PersonalLeadCandidate{
	{ModelID: 13, UserID: 501, HotScore: 5.5, VersionPublishedMs: 1700000000123, VersionNsfwLevel: 1},
	{ModelID: 12, UserID: 502, VersionNsfwLevel: 2},
}

// The candidate list: an entry written exactly 5 min ago is fresh (`> FRESH_MS` is stale) and is kept
// in process for 60 s, served without a read even after the entry is gone; past those 60 s it is read
// again, and the entry, now 6 min old, is stale. A missing or misshapen entry hands back too.
func TestPersonalLeadStoreCandidates(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const key = "ns:packed:caches:personal-hot-lead-candidates"
		cache := testkit.NewRedis()
		s := &PersonalLeadStore{Redis: cache, Prefix: "ns:"}
		ctx := context.Background()
		cache.SetString(key, candidateEntry(time.Now().Add(-5*time.Minute)))
		got, err := s.Candidates(ctx)
		if err != nil || !reflect.DeepEqual(got, wantCandidates) {
			t.Fatalf("fresh: %+v, %v; want %+v", got, err, wantCandidates)
		}
		cache.DelKey(key)
		time.Sleep(59 * time.Second)
		if got, err := s.Candidates(ctx); err != nil || !reflect.DeepEqual(got, wantCandidates) || cache.Calls != 1 {
			t.Fatalf("in-process copy at 59s: %+v, %v after %d reads", got, err, cache.Calls)
		}
		time.Sleep(time.Second)
		if _, err := s.Candidates(ctx); fallback.Reason(err) != ReasonPersonalLeadCandidates || cache.Calls != 2 {
			t.Fatalf("missing at 60s: %v after %d reads, want %q after 2", err, cache.Calls, ReasonPersonalLeadCandidates)
		}
		cache.SetString(key, candidateEntry(time.Now().Add(-5*time.Minute-time.Millisecond)))
		if _, err := s.Candidates(ctx); fallback.Reason(err) != ReasonPersonalLeadCandidates {
			t.Fatalf("stale by 1ms: %v, want %q", err, ReasonPersonalLeadCandidates)
		}
		for name, v := range map[string][]byte{
			"undecodable":   {0xc1},
			"no cachedAt":   jspack.Pack(jspack.O("data", []any{})),
			"string id":     jspack.Pack(jspack.O("data", []any{jspack.O("modelId", "13", "userId", 1, "versionNsfwLevel", 1)}, "cachedAt", float64(time.Now().UnixMilli()))),
			"data not list": jspack.Pack(jspack.O("data", 7, "cachedAt", float64(time.Now().UnixMilli()))),
		} {
			cache.SetString(key, v)
			if _, err := s.Candidates(ctx); fallback.Reason(err) != ReasonPersonalLeadCandidates {
				t.Fatalf("%s: %v, want %q", name, err, ReasonPersonalLeadCandidates)
			}
		}
	})
}

// hiddenHash is a viewer's hidden-preferences hash with all eight fields getAllHiddenForUser fills.
func hiddenHash() map[string]string {
	users := func(ids ...int) string {
		list := make([]any, len(ids))
		for i, id := range ids {
			list[i] = jspack.O("id", id, "username", "u"+string(rune('a'+i)))
		}
		return string(jspack.Pack(list))
	}
	empty := string(jspack.Pack([]any{}))
	return map[string]string{
		"hidden-tags-4": empty, "hidden-images-3": empty, "hidden-model3ds-1": empty, "hidden-images-implicit": empty,
		"hidden-models-3":    string(jspack.Pack([]any{7, 8})),
		"hidden-users-5":     users(21),
		"blocked-users-2":    users(22, 24),
		"blocked-by-users-2": users(23),
	}
}

// The hidden preferences: the hidden models, and the hidden, blocked and blocked-by users in that
// order; any absent or null field (Node fills it from the database), a failed read and a misshapen
// read field hand back.
func TestPersonalLeadStoreHidden(t *testing.T) {
	const key = "ns:packed:user:4101:hidden-prefs"
	ctx := context.Background()
	cache := testkit.NewRedis()
	cache.SetHash(key, hiddenHash())
	s := &PersonalLeadStore{Redis: cache, Prefix: "ns:"}
	got, err := s.Hidden(ctx, leadViewerID)
	want := PersonalLeadHidden{ModelIDs: []int{7, 8}, UserIDs: []int{21, 22, 24, 23}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v, %v; want %+v", got, err, want)
	}
	for _, f := range []string{"hidden-tags-4", "hidden-images-implicit", "hidden-models-3", "blocked-by-users-2"} {
		h := hiddenHash()
		delete(h, f)
		cache := testkit.NewRedis()
		cache.SetHash(key, h)
		if _, err := (&PersonalLeadStore{Redis: cache, Prefix: "ns:"}).Hidden(ctx, leadViewerID); fallback.Reason(err) != ReasonPersonalLeadHidden {
			t.Fatalf("without %s: %v, want %q", f, err, ReasonPersonalLeadHidden)
		}
	}
	for name, mut := range map[string]func(map[string]string){
		"null field":        func(h map[string]string) { h["hidden-images-3"] = string(jspack.Pack(nil)) },
		"models not a list": func(h map[string]string) { h["hidden-models-3"] = string(jspack.Pack(7)) },
		"user without id":   func(h map[string]string) { h["hidden-users-5"] = string(jspack.Pack([]any{jspack.O("username", "x")})) },
	} {
		h := hiddenHash()
		mut(h)
		cache := testkit.NewRedis()
		cache.SetHash(key, h)
		if _, err := (&PersonalLeadStore{Redis: cache, Prefix: "ns:"}).Hidden(ctx, leadViewerID); fallback.Reason(err) != ReasonPersonalLeadHidden {
			t.Fatalf("%s: %v, want %q", name, err, ReasonPersonalLeadHidden)
		}
	}
	cache.Err = errors.New("redis: connection refused")
	if _, err := s.Hidden(ctx, leadViewerID); fallback.Reason(err) != ReasonPersonalLeadHidden {
		t.Fatalf("read error: %v, want %q", err, ReasonPersonalLeadHidden)
	}
}

// listModelStake's four statements, as Kysely compiles them, each with its own arguments (the like
// filters and the 500 cap; Mute uncapped); likes first, then Favorite, Notify, Mute, only Mute muted,
// touchedAt as epoch milliseconds.
func TestPersonalLeadStoreStake(t *testing.T) {
	at := func(ms int64) time.Time { return time.UnixMilli(ms).UTC() }
	var mu sync.Mutex
	args := map[string][]any{}
	route := func(name, match string, rows ...[]any) testkit.Route {
		return testkit.Route{Match: match, SQLRows: func(sql string, a []any) (*testkit.Rows, error) {
			mu.Lock()
			defer mu.Unlock()
			if prev, dup := args[name]; dup {
				t.Errorf("%s read twice (%v)", name, prev)
			}
			args[name] = a
			return testkit.NewRows([]string{"modelId", "userId", "touchedAt"}, rows...), nil
		}}
	}
	db := &testkit.DB{Routes: []testkit.Route{
		route("likes", `"ResourceReview" as "rr"`, []any{int32(31), int32(41), at(1001)}),
		route("favorites", `"e"."type" = 'Favorite' limit $2`, []any{int32(32), int32(42), at(1002)}),
		route("notifies", `"e"."type" = 'Notify' order by "e"."createdAt" desc limit $2`, []any{int32(33), int32(43), at(1003)}),
		route("mutes", `"e"."type" = 'Mute'`, []any{int32(34), int32(44), at(1004)}),
	}}
	s := &PersonalLeadStore{DB: db}
	got, err := s.Stake(context.Background(), leadViewerID)
	if err != nil {
		t.Fatal(err)
	}
	want := []PersonalLeadStake{
		{ModelID: 31, UserID: 41, TouchedMs: 1001},
		{ModelID: 32, UserID: 42, TouchedMs: 1002},
		{ModelID: 33, UserID: 43, TouchedMs: 1003, Notify: true},
		{ModelID: 34, UserID: 44, TouchedMs: 1004, Muted: true},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v, want %+v", got, want)
	}
	wantArgs := map[string][]any{
		"likes": {4101, true, false, false, 500}, "favorites": {4101, 500}, "notifies": {4101, 500}, "mutes": {4101},
	}
	if !reflect.DeepEqual(args, wantArgs) {
		t.Fatalf("args %v, want %v", args, wantArgs)
	}
	if sqlLeadLikes != `select "rr"."modelId", "m"."userId", "rr"."createdAt" as "touchedAt" from "ResourceReview" as "rr" inner join "Model" as "m" on "m"."id" = "rr"."modelId" where "rr"."userId" = $1 and "rr"."recommended" = $2 and "rr"."exclude" = $3 and "rr"."tosViolation" = $4 limit $5` {
		t.Fatalf("likes statement %q", sqlLeadLikes)
	}
	if sqlLeadMutes != `select "e"."modelId", "m"."userId", "e"."createdAt" as "touchedAt" from "ModelEngagement" as "e" inner join "Model" as "m" on "m"."id" = "e"."modelId" where "e"."userId" = $1 and "e"."type" = 'Mute'` {
		t.Fatalf("mutes statement %q", sqlLeadMutes)
	}
}

// The constants, pinned to Node's PERSONAL_LEAD_* values.
func TestPersonalLeadConstants(t *testing.T) {
	if personalLeadK != 7 || personalLeadStakeLimit != 500 || personalLeadBudget != 150*time.Millisecond ||
		personalLeadTTL != 3600*time.Second || personalLeadTimeoutTTL != 60*time.Second ||
		personalLeadCandidatesFresh != 300*time.Second || personalLeadCandidatesL1 != 60*time.Second {
		t.Fatal("a PERSONAL_LEAD_* constant moved")
	}
	if PersonalLeadCandidatesKey != "packed:caches:personal-hot-lead-candidates" {
		t.Fatalf("candidates key %q", PersonalLeadCandidatesKey)
	}
}
