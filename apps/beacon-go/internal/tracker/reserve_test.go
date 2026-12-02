package tracker

import (
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
)

// commitWithin runs r.Commit(ws) and fails the test if it has not returned within 2 s (a Commit that
// waits on a full queue would otherwise hang the test run).
func commitWithin(t *testing.T, r Reservation, ws []beacon.Write) {
	t.Helper()
	done := make(chan struct{})
	go func() { r.Commit(ws); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Commit blocked")
	}
}

// Many concurrent Enqueue calls racing a held reservation fill exactly the free room (8 - 3 held = 5
// rows queued, the other 59 dropped and counted), never the held room, so the Commit that follows
// queues its 3 rows at once: 8 queued, nothing more dropped.
func TestEnqueueRaceLeavesHeldRoom(t *testing.T) {
	var mu sync.Mutex
	dropped := 0
	cl := idleClient(8, func(_, result string) {
		mu.Lock()
		defer mu.Unlock()
		if result == ResultDropped {
			dropped++
		}
	})
	r, ok := cl.Reserve(3)
	if !ok {
		t.Fatal("room for 3 refused")
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	queued := make(chan bool, 64)
	for range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			queued <- cl.Enqueue(rows("ping", 1)[0])
		}()
	}
	close(start)
	wg.Wait()
	close(queued)
	accepted := 0
	for q := range queued {
		if q {
			accepted++
		}
	}
	if accepted != 5 || cl.Depth() != 5 || dropped != 59 {
		t.Fatalf("accepted %d, depth %d, dropped %d; want 5, 5, 59", accepted, cl.Depth(), dropped)
	}
	commitWithin(t, r, rows("res", 3))
	if cl.Depth() != 8 || dropped != 59 || cl.reserved != 0 {
		t.Fatalf("after commit: depth %d, dropped %d, reserved %d; want 8, 59, 0", cl.Depth(), dropped, cl.reserved)
	}
}

// Should the queue ever be full when a reservation commits (here forced by filling it behind the
// reservation's back, which no caller can do), Commit still returns at once: the row that has no room
// is dropped and counted, never waited on.
func TestCommitNeverBlocks(t *testing.T) {
	var recorded []string
	cl := idleClient(4, func(table, result string) { recorded = append(recorded, table+":"+result) })
	r, ok := cl.Reserve(2)
	if !ok {
		t.Fatal("room for 2 refused")
	}
	for _, w := range rows("sneak", 3) {
		cl.queue <- w
	}
	commitWithin(t, r, rows("res", 2))
	if cl.Depth() != 4 || cl.reserved != 0 || strings.Join(recorded, ",") != "search:dropped" {
		t.Fatalf("depth %d, reserved %d, recorded %v; want 4, 0, [search:dropped]", cl.Depth(), cl.reserved, recorded)
	}
	// The lock was released: Enqueue answers (dropped, the queue is full) instead of waiting.
	done := make(chan bool, 1)
	go func() { done <- cl.Enqueue(rows("ping", 1)[0]) }()
	select {
	case ok := <-done:
		if ok {
			t.Fatal("Enqueue queued into a full queue")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Enqueue blocked after Commit")
	}
}

// A single ping/pulse row: queued while there is room, dropped and counted once the queue is full or
// the client is closed.
func TestEnqueueSingleRow(t *testing.T) {
	var recorded []string
	cl := idleClient(2, func(table, result string) { recorded = append(recorded, table+":"+result) })
	if !cl.Enqueue(rows("a", 1)[0]) || !cl.Enqueue(rows("b", 1)[0]) {
		t.Fatal("room refused")
	}
	if cl.Enqueue(rows("c", 1)[0]) {
		t.Fatal("a full queue took a row")
	}
	<-cl.queue
	cl.closed = true
	if cl.Enqueue(rows("d", 1)[0]) {
		t.Fatal("a closed client took a row")
	}
	if cl.Depth() != 1 || strings.Join(recorded, ",") != "search:dropped,search:dropped" {
		t.Fatalf("depth %d, recorded %v", cl.Depth(), recorded)
	}
	if got := string((<-cl.queue).Body); got != "b-0" {
		t.Fatalf("queued %s", got)
	}
}

// Reserve holds room without queuing: refused beyond the room (nothing held, nothing counted), held
// room is out of reach of Enqueue and EnqueueAll, Commit queues the rows in order, Cancel gives the
// room back, and either ends the reservation (a second call does nothing).
func TestReserve(t *testing.T) {
	var recorded []string
	cl := idleClient(5, func(table, result string) { recorded = append(recorded, table+":"+result) })
	if !cl.Enqueue(rows("pre", 1)[0]) {
		t.Fatal("prefill refused")
	}
	if _, ok := cl.Reserve(5); ok {
		t.Fatal("reserved past the room")
	}
	r, ok := cl.Reserve(3)
	if !ok {
		t.Fatal("room for 3 refused")
	}
	// 1 queued + 3 held: one slot left.
	if cl.EnqueueAll(rows("all", 2)) {
		t.Fatal("EnqueueAll took held room")
	}
	if !cl.Enqueue(rows("one", 1)[0]) {
		t.Fatal("the last free slot refused")
	}
	if cl.Enqueue(rows("two", 1)[0]) {
		t.Fatal("Enqueue took held room")
	}
	if len(recorded) != 1 || recorded[0] != "search:dropped" {
		t.Fatalf("recorded %v", recorded)
	}
	if _, ok := cl.Reserve(1); ok {
		t.Fatal("a second reservation past the room")
	}
	r.Commit(rows("res", 3))
	r.Commit(rows("again", 3))
	r.Cancel()
	if cl.Depth() != 5 || cl.reserved != 0 {
		t.Fatalf("depth %d, reserved %d", cl.Depth(), cl.reserved)
	}
	var bodies []string
	for cl.Depth() > 0 {
		bodies = append(bodies, string((<-cl.queue).Body))
	}
	if got := strings.Join(bodies, ","); got != "pre-0,one-0,res-0,res-1,res-2" {
		t.Fatalf("queued %s", got)
	}
	// Cancel gives the room back; a Commit after it does nothing.
	r2, ok := cl.Reserve(5)
	if !ok {
		t.Fatal("the empty queue refused 5")
	}
	r2.Cancel()
	r2.Commit(rows("late", 5))
	if cl.reserved != 0 || cl.Depth() != 0 {
		t.Fatalf("after cancel: reserved %d, depth %d", cl.reserved, cl.Depth())
	}
	// Committing more rows than held drops the extra; a commit after Close drops them all.
	r3, _ := cl.Reserve(1)
	recorded = nil
	r3.Commit(rows("x", 2))
	if cl.Depth() != 1 || len(recorded) != 1 {
		t.Fatalf("over-commit: depth %d, recorded %v", cl.Depth(), recorded)
	}
	<-cl.queue
	r4, _ := cl.Reserve(2)
	cl.closed = true
	recorded = nil
	r4.Commit(rows("y", 2))
	if cl.Depth() != 0 || len(recorded) != 2 || cl.reserved != 0 {
		t.Fatalf("after close: depth %d, recorded %v, reserved %d", cl.Depth(), recorded, cl.reserved)
	}
	if _, ok := cl.Reserve(1); ok {
		t.Fatal("reserved on a closed client")
	}
}
