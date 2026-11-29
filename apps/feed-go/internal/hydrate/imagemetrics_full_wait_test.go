package hydrate

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// fullWaitRig is coldSources with the full wait's gate (one slot) and a fake clock shared by the
// lock-wait timer and the budget clock: each delay advances it at once and is recorded. At fillAt
// (fake time since the lookup began; 0 = never) image 33's hash lands, as another process's populate
// would fill it. Image 33's populate lock is held by another process; 31 is cached (Like 3) and 32
// is computed from ClickHouse (Like 4).
type fullWaitRig struct {
	s        *Sources
	r        *testkit.Redis
	f        *fakeCH
	delays   []time.Duration
	outcomes []string
	observed map[string]int
	mu       sync.Mutex
}

func newFullWaitRig(t *testing.T, fillAt time.Duration) *fullWaitRig {
	t.Helper()
	s, r, f := coldSources(false)
	r.SetString(metricLockKey(33), []byte("1"))
	g := &fullWaitRig{s: s, r: r, f: f, observed: map[string]int{}}
	s.Compute.MetricsTimeout = 2 * time.Second
	gate := NewMetricsFullWait(1)
	gate.Observe = func(o string) { g.outcomes = append(g.outcomes, o) }
	s.Compute.MetricsFullWait = gate
	s.Compute.Observe = func(cache, result string, n int) {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.observed[cache+"/"+result] += n
	}
	t0 := time.Date(2026, 11, 29, 0, 0, 0, 0, time.UTC)
	var now time.Duration
	s.Compute.waitClock = func() time.Time { return t0.Add(now) }
	s.Compute.waitSleep = func(ctx context.Context, d time.Duration) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		g.delays = append(g.delays, d)
		now += d
		if fillAt > 0 && now >= fillAt {
			r.SetHash(metricHashKey(33), map[string]string{"Heart": "8", "_populatedAt": "1"})
		}
		return nil
	}
	return g
}

// statsUnknownWant is toImageV2Stats(undefined): every count 0, statsUnknown true, in Node's key order.
var statsUnknownWant = superjson.Object{
	{Key: "likeCountAllTime", Val: int64(0)},
	{Key: "laughCountAllTime", Val: int64(0)},
	{Key: "heartCountAllTime", Val: int64(0)},
	{Key: "cryCountAllTime", Val: int64(0)},
	{Key: "commentCountAllTime", Val: int64(0)},
	{Key: "collectedCountAllTime", Val: int64(0)},
	{Key: "tippedAmountCountAllTime", Val: int64(0)},
	{Key: "dislikeCountAllTime", Val: int64(0)},
	{Key: "viewCountAllTime", Val: int64(0)},
	{Key: "statsUnknown", Val: true},
}

// With the full wait on, a page whose miss is held by another process past the lock-wait bound is
// not handed back: the wait goes on to Node's 3 s budget (from the lookup's start), one read every
// 100 ms, and the image whose hash never landed is answered with no entry, which renders
// statsUnknown true, as Node's getCachedImageMetricsObject answers it after its timeout. The cached
// image and the one this lookup computed keep their counts.
//
// Fails on the pre-change code: the page fell back `metrics-miss-failed` after the 500 ms wait (no
// MetricsFullWait, no answer). Fails on: the budget taken from the lock wait's start (35 delays), the
// poll interval changed, the unresolved id given an empty entry (statsUnknown false), the computed
// id dropped, the outcome or the miss counts miscounted.
func TestMetricsFullWaitAnswersStatsUnknownAtNodeBudget(t *testing.T) {
	g := newFullWaitRig(t, 0)
	got, err := g.s.ImageMetrics(WithMetricsFullWait(context.Background()), []int{31, 32, 33})
	if err != nil {
		t.Fatalf("full wait: %v, want an answer", err)
	}
	if want := map[int]Metrics{31: {"Like": 3}, 32: {"Like": 4}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v (33 absent: statsUnknown)", got, want)
	}
	if want := slices.Repeat([]time.Duration{100 * time.Millisecond}, 30); !reflect.DeepEqual(g.delays, want) {
		t.Fatalf("delays %v (%d, total %v), want 30 × 100 ms = 3 s: 5 of the lock wait, 25 to Node's budget",
			g.delays, len(g.delays), sumDurations(g.delays))
	}
	if !reflect.DeepEqual(g.outcomes, []string{"unknown"}) {
		t.Fatalf("outcomes %v, want [unknown]", g.outcomes)
	}
	if want := map[string]int{"metrics/computed": 1, "metrics/error": 1}; !reflect.DeepEqual(g.observed, want) {
		t.Fatalf("observed %v, want %v", g.observed, want)
	}
	m, ok := got[33]
	if s := Stats(m, ok); !reflect.DeepEqual(s, statsUnknownWant) {
		t.Fatalf("stats of 33 = %v, want %v", s, statsUnknownWant)
	}
}

// A hash that lands inside Node's budget is taken at the next read and the page has its counts:
// Node's fetch resolves with them before its timeout. Here it lands at 1.2 s: five reads of the lock
// wait, then seven more (600 … 1200 ms).
//
// Fails on the pre-change code (fallback after 500 ms) and on a wait that does not stop once every
// hash landed (30 delays).
func TestMetricsFullWaitTakesAHashThatLands(t *testing.T) {
	g := newFullWaitRig(t, 1200*time.Millisecond)
	got, err := g.s.ImageMetrics(WithMetricsFullWait(context.Background()), []int{31, 32, 33})
	if err != nil {
		t.Fatalf("full wait: %v", err)
	}
	if want := map[int]Metrics{31: {"Like": 3}, 32: {"Like": 4}, 33: {"Heart": 8}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if len(g.delays) != 12 || sumDurations(g.delays) != 1200*time.Millisecond {
		t.Fatalf("delays %v, want 12 × 100 ms", g.delays)
	}
	if !reflect.DeepEqual(g.outcomes, []string{"filled"}) {
		t.Fatalf("outcomes %v, want [filled]", g.outcomes)
	}
	if want := map[string]int{"metrics/computed": 2}; !reflect.DeepEqual(g.observed, want) {
		t.Fatalf("observed %v, want %v", g.observed, want)
	}
}

// With Node's budget already spent when the lock wait runs out (here the budget clock reads 5 s past
// the lookup's start), the full wait reads the pending hashes once, at once, as Node's cache read at
// its deadline, and answers from that read.
//
// Fails on: no read when the budget is spent (a hash that landed is missed), or a sleep before it.
func TestMetricsFullWaitBudgetSpentReadsOnce(t *testing.T) {
	g := newFullWaitRig(t, 0)
	t0 := time.Date(2026, 11, 29, 0, 0, 0, 0, time.UTC)
	calls := 0
	g.s.Compute.waitClock = func() time.Time {
		calls++
		if calls == 1 {
			return t0
		}
		// The full wait asks the budget clock once, after the lock wait ran out: the hash lands now,
		// between the lock wait's last read and the full wait's one read.
		g.r.SetHash(metricHashKey(33), map[string]string{"Cry": "2"})
		return t0.Add(5 * time.Second)
	}
	got, err := g.s.ImageMetrics(WithMetricsFullWait(context.Background()), []int{33})
	if err != nil {
		t.Fatalf("full wait: %v", err)
	}
	if want := map[int]Metrics{33: {"Cry": 2}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v (the one read at the spent budget)", got, want)
	}
	if len(g.delays) != 5 {
		t.Fatalf("delays %v, want only the lock wait's 5", g.delays)
	}
}

// Every gate slot taken: the page falls back as before, under its own reason, without a further wait.
//
// Fails on: the bound not applied (the page waits and answers), or the busy wait given the generic
// reason.
func TestMetricsFullWaitBusyFallsBack(t *testing.T) {
	g := newFullWaitRig(t, 0)
	release, ok := g.s.Compute.MetricsFullWait.acquire()
	if !ok {
		t.Fatal("the one slot was not free")
	}
	defer release()
	_, err := g.s.ImageMetrics(WithMetricsFullWait(context.Background()), []int{33})
	if fallback.Reason(err) != "metrics-full-wait-busy" {
		t.Fatalf("all slots held: %v (reason %q), want metrics-full-wait-busy", err, fallback.Reason(err))
	}
	if len(g.delays) != 5 {
		t.Fatalf("delays %v, want only the lock wait's 5", g.delays)
	}
	if !reflect.DeepEqual(g.outcomes, []string{"busy"}) {
		t.Fatalf("outcomes %v, want [busy]", g.outcomes)
	}
	if want := map[string]int{"metrics/error": 1}; !reflect.DeepEqual(g.observed, want) {
		t.Fatalf("observed %v, want %v", g.observed, want)
	}
}

// A re-read that fails, or the request ending, during the full wait falls back `metrics-miss-failed`
// (outcome failed), never a partial answer.
//
// Fails on: a failed read taken as "absent" (the page answered statsUnknown), or the error dropped.
func TestMetricsFullWaitFailureFallsBack(t *testing.T) {
	t.Run("read error", func(t *testing.T) {
		g := newFullWaitRig(t, 0)
		sleep := g.s.Compute.waitSleep
		g.s.Compute.waitSleep = func(ctx context.Context, d time.Duration) error {
			if len(g.delays) == 7 {
				g.r.Err = errors.New("redis down")
			}
			return sleep(ctx, d)
		}
		_, err := g.s.ImageMetrics(WithMetricsFullWait(context.Background()), []int{33})
		if fallback.Reason(err) != "metrics-miss-failed" {
			t.Fatalf("failed re-read: %v (reason %q), want metrics-miss-failed", err, fallback.Reason(err))
		}
		if !reflect.DeepEqual(g.outcomes, []string{"failed"}) {
			t.Fatalf("outcomes %v, want [failed]", g.outcomes)
		}
	})
	t.Run("request ended", func(t *testing.T) {
		g := newFullWaitRig(t, 0)
		ctx, cancel := context.WithCancel(WithMetricsFullWait(context.Background()))
		defer cancel()
		sleep := g.s.Compute.waitSleep
		g.s.Compute.waitSleep = func(c context.Context, d time.Duration) error {
			if len(g.delays) == 9 {
				cancel()
			}
			return sleep(c, d)
		}
		_, err := g.s.ImageMetrics(ctx, []int{33})
		var fe *fallback.Error
		if !errors.As(err, &fe) || fe.Reason != "metrics-miss-failed" || fe.Detail != context.Canceled.Error() {
			t.Fatalf("request ended: %v, want metrics-miss-failed with detail %q", err, context.Canceled.Error())
		}
		if !reflect.DeepEqual(g.outcomes, []string{"failed"}) {
			t.Fatalf("outcomes %v, want [failed]", g.outcomes)
		}
	})
}

// Without the gate, or on a request not marked WithMetricsFullWait (the shadow, the probe, any other
// route), the exhausted wait is the `metrics-miss-failed` fallback after the 500 ms lock wait, as
// before the switch.
//
// Fails on: the full wait run without the mark or without the gate.
func TestMetricsFullWaitOffIsTheFallback(t *testing.T) {
	for name, c := range map[string]struct {
		gate bool
		mark bool
	}{
		"no gate":    {gate: false, mark: true},
		"not marked": {gate: true, mark: false},
	} {
		g := newFullWaitRig(t, 0)
		if !c.gate {
			g.s.Compute.MetricsFullWait = nil
		}
		ctx := context.Background()
		if c.mark {
			ctx = WithMetricsFullWait(ctx)
		}
		_, err := g.s.ImageMetrics(ctx, []int{31, 33})
		var fe *fallback.Error
		if !errors.As(err, &fe) || fe.Reason != "metrics-miss-failed" || fe.Detail != errMetricsWaitExhausted.Error() {
			t.Fatalf("%s: %v, want the metrics-miss-failed fallback of the exhausted wait", name, err)
		}
		if len(g.delays) != 5 || len(g.outcomes) != 0 {
			t.Fatalf("%s: delays %v outcomes %v, want the lock wait's 5 and no full wait", name, g.delays, g.outcomes)
		}
	}
}

// withKept adds the answers a caller took from recent to an exhausted wait's, keeping its pending
// ids; any other error, or nothing kept, passes through unchanged.
func TestWithKept(t *testing.T) {
	we := &metricsWaitExhaustedError{got: map[int]jspack.Obj{1: {{K: "Like", V: 1}}}, pending: []int{2}}
	err := withKept(we, map[int]jspack.Obj{3: {{K: "Heart", V: 3}}})
	var got *metricsWaitExhaustedError
	if !errors.As(err, &got) || !errors.Is(err, errMetricsWaitExhausted) {
		t.Fatalf("withKept: %v, want an exhausted wait", err)
	}
	if want := map[int]jspack.Obj{1: {{K: "Like", V: 1}}, 3: {{K: "Heart", V: 3}}}; !reflect.DeepEqual(got.got, want) {
		t.Fatalf("got %v, want %v", got.got, want)
	}
	if !reflect.DeepEqual(got.pending, []int{2}) || len(we.got) != 1 {
		t.Fatalf("pending %v (want [2]); the shared error mutated: %v", got.pending, we.got)
	}
	if e := withKept(we, nil); !errors.Is(e, we) {
		t.Fatalf("nothing kept: %v, want the same error", e)
	}
	other := errors.New("x")
	if e := withKept(other, map[int]jspack.Obj{3: {}}); !errors.Is(e, other) {
		t.Fatalf("another error: %v, want it unchanged", e)
	}
}

// The gate's slot count: n when positive, else DefaultMetricsFullWaitMax (4).
func TestNewMetricsFullWait(t *testing.T) {
	for n, want := range map[int]int{1: 1, 7: 7, 0: 4, -2: 4} {
		if got := NewMetricsFullWait(n).Max(); got != want {
			t.Errorf("NewMetricsFullWait(%d).Max() = %d, want %d", n, got, want)
		}
	}
	g := NewMetricsFullWait(1)
	release, ok := g.acquire()
	if !ok {
		t.Fatal("first acquire refused")
	}
	if _, ok := g.acquire(); ok {
		t.Fatal("second acquire on a 1-slot gate granted")
	}
	release()
	if _, ok := g.acquire(); !ok {
		t.Fatal("acquire after release refused")
	}
}

// An id this lookup was free to query, whose ClickHouse read returned no rows, is a known image with
// zero counts when the full wait answers the page, as on a completed lookup (the zero fill) and as
// Node answers it (its populate marks the hash notFound, so getCachedImageMetricsObject finds it).
// Write-back off; image 34 is lock-free with no rows, 33 is held by another process and never fills.
//
// Red on 1c84a93868: the exhausted wait carried only the ids that returned rows, so 34 had no entry
// and rendered statsUnknown true (got {} instead of {34: {}}; observed computed 0, error 2).
func TestMetricsFullWaitOwnQueryNoRowsIsKnown(t *testing.T) {
	g := newFullWaitRig(t, 0)
	g.f.rows = nil
	got, err := g.s.ImageMetrics(WithMetricsFullWait(context.Background()), []int{33, 34})
	if err != nil {
		t.Fatalf("full wait: %v", err)
	}
	if want := map[int]Metrics{34: {}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v (34 known, zero counts; 33 absent)", got, want)
	}
	m, ok := got[34]
	if s := Stats(m, ok); s[len(s)-1].Val != false {
		t.Fatalf("stats of 34 = %v, want statsUnknown false", s)
	}
	if q := g.f.seen(); len(q) != 1 || q[0].sql != sqlImageMetrics([]int{34}) {
		t.Fatalf("queries %v, want one over 34 only", q)
	}
	if want := map[string]int{"metrics/computed": 1, "metrics/error": 1}; !reflect.DeepEqual(g.observed, want) {
		t.Fatalf("observed %v, want %v", g.observed, want)
	}
}

// Each full-wait delay is cut to the time left to Node's budget on the clock, so the reads' own
// latency cannot push the last read past it. Every read of image 33's hash here takes 30 ms of fake
// time. The lock wait is unchanged (its bound counts only its delays): 5 × 100 ms, its clock at
// 650 ms when it runs out. The full wait then sleeps 100 ms and reads (130 ms a round) 18 times to
// 2990 ms, cuts the last delay to the 10 ms left and reads at 3000 ms, and stops.
//
// Red on 1c84a93868: the full wait's bound was a sum of delays (3000 − 650 = 2350 ms), so it slept
// 23 × 100 + 50 ms ([... 100 50], 24 full-wait delays) and its last read began at 3690 ms, past the
// app's deadline.
func TestMetricsFullWaitDelaysCutToTheBudget(t *testing.T) {
	g := newFullWaitRig(t, 0)
	t0 := time.Date(2026, 11, 29, 0, 0, 0, 0, time.UTC)
	var now time.Duration
	var lastRead time.Duration
	g.s.Compute.waitClock = func() time.Time { return t0.Add(now) }
	g.s.Compute.waitSleep = func(ctx context.Context, d time.Duration) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		g.delays = append(g.delays, d)
		now += d
		return nil
	}
	started := false
	g.r.KeyErr = func(key string) error {
		if key == metricHashKey(33) && started {
			lastRead = now
			now += 30 * time.Millisecond
		}
		return nil
	}
	g.s.Compute.beforeFlight = func() { started = true }
	got, err := g.s.ImageMetrics(WithMetricsFullWait(context.Background()), []int{33})
	if err != nil {
		t.Fatalf("full wait: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("got %v, want 33 absent", got)
	}
	ms := time.Millisecond
	want := append(slices.Repeat([]time.Duration{100 * ms}, 5+18), 10*ms)
	if !reflect.DeepEqual(g.delays, want) {
		t.Fatalf("delays %v (%d), want 23 × 100 ms then 10 ms", g.delays, len(g.delays))
	}
	if lastRead != 3000*ms {
		t.Fatalf("last read began at %v, want at the 3 s budget", lastRead)
	}
}
