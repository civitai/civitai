package session

import (
	"context"
	"crypto/sha256"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/app-data-go/internal/exchange"
	"github.com/civitai/civitai/apps/app-data-go/internal/registry"
)

// waiting is how many reads wait for Live on token's open stream of schemaA now.
func (h *harness) waiting(token string) int {
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	s := h.m.sessions[key{token: sha256.Sum256([]byte(token)), schema: schemaA}]
	if s == nil {
		return -1
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.waiters
}

// stall makes token's stream of schemaA stalled: its first read gives up before Live.
func stall(t *testing.T, h *harness, token string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := h.m.ReadAt(ctx, token, schemaA, 0); !errors.Is(err, ErrNotLive) {
		t.Fatalf("the first read: %v, want ErrNotLive", err)
	}
}

type readResult struct {
	ents []registry.Entity
	err  error
	took time.Duration
}

func readAsync(ctx context.Context, m *Manager, token string) <-chan readResult {
	out := make(chan readResult, 1)
	go func() {
		start := time.Now()
		ents, err := m.ReadAt(ctx, token, schemaA, 0)
		out <- readResult{ents, err, time.Since(start)}
	}()
	return out
}

// 🔴 REGRESSION: a stream slower to warm up than one read's live wait. The first read gives up
// (ErrNotLive) and stalls the stream; the next read, which has no fallback, must wait for Live
// within its own deadline and be answered by it, never refused at once with ErrStalled.
func TestAStalledStreamThatGoesLiveLaterAnswersTheNextRead(t *testing.T) {
	h := newHarness(t, Options{StallWaiters: 4})
	h.o.noLive["tok-a"] = true
	h.o.records["tok-a"] = []registry.Entity{entity("urn:apps.civitai.com:todo-app/notes/r-slow", "SLOW-91c2")}
	stall(t, h, "tok-a")

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	second := readAsync(ctx, h.m, "tok-a")
	select {
	case r := <-second:
		t.Fatalf("🔴 the read after the stall was answered at once (%v after %v): it did not wait for Live", r.err, r.took)
	case <-time.After(100 * time.Millisecond):
	}
	h.o.last(t, "tok-a").push(t, step{ev: registry.Event{Type: registry.Live, Cursor: liveCursor}})
	r := <-second
	if r.err != nil || urns(r.ents) != "urn:apps.civitai.com:todo-app/notes/r-slow" {
		t.Fatalf("after Live: %v %q, want the stream's one record", r.err, urns(r.ents))
	}
	// Live is still answered at once afterwards, and the stream was opened once.
	if got, err := read(t, h.m, "tok-a", schemaA); err != nil || len(got) != 1 {
		t.Fatalf("a later read: %v %d", err, len(got))
	}
	if n := h.o.opens("tok-a"); n != 1 {
		t.Fatalf("%d opens, want 1", n)
	}
}

// THE BOUND: at most StallWaiters reads wait on a stalled stream at once; one past it, and one that
// has a fallback (WithFallback), is refused at once with ErrStalled. A waiter that gives up frees
// its place.
func TestAStalledStreamBoundsTheReadsWaitingOnIt(t *testing.T) {
	h := newHarness(t, Options{StallWaiters: 2})
	h.o.noLive["tok-a"] = true
	h.o.records["tok-a"] = []registry.Entity{entity("urn:apps.civitai.com:todo-app/notes/r-1", "BOUND-4e07")}
	stall(t, h, "tok-a")
	if n := h.waiting("tok-a"); n != 0 {
		t.Fatalf("%d waiters after the stall, want 0", n)
	}

	refusedAtOnce := func(ctx context.Context, what string) {
		t.Helper()
		start := time.Now()
		_, err := h.m.ReadAt(ctx, "tok-a", schemaA, 0)
		if took := time.Since(start); !errors.Is(err, ErrStalled) || took > 500*time.Millisecond {
			t.Fatalf("%s: %v after %v, want ErrStalled at once", what, err, took)
		}
	}
	long, cancelLong := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelLong()

	// A read with a fallback is refused at once while the stream has room for waiters.
	refusedAtOnce(WithFallback(long), "a read with a fallback")

	short, cancelShort := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancelShort()
	a := readAsync(short, h.m, "tok-a")
	b := readAsync(long, h.m, "tok-a")
	eventually(t, "two waiters", func() bool { return h.waiting("tok-a") == 2 })

	// A third, past the bound.
	refusedAtOnce(long, "a read past StallWaiters")

	// The short waiter gives up at its own deadline, ErrNotLive, and frees its place.
	if r := <-a; !errors.Is(r.err, ErrNotLive) {
		t.Fatalf("the short waiter: %v, want ErrNotLive", r.err)
	}
	eventually(t, "one waiter", func() bool { return h.waiting("tok-a") == 1 })
	d := readAsync(long, h.m, "tok-a")
	eventually(t, "two waiters again", func() bool { return h.waiting("tok-a") == 2 })

	h.o.last(t, "tok-a").push(t, step{ev: registry.Event{Type: registry.Live, Cursor: liveCursor}})
	for name, ch := range map[string]<-chan readResult{"b": b, "d": d} {
		if r := <-ch; r.err != nil || len(r.ents) != 1 {
			t.Fatalf("waiter %s after Live: %v %d", name, r.err, len(r.ents))
		}
	}
	if n := h.waiting("tok-a"); n != 0 {
		t.Fatalf("%d waiters after Live, want 0", n)
	}
	// Live, a read with a fallback is answered too.
	if got, err := h.m.ReadAt(WithFallback(long), "tok-a", schemaA, 0); err != nil || len(got) != 1 {
		t.Fatalf("a read with a fallback after Live: %v %d", err, len(got))
	}
}

// A stalled stream that ends wakes its waiters with its end, not a hang to their deadline.
func TestAStalledStreamThatEndsAnswersItsWaitersItsEnd(t *testing.T) {
	h := newHarness(t, Options{StallWaiters: 2})
	h.o.noLive["tok-e"] = true
	stall(t, h, "tok-e")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	w := readAsync(ctx, h.m, "tok-e")
	eventually(t, "a waiter", func() bool { return h.waiting("tok-e") == 1 })
	h.o.last(t, "tok-e").push(t, step{ev: registry.Event{Type: registry.End}})
	if r := <-w; !errors.Is(r.err, ErrEnded) || r.took > time.Second {
		t.Fatalf("%v after %v, want ErrEnded at the end", r.err, r.took)
	}
}

// advancingSub is a Subscriber whose every call takes by on the harness clock.
type advancingSub struct {
	inner *fakeOrigin
	c     *clock
	by    time.Duration
}

func (a advancingSub) Subscribe(ctx context.Context, schema, token string) (Stream, error) {
	a.c.add(a.by)
	return a.inner.Subscribe(ctx, schema, token)
}

type stageObs struct {
	stage string
	d     time.Duration
}

// THE OPEN IS TIMED BY STAGE: the exchange call, the subscribe call, the snapshot to Live, and the
// whole open, each once, each its own span (pairwise distinct, so no stage can stand in for
// another); a stream that never reaches Live observes no snapshot and no total.
func TestAStreamsOpenIsTimedByStage(t *testing.T) {
	var mu sync.Mutex
	var seen []stageObs
	h := newHarness(t, Options{OpenStage: func(stage string, d time.Duration) {
		mu.Lock()
		defer mu.Unlock()
		seen = append(seen, stageObs{stage, d})
	}})
	inner := h.m.opts.Exchange
	h.m.opts.Exchange = func(ctx context.Context, subject string) (exchange.Token, error) {
		h.c.add(time.Second)
		return inner(ctx, subject)
	}
	h.m.sub = advancingSub{inner: h.o, c: h.c, by: 2 * time.Second}
	h.o.noLive["tok-a"] = true

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	observed := func() int { mu.Lock(); defer mu.Unlock(); return len(seen) }
	r := readAsync(ctx, h.m, "tok-a")
	// Past the subscribe stage's own observation, so the snapshot's clock starts before this add.
	eventually(t, "the subscribe stage", func() bool { return observed() == 2 })
	h.c.add(4 * time.Second)
	h.o.last(t, "tok-a").push(t, step{ev: registry.Event{Type: registry.Live, Cursor: liveCursor}})
	if res := <-r; res.err != nil {
		t.Fatal(res.err)
	}
	mu.Lock()
	got := slices.Clone(seen)
	mu.Unlock()
	want := []stageObs{{StageExchange, time.Second}, {StageSubscribe, 2 * time.Second},
		{StageSnapshot, 4 * time.Second}, {StageTotal, 7 * time.Second}}
	if !slices.Equal(got, want) {
		t.Fatalf("observed %v, want %v", got, want)
	}

	// Never Live: the exchange and the subscribe only.
	h.o.noLive["tok-b"] = true
	short, cancelShort := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancelShort()
	if _, err := h.m.ReadAt(short, "tok-b", schemaA, 0); !errors.Is(err, ErrNotLive) {
		t.Fatalf("tok-b: %v", err)
	}
	// The stream's goroutine observes on its own schedule, not the read's.
	eventually(t, "tok-b's two stages", func() bool { return observed() >= len(want)+2 })
	mu.Lock()
	got = slices.Clone(seen[len(want):])
	mu.Unlock()
	if want := []stageObs{{StageExchange, time.Second}, {StageSubscribe, 2 * time.Second}}; !slices.Equal(got, want) {
		t.Fatalf("a stream short of Live observed %v, want %v", got, want)
	}
}
