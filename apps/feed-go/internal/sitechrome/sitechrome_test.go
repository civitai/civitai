package sitechrome

import (
	"context"
	"errors"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

const nowMS = int64(1_798_038_000_000) // 2026-12-23T15:00:00Z

func packed(t *testing.T, v any) []byte {
	t.Helper()
	b, err := msgpack.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func reason(err error) string {
	var fe *fallback.Error
	if errors.As(err, &fe) {
		return fe.Reason
	}
	return ""
}

// The keys are the app's (REDIS_KEYS.LIVE_NOW, REDIS_KEYS.SITE_STATUS), read under the prefix.
func TestKeys(t *testing.T) {
	if LiveNowKey != "live-now" || SiteStatusKey != "site-status" || SiteStatusStaleMS != 600_000 {
		t.Fatalf("keys %q %q, stale %d", LiveNowKey, SiteStatusKey, SiteStatusStaleMS)
	}
	rdb := testkit.NewRedis()
	rdb.SetString("preview:live-now", []byte("true"))
	rdb.SetString("live-now", []byte("false"))
	d := &Deps{Redis: rdb, Prefix: "preview:"}
	if v, err := LiveNow(context.Background(), d); err != nil || !v {
		t.Fatalf("prefixed live-now = %v, %v; want true (the prefixed key)", v, err)
	}
}

// getLiveNow is `=== 'true'`: only that exact string is true; a missing key is false.
func TestLiveNow(t *testing.T) {
	for _, c := range []struct {
		val  *string
		want bool
	}{
		{ptr("true"), true}, {ptr("false"), false}, {ptr("TRUE"), false}, {ptr(" true"), false}, {ptr(""), false}, {nil, false},
	} {
		rdb := testkit.NewRedis()
		if c.val != nil {
			rdb.SetString(LiveNowKey, []byte(*c.val))
		}
		got, err := LiveNow(context.Background(), &Deps{Redis: rdb})
		if err != nil || got != c.want {
			t.Errorf("%v: %v, %v; want %v", c.val, got, err, c.want)
		}
	}
	rdb := testkit.NewRedis()
	rdb.Err = errors.New("down")
	if _, err := LiveNow(context.Background(), &Deps{Redis: rdb}); reason(err) != ReasonLiveNowRead {
		t.Errorf("a failed read: %v, want %s", err, ReasonLiveNowRead)
	}
}

func ptr(s string) *string { return &s }

// currentDot over each value shape the writer writes, and each it does not (handed back).
func TestCurrentDot(t *testing.T) {
	fresh := float64(nowMS - 1000)
	cases := []struct {
		name   string
		value  any
		want   any
		reason string // "" = answered
	}{
		{"red, fresh", map[string]any{"dot": "red", "checkedAt": fresh}, "red", ""},
		{"yellow, fresh, int stamp", map[string]any{"dot": "yellow", "checkedAt": nowMS - 1000}, "yellow", ""},
		{"yellow, uint stamp", map[string]any{"dot": "yellow", "checkedAt": uint64(nowMS - 1000)}, "yellow", ""},
		{"null dot", map[string]any{"dot": nil, "checkedAt": fresh}, nil, ""},
		{"at the edge", map[string]any{"dot": "red", "checkedAt": nowMS - SiteStatusStaleMS}, "red", ""},
		{"a millisecond past", map[string]any{"dot": "red", "checkedAt": nowMS - SiteStatusStaleMS - 1}, nil, ""},
		{"a stamp in the future", map[string]any{"dot": "red", "checkedAt": nowMS + 60_000}, "red", ""},
		{"an unknown dot, stale: checked before staleness", map[string]any{"dot": "green", "checkedAt": 0}, nil, ReasonSiteStatusValue},
		{"no dot", map[string]any{"checkedAt": fresh}, nil, ReasonSiteStatusValue},
		{"an unknown dot", map[string]any{"dot": "green", "checkedAt": fresh}, nil, ReasonSiteStatusValue},
		{"a dot that is a number", map[string]any{"dot": 1, "checkedAt": fresh}, nil, ReasonSiteStatusValue},
		{"no checkedAt", map[string]any{"dot": "red"}, nil, ReasonSiteStatusValue},
		{"a string checkedAt", map[string]any{"dot": "red", "checkedAt": "1798037999000"}, nil, ReasonSiteStatusValue},
		{"a NaN checkedAt", map[string]any{"dot": "red", "checkedAt": math.NaN()}, nil, ReasonSiteStatusValue},
		{"an infinite checkedAt", map[string]any{"dot": "red", "checkedAt": math.Inf(-1)}, nil, ReasonSiteStatusValue},
		{"not a map", []any{"red"}, nil, ReasonSiteStatusValue},
		{"a bare null", nil, nil, ReasonSiteStatusValue},
	}
	for _, c := range cases {
		got, err := CurrentDot(packed(t, c.value), nowMS)
		if c.reason != "" {
			if reason(err) != c.reason {
				t.Errorf("%s: %v, %v; want handed back %s", c.name, got, err, c.reason)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Errorf("%s: %v, %v; want %v", c.name, got, err, c.want)
		}
	}
	if _, err := CurrentDot([]byte{0xc1}, nowMS); reason(err) != ReasonSiteStatusValue {
		t.Errorf("not msgpack: %v, want %s", err, ReasonSiteStatusValue)
	}
}

// SiteStatus: a missing key is `{ dot: null }`; a failed read is handed back; the answer is `{ dot }`.
func TestSiteStatus(t *testing.T) {
	rdb := testkit.NewRedis()
	got, err := SiteStatus(context.Background(), &Deps{Redis: rdb}, nowMS)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := superjson.Serialize(got); string(b) != `{"json":{"dot":null}}` {
		t.Errorf("missing key: %s", b)
	}
	rdb.SetString(SiteStatusKey, packed(t, map[string]any{"dot": "yellow", "checkedAt": nowMS}))
	got, err = SiteStatus(context.Background(), &Deps{Redis: rdb}, nowMS)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := superjson.Serialize(got); string(b) != `{"json":{"dot":"yellow"}}` {
		t.Errorf("yellow: %s", b)
	}
	if rdb.Calls != 2 {
		t.Errorf("%d round trips, want one per call", rdb.Calls)
	}
	rdb.Err = errors.New("down")
	if _, err := SiteStatus(context.Background(), &Deps{Redis: rdb}, nowMS); reason(err) != ReasonSiteStatusRead {
		t.Errorf("a failed read: %v, want %s", err, ReasonSiteStatusRead)
	}
}

// Reasons is every reason the package returns.
func TestReasons(t *testing.T) {
	if len(Reasons) != 5 {
		t.Errorf("Reasons %v", Reasons)
	}
}

// LatestBug: the domain list ([all] with none, else [all, domain]), the instant in UTC, the row's
// milliseconds (0 without a row), the memo per domain for LatestBugTTL, and a failure neither answered
// nor memoized.
func TestLatestBug(t *testing.T) {
	defer clock.Reset()
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.FixedZone("x", 3600))
	clock.Freeze(now)
	at := time.Date(2026, 12, 22, 9, 0, 0, 5_000_000, time.UTC)
	var calls []string
	fail := false
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		if sql != LatestBugSQL {
			t.Errorf("statement %q", sql)
		}
		if fail {
			return nil, errors.New("down")
		}
		if ts, _ := args[0].(time.Time); ts.Location() != time.UTC || !ts.Equal(now) {
			t.Errorf("instant %v, want now in UTC", args[0])
		}
		doms, _ := args[1].([]string)
		calls = append(calls, strings.Join(doms, ","))
		rows := testkit.NewRows([]string{"updatedAt"})
		if len(doms) == 2 && doms[1] == "red" {
			rows.Data = append(rows.Data, []any{at})
		}
		return rows, nil
	}}}}
	d := &BugDeps{Replica: db, ReadTimeout: time.Minute}
	ctx := context.Background()
	if v, err := LatestBug(ctx, d, "red", now); err != nil || v != at.UnixMilli() {
		t.Fatalf("red: %v, %v", v, err)
	}
	if v, err := LatestBug(ctx, d, "", now); err != nil || v != 0 {
		t.Fatalf("none: %v, %v", v, err)
	}
	clock.Freeze(now.Add(LatestBugTTL - time.Millisecond))
	if v, _ := LatestBug(ctx, d, "red", now); v != at.UnixMilli() {
		t.Errorf("memoized red: %v", v)
	}
	if got := strings.Join(calls, " | "); got != "all,red | all" {
		t.Errorf("statements %q, want one per domain inside the TTL", got)
	}
	fail = true
	if _, err := LatestBug(ctx, d, "blue", now); reason(err) != ReasonBugLatestRead {
		t.Errorf("failed read: %v", err)
	}
	if _, ok := d.memo["blue"]; ok {
		t.Error("a failure was memoized")
	}
	clock.Freeze(now.Add(LatestBugTTL))
	if _, err := LatestBug(ctx, d, "red", now); reason(err) != ReasonBugLatestRead {
		t.Errorf("past the TTL the memo must not answer: %v", err)
	}
}

// gatedDB answers LatestBugSQL with value once release is closed, counting statements; entered is
// signalled (non-blocking) each time a statement starts.
type gatedDB struct {
	release chan struct{}
	entered chan struct{}
	value   time.Time
	fail    bool
	count   atomic.Int64
}

func newGatedDB(v time.Time) *gatedDB {
	return &gatedDB{release: make(chan struct{}), entered: make(chan struct{}, 1024), value: v}
}

// db is the replica: a statement blocks until release, or fails with its context's error if that ends
// first (as pgx does), then answers value.
func (g *gatedDB) db() Querier { return gatedQuerier{g} }

type gatedQuerier struct{ g *gatedDB }

func (q gatedQuerier) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	g := q.g
	g.count.Add(1)
	g.entered <- struct{}{}
	select {
	case <-g.release:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if g.fail {
		return nil, errors.New("down")
	}
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		rows := testkit.NewRows([]string{"updatedAt"})
		rows.Data = append(rows.Data, []any{g.value})
		return rows, nil
	}}}}
	return db.Query(ctx, sql, args...)
}

// On an expired (here: empty) memo, N concurrent callers for one domain send ONE statement and all get
// its answer (single-flight, as createTtlMemo's `inflight`); a second domain is its own flight.
func TestLatestBugSingleFlight(t *testing.T) {
	defer clock.Reset()
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	clock.Freeze(now)
	at := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)
	g := newGatedDB(at)
	d := &BugDeps{Replica: g.db(), ReadTimeout: time.Minute}
	const n = 64
	var wg sync.WaitGroup
	results := make([]int64, n)
	errs := make([]error, n)
	start := func(i int, domain string) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = LatestBug(context.Background(), d, domain, now)
		}()
	}
	start(0, "red")
	<-g.entered // the first caller's statement is in flight
	for i := 1; i < n; i++ {
		start(i, "red")
	}
	waitFor(t, func() bool { return hasFlight(d, "red") }, "a read for red to be in flight")
	time.Sleep(50 * time.Millisecond) // let the other callers reach the flight
	close(g.release)
	wg.Wait()
	if c := g.count.Load(); c != 1 {
		t.Fatalf("%d statements for %d concurrent callers, want 1", c, n)
	}
	for i := 0; i < n; i++ {
		if errs[i] != nil || results[i] != at.UnixMilli() {
			t.Fatalf("caller %d: %v, %v", i, results[i], errs[i])
		}
	}
	// Positive control: another domain is not served by red's memo or flight.
	g2 := newGatedDB(at)
	close(g2.release)
	d.Replica = g2.db()
	if _, err := LatestBug(context.Background(), d, "blue", now); err != nil || g2.count.Load() != 1 {
		t.Fatalf("blue: %v, %d statements; want its own one", err, g2.count.Load())
	}
}

// hasFlight reports whether a read for domain is in flight.
func hasFlight(d *BugDeps, domain string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	_, ok := d.flights[domain]
	return ok
}

func waitFor(t *testing.T, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

// A failed shared read is every waiting caller's failure and is not memoized: the next caller reads
// again. A waiting caller whose own context ends returns at once; the flight goes on for the others.
func TestLatestBugSharedFailureAndCancel(t *testing.T) {
	defer clock.Reset()
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	clock.Freeze(now)
	g := newGatedDB(now)
	g.fail = true
	d := &BugDeps{Replica: g.db(), ReadTimeout: time.Minute}
	var wg sync.WaitGroup
	errs := make([]error, 8)
	for i := range errs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = LatestBug(context.Background(), d, "", now)
		}(i)
		if i == 0 {
			<-g.entered
		}
	}
	// A canceled waiter returns without waiting for the flight.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := LatestBug(ctx, d, "", now); reason(err) != ReasonBugLatestRead || !strings.Contains(err.Error(), "context canceled") {
		t.Errorf("canceled waiter: %v", err)
	}
	time.Sleep(20 * time.Millisecond)
	close(g.release)
	wg.Wait()
	for i, err := range errs {
		if reason(err) != ReasonBugLatestRead {
			t.Errorf("caller %d: %v, want the shared failure", i, err)
		}
	}
	if g.count.Load() != 1 {
		t.Errorf("%d statements, want 1 shared", g.count.Load())
	}
	g.fail = false
	if _, err := LatestBug(context.Background(), d, "", now); err != nil || g.count.Load() != 2 {
		t.Errorf("after a failure: %v, %d statements; want a fresh read", err, g.count.Load())
	}
}

// The caller that started the shared read leaving does not fail the others: the read runs detached
// from its context, so it completes, every sharer gets its answer and it is memoized. The leaving caller
// itself returns its own context's error at once.
func TestLatestBugLeaderCancelDoesNotFailSharers(t *testing.T) {
	defer clock.Reset()
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	clock.Freeze(now)
	at := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)
	g := newGatedDB(at)
	d := &BugDeps{Replica: g.db(), ReadTimeout: time.Minute}
	leaderCtx, cancelLeader := context.WithCancel(context.Background())
	leaderErr := make(chan error, 1)
	go func() {
		_, err := LatestBug(leaderCtx, d, "red", now)
		leaderErr <- err
	}()
	<-g.entered // the leader's read is in flight
	const sharers = 8
	var wg sync.WaitGroup
	results := make([]int64, sharers)
	errs := make([]error, sharers)
	for i := 0; i < sharers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = LatestBug(context.Background(), d, "red", now)
		}(i)
	}
	time.Sleep(50 * time.Millisecond) // the sharers reach the flight
	cancelLeader()
	if err := <-leaderErr; reason(err) != ReasonBugLatestRead || !strings.Contains(err.Error(), "context canceled") {
		t.Errorf("the leaving caller: %v, want its own context error", err)
	}
	close(g.release)
	wg.Wait()
	for i := range errs {
		if errs[i] != nil || results[i] != at.UnixMilli() {
			t.Errorf("sharer %d: %v, %v; want the shared answer", i, results[i], errs[i])
		}
	}
	if g.count.Load() != 1 {
		t.Errorf("%d statements, want 1", g.count.Load())
	}
	if v, err := LatestBug(context.Background(), d, "red", now); err != nil || v != at.UnixMilli() || g.count.Load() != 1 {
		t.Errorf("after: %v, %v, %d statements; want the memoized answer", v, err, g.count.Load())
	}
}

// The shared read is bounded by ReadTimeout (it has no caller's deadline), and a BugDeps without one
// is unconfigured rather than unbounded.
func TestLatestBugReadTimeout(t *testing.T) {
	defer clock.Reset()
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	clock.Freeze(now)
	var seen time.Duration
	db := &testkit.DB{Routes: []testkit.Route{{Match: "", SQLRows: func(string, []any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"updatedAt"}), nil
	}}}}
	d := &BugDeps{Replica: deadlineQuerier{db, &seen}, ReadTimeout: 1500 * time.Millisecond}
	ctx, cancel := context.WithTimeout(context.Background(), time.Hour)
	defer cancel()
	if _, err := LatestBug(ctx, d, "", now); err != nil {
		t.Fatal(err)
	}
	if seen <= 0 || seen > 1500*time.Millisecond {
		t.Errorf("the read's deadline was %v away, want at most ReadTimeout (not the caller's hour)", seen)
	}
	if _, err := LatestBug(context.Background(), &BugDeps{Replica: db}, "", now); reason(err) != ReasonBugLatestUnconfigured {
		t.Errorf("no ReadTimeout: %v", err)
	}
}

// deadlineQuerier records how far away the read's context deadline is.
type deadlineQuerier struct {
	q    Querier
	seen *time.Duration
}

func (d deadlineQuerier) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	if dl, ok := ctx.Deadline(); ok {
		*d.seen = time.Until(dl)
	}
	return d.q.Query(ctx, sql, args...)
}

// The memo lasts LatestBugTTL from when the read FINISHED (createTtlMemo's `now() + ttlMs` after the
// fetch), not from when it started.
func TestLatestBugTTLFromCompletion(t *testing.T) {
	defer clock.Reset()
	t0 := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	clock.Freeze(t0)
	g := newGatedDB(t0)
	d := &BugDeps{Replica: g.db(), ReadTimeout: time.Minute}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = LatestBug(context.Background(), d, "red", t0)
	}()
	<-g.entered
	clock.Freeze(t0.Add(30 * time.Second)) // the read takes 30 s
	close(g.release)
	<-done
	clock.Freeze(t0.Add(80 * time.Second)) // 80 s after the start, 50 s after the finish
	if _, err := LatestBug(context.Background(), d, "red", t0); err != nil || g.count.Load() != 1 {
		t.Errorf("50 s after the read finished: %v, %d statements; want the memo", err, g.count.Load())
	}
	clock.Freeze(t0.Add(90 * time.Second))
	if _, err := LatestBug(context.Background(), d, "red", t0); err != nil || g.count.Load() != 2 {
		t.Errorf("60 s after the read finished: %v, %d statements; want a fresh read", err, g.count.Load())
	}
}

// INVARIANT GUARD: an older read never overwrites a newer entry. Single-flight keeps two reads of one
// domain from overlapping through LatestBug, so the overlap is built by hand: read A starts, its flight
// is dropped, read B starts and finishes (writes), then A finishes with an older value.
func TestLatestBugOlderReadNeverOverwrites(t *testing.T) {
	defer clock.Reset()
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	clock.Freeze(now)
	older := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	newer := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	ga := newGatedDB(older)
	d := &BugDeps{Replica: ga.db(), ReadTimeout: time.Minute}
	aDone := make(chan struct{})
	go func() {
		defer close(aDone)
		_, _ = LatestBug(context.Background(), d, "red", now)
	}()
	<-ga.entered
	d.mu.Lock()
	delete(d.flights, "red") // the overlap single-flight prevents
	d.mu.Unlock()
	gb := newGatedDB(newer)
	close(gb.release)
	d.Replica = gb.db()
	if v, err := LatestBug(context.Background(), d, "red", now); err != nil || v != newer.UnixMilli() {
		t.Fatalf("read B: %v, %v", v, err)
	}
	close(ga.release)
	<-aDone
	d.mu.Lock()
	got := d.memo["red"].v
	d.mu.Unlock()
	if got != newer.UnixMilli() {
		t.Errorf("memo %d after the older read finished, want the newer %d", got, newer.UnixMilli())
	}
}
