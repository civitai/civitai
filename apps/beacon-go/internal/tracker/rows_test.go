package tracker

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
)

// rowCounts records, per "table:result", the Writes Record saw and the rows RecordRows saw.
type rowCounts struct {
	mu     sync.Mutex
	writes map[string]int
	rows   map[string]int
}

func newRowCounts() *rowCounts { return &rowCounts{writes: map[string]int{}, rows: map[string]int{}} }

func (rc *rowCounts) wire(c *Client) {
	c.Record = func(table, result string) {
		rc.mu.Lock()
		defer rc.mu.Unlock()
		rc.writes[table+":"+result]++
	}
	c.RecordRows = func(table, result string, rows int) {
		rc.mu.Lock()
		defer rc.mu.Unlock()
		rc.rows[table+":"+result] += rows
	}
}

// snapshot is the two maps as "key=n" lists, sorted by key, for one-line comparisons.
func (rc *rowCounts) snapshot() (writes, rows string) {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return joinCounts(rc.writes), joinCounts(rc.rows)
}

func joinCounts(m map[string]int) string {
	parts := make([]string, 0, len(m))
	for k, n := range m {
		parts = append(parts, k+"="+strconv.Itoa(n))
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

// feedInsert is one direct insert of 5 feedEvents rows (what the server's InsertOf builds).
func feedInsert() beacon.Write {
	body := strings.TrimSuffix(strings.Repeat(`{"event":"load"}`+"\n", 5), "\n")
	return beacon.Write{Table: beacon.TableFeedEvents, Body: []byte(body), Sink: beacon.SinkClickHouse, Rows: 5}
}

// RowCount is Write.Rows, and 1 for a Write that leaves it unset (a tracker row).
func TestRowCount(t *testing.T) {
	for _, c := range []struct {
		rows, want int
	}{{0, 1}, {1, 1}, {5, 5}, {-2, 1}} {
		if got := RowCount(beacon.Write{Rows: c.rows}); got != c.want {
			t.Errorf("Rows %d: %d, want %d", c.rows, got, c.want)
		}
	}
}

// A 5-row feedEvents insert sent by the ClickHouse writer (one attempt) adds its 5 rows under its
// result once that result is known, and is one Write under Record: ok, failed (a 5xx with its one
// attempt spent), rejected (a 4xx).
func TestRecordRowsBySendResult(t *testing.T) {
	for _, c := range []struct {
		status       int
		writes, rows string
		attempts     int
	}{
		{200, "feedEvents:ok=1", "feedEvents:ok=5", 1},
		{500, "feedEvents:failed=1", "feedEvents:failed=5", InsertAttempts}, // one retry, then failed, counted once
		{400, "feedEvents:rejected=1", "feedEvents:rejected=5", 1},
	} {
		var mu sync.Mutex
		attempts := 0
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			mu.Lock()
			attempts++
			mu.Unlock()
			w.WriteHeader(c.status)
		}))
		cl := NewClickHouse(srv.URL, "u", "p", srv.Client())
		rc := newRowCounts()
		rc.wire(cl)
		cl.Start(1, 4)
		if !cl.Enqueue(feedInsert()) {
			t.Fatalf("%d: insert refused", c.status)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if _, err := cl.Close(ctx); err != nil {
			t.Fatalf("%d: %v", c.status, err)
		}
		cancel()
		srv.Close()
		writes, rows := rc.snapshot()
		if writes != c.writes || rows != c.rows || attempts != c.attempts {
			t.Errorf("%d: writes %q rows %q after %d attempts, want %q %q after %d", c.status, writes, rows, attempts, c.writes, c.rows, c.attempts)
		}
	}
}

// The retrying tracker client: a 5-row Write whose 3 attempts all fail adds 5 failed rows, once.
func TestRecordRowsAfterRetriesExhausted(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }))
	defer srv.Close()
	cl := &Client{BaseURL: srv.URL, HTTP: srv.Client(), Sleep: noSleep}
	rc := newRowCounts()
	rc.wire(cl)
	cl.Start(1, 4)
	cl.Enqueue(feedInsert())
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := cl.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if writes, rows := rc.snapshot(); writes != "feedEvents:failed=1" || rows != "feedEvents:failed=5" {
		t.Fatalf("writes %q rows %q", writes, rows)
	}
}

// A reservation committed after Close drops its 5-row insert: 5 dropped rows, one dropped Write.
// Nothing was sent, so nothing else is counted.
func TestRecordRowsCommitAfterClose(t *testing.T) {
	cl := &Client{BaseURL: "http://127.0.0.1:1", Sleep: noSleep}
	rc := newRowCounts()
	rc.wire(cl)
	cl.Start(1, 4)
	r, ok := cl.Reserve(1)
	if !ok {
		t.Fatal("room for 1 refused")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := cl.Close(ctx); err != nil {
		t.Fatal(err)
	}
	commitWithin(t, r, []beacon.Write{feedInsert()})
	if writes, rows := rc.snapshot(); writes != "feedEvents:dropped=1" || rows != "feedEvents:dropped=5" {
		t.Fatalf("writes %q rows %q", writes, rows)
	}
	// Enqueue on the closed client drops the same way.
	cl.Enqueue(feedInsert())
	if writes, rows := rc.snapshot(); writes != "feedEvents:dropped=2" || rows != "feedEvents:dropped=10" {
		t.Fatalf("after Enqueue: writes %q rows %q", writes, rows)
	}
}

// A reservation's Commit given more Writes than it reserved drops the extra ones with their rows.
func TestRecordRowsCommitBeyondTheReservation(t *testing.T) {
	cl := idleClient(4, nil)
	rc := newRowCounts()
	rc.wire(cl)
	r, ok := cl.Reserve(1)
	if !ok {
		t.Fatal("room for 1 refused")
	}
	three := feedInsert()
	three.Table, three.Rows = beacon.TableImpressions, 3
	commitWithin(t, r, []beacon.Write{three, feedInsert()})
	if writes, rows := rc.snapshot(); writes != "feedEvents:dropped=1" || rows != "feedEvents:dropped=5" || cl.Depth() != 1 {
		t.Fatalf("writes %q rows %q depth %d", writes, rows, cl.Depth())
	}
}

// When Close gives up, the insert inside the running POST (5 rows) and the one still queued (3 rows)
// are dropped with their rows; the POST answering later counts nothing more.
func TestRecordRowsWhenCloseGivesUp(t *testing.T) {
	srv, entered, release := blockingTracker(t)
	cl := NewClickHouse(srv.URL, "u", "p", srv.Client())
	rc := newRowCounts()
	rc.wire(cl)
	cl.Start(1, 4)
	cl.Enqueue(feedInsert())
	<-entered
	queued := feedInsert()
	queued.Table, queued.Rows = beacon.TableImpressions, 3
	cl.Enqueue(queued)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	a, err := cl.Close(ctx)
	if err == nil || a.InFlight != 1 {
		t.Fatalf("Close: %+v %v", a, err)
	}
	release()
	cl.wg.Wait()
	if writes, rows := rc.snapshot(); writes != "feedEvents:dropped=1,impressions:dropped=1" || rows != "feedEvents:dropped=5,impressions:dropped=3" {
		t.Fatalf("writes %q rows %q", writes, rows)
	}
}

// A worker that takes an insert after Close has given up drops it with its rows.
func TestRecordRowsTakenAfterGiveUp(t *testing.T) {
	cl := &Client{BaseURL: "http://127.0.0.1:1", Sleep: noSleep}
	rc := newRowCounts()
	rc.wire(cl)
	cl.abandoned.Store(true)
	cl.Start(1, 4)
	cl.Enqueue(feedInsert())
	cl.mu.Lock()
	cl.closed = true
	close(cl.queue)
	cl.mu.Unlock()
	cl.wg.Wait()
	if writes, rows := rc.snapshot(); writes != "feedEvents:dropped=1" || rows != "feedEvents:dropped=5" {
		t.Fatalf("writes %q rows %q", writes, rows)
	}
}

// A full queue drops the insert with its rows.
func TestRecordRowsQueueFull(t *testing.T) {
	cl := idleClient(1, nil)
	rc := newRowCounts()
	rc.wire(cl)
	if !cl.Enqueue(feedInsert()) || cl.Enqueue(feedInsert()) {
		t.Fatal("a queue of 1 did not take exactly one insert")
	}
	if writes, rows := rc.snapshot(); writes != "feedEvents:dropped=1" || rows != "feedEvents:dropped=5" {
		t.Fatalf("writes %q rows %q", writes, rows)
	}
}
