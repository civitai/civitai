package v1models

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The `etag` check reads the replicas' positions once per window, shared by every caller: concurrent
// checks wait for the one read in flight, later ones in the window use it, and the next window reads
// again. A failed read answers its window as Node's catch would, never longer.

// gatedPrimary answers checkNotUpToDate's statement with its rows, or its error, once gate is closed,
// counting the reads.
type gatedPrimary struct {
	gate  chan struct{}
	calls atomic.Int32
	mu    sync.Mutex
	err   error
	rows  []any
}

func (p *gatedPrimary) Query(ctx context.Context, sql string, _ ...any) (pgx.Rows, error) {
	p.calls.Add(1)
	if p.gate != nil {
		select {
		case <-p.gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.err != nil {
		return nil, p.err
	}
	data := make([][]any, len(p.rows))
	for i, r := range p.rows {
		data[i] = []any{r}
	}
	return testkit.NewRows([]string{"replay_lsn"}, data...), nil
}

// waitForReads waits up to 2 s for the primary to have seen n reads, naming the one that never came.
func waitForReads(t *testing.T, p *gatedPrimary, n int32, what string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for p.calls.Load() < n {
		if time.Now().After(deadline) {
			t.Fatalf("%s never reached the primary (%d reads in 2s, want %d)", what, p.calls.Load(), n)
		}
		time.Sleep(time.Millisecond)
	}
}

// clock is a settable time for the window.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *fakeClock) add(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func TestReplicationStatusSingleFlight(t *testing.T) {
	p := &gatedPrimary{gate: make(chan struct{}), rows: []any{"0/20"}}
	c := &fakeClock{t: time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)}
	s := &ReplicationStatus{Primary: p, Timeout: 5 * time.Second, Now: c.now}
	var waiting atomic.Int32
	s.OnWait = func() { waiting.Add(1) }
	const n = 20
	type result struct {
		behind  bool
		outcome string
	}
	results := make(chan result, n)
	check := func() {
		b, o := s.Check(context.Background(), "0/10")
		results <- result{b, o}
	}
	go check()
	// The first check's read is in flight before the others start, so they arrive while it is.
	waitForReads(t, p, 1, "the first check's read")
	for i := 1; i < n; i++ {
		go check()
	}
	// Rendezvous: the read stays open until every other check is waiting on it, or one of them has
	// sent a read of its own (a broken single-flight; the counts below then fail).
	for deadline := time.Now().Add(2 * time.Second); waiting.Load() < n-1 && p.calls.Load() < 2; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("after 2s only %d of %d checks were waiting on the read in flight", waiting.Load(), n-1)
		}
	}
	close(p.gate)
	outcomes := map[string]int{}
	for i := 0; i < n; i++ {
		r := <-results
		if r.behind {
			t.Errorf("a check read behind on replicas past its etag")
		}
		outcomes[r.outcome]++
	}
	if got := p.calls.Load(); got != 1 || s.Reads() != 1 {
		t.Fatalf("%d concurrent checks made %d primary reads (%d counted), want 1", n, got, s.Reads())
	}
	if outcomes[ReplicationCheckOK] != 1 || outcomes[ReplicationCheckCached] != n-1 {
		t.Fatalf("outcomes %v, want 1 ok and %d cached", outcomes, n-1)
	}
}

func TestReplicationStatusWindow(t *testing.T) {
	p := &gatedPrimary{rows: []any{"0/20"}}
	c := &fakeClock{t: time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)}
	s := &ReplicationStatus{Primary: p, Timeout: time.Second, Now: c.now}
	if behind, o := s.Check(context.Background(), "0/10"); behind || o != ReplicationCheckOK {
		t.Fatalf("first: %v %s", behind, o)
	}
	// Within the window, the held read answers, each etag compared against it.
	c.add(ReplicationStatusWindow - time.Millisecond)
	if behind, o := s.Check(context.Background(), "0/30"); !behind || o != ReplicationCheckCached {
		t.Fatalf("in the window, a later etag: %v %s, want behind and cached", behind, o)
	}
	if p.calls.Load() != 1 {
		t.Fatalf("%d reads in the window, want 1", p.calls.Load())
	}
	// Past it, a new read, which sees the replicas move.
	p.mu.Lock()
	p.rows = []any{"0/40"}
	p.mu.Unlock()
	c.add(time.Millisecond)
	if behind, o := s.Check(context.Background(), "0/30"); behind || o != ReplicationCheckOK {
		t.Fatalf("after the window: %v %s, want a new read, current", behind, o)
	}
	if p.calls.Load() != 2 {
		t.Fatalf("%d reads, want 2", p.calls.Load())
	}
	if ReplicationStatusWindow != time.Second {
		t.Fatalf("window %v, want the documented 1s", ReplicationStatusWindow)
	}
}

func TestReplicationStatusErrorHeldOnlyForTheWindow(t *testing.T) {
	p := &gatedPrimary{err: errors.New("permission denied for function get_replication_status"), rows: []any{"0/20"}}
	c := &fakeClock{t: time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)}
	s := &ReplicationStatus{Primary: p, Timeout: time.Second, Now: c.now}
	if behind, o := s.Check(context.Background(), "0/10"); !behind || o != ReplicationCheckError {
		t.Fatalf("a refused read: %v %s, want behind and error", behind, o)
	}
	if behind, o := s.Check(context.Background(), "0/10"); !behind || o != ReplicationCheckCached || p.calls.Load() != 1 {
		t.Fatalf("in its window: %v %s after %d reads, want behind, cached, 1 read", behind, o, p.calls.Load())
	}
	p.mu.Lock()
	p.err = nil
	p.mu.Unlock()
	c.add(ReplicationStatusWindow)
	if behind, o := s.Check(context.Background(), "0/10"); behind || o != ReplicationCheckOK || p.calls.Load() != 2 {
		t.Fatalf("past its window: %v %s after %d reads, want a new read, current", behind, o, p.calls.Load())
	}
}

// A timed-out read is a timeout for its own check, then held for the window like any failure; a
// check whose request ends while it waits for the read in flight is an error, and does not end the
// read for the others.
func TestReplicationStatusTimeoutAndWaiterGone(t *testing.T) {
	p := &gatedPrimary{gate: make(chan struct{}), rows: []any{"0/20"}}
	c := &fakeClock{t: time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)}
	s := &ReplicationStatus{Primary: p, Timeout: 30 * time.Millisecond, Now: c.now}
	if behind, o := s.Check(context.Background(), "0/10"); !behind || o != ReplicationCheckTimeout {
		t.Fatalf("no answer: %v %s, want behind and timeout", behind, o)
	}
	c.add(ReplicationStatusWindow)
	s.Timeout = 5 * time.Second
	done := make(chan string, 1)
	go func() { _, o := s.Check(context.Background(), "0/10"); done <- o }()
	waitForReads(t, p, 2, "the next window's read")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if behind, o := s.Check(ctx, "0/10"); !behind || o != ReplicationCheckError {
		t.Fatalf("a waiter whose request ended: %v %s, want behind and error", behind, o)
	}
	close(p.gate)
	if o := <-done; o != ReplicationCheckOK {
		t.Fatalf("the read in flight: %s, want ok", o)
	}
}

// sqlReplicationStatus is checkNotUpToDate's statement byte for byte, as the golden records it; the
// app's region-etag-golden.test.ts required Node to issue the same string until the handler's
// deletion (DESIGN.md §20.8; a frozen record since).
func TestReplicationStatementIsGolden(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "testdata", "golden", "v1-model-versions", "region-etag.json"))
	if err != nil {
		t.Fatal(err)
	}
	var g struct {
		Etag struct {
			Statement string `json:"statement"`
		} `json:"etag"`
	}
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	if g.Etag.Statement == "" || sqlReplicationStatus != g.Etag.Statement {
		t.Fatalf("statement %q, want the golden %q", sqlReplicationStatus, g.Etag.Statement)
	}
}
