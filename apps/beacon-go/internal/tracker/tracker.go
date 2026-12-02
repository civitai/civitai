// Package tracker sends beacon rows to the ClickHouse tracker service the way the Node Tracker does
// (src/server/clickhouse/tracker.ts send/sendWithRetry): POST `${CLICKHOUSE_TRACKER_URL}/track/<table>`
// with the row as `application/json`, up to 3 attempts, a 4xx ends it (the payload was refused), a
// 5xx or a network failure is retried after 250 ms·2^(attempt-2) plus up to 250 ms of jitter.
//
// Like the Node path it is fire-and-forget: the beacon's response never waits for the tracker. Unlike
// it, the backlog is bounded (a queue of Queue rows, drained by Workers goroutines): a full queue
// drops the row and counts it, where Node would keep piling up promises. EnqueueAll queues a batch's
// rows all or none, so a caller can hand a batch the queue cannot take whole back to Node instead. When Close gives up, every
// row still queued and every row inside a POST that is still running is counted as dropped too (and
// reported back, per table), so every queued row ends in exactly one result; the running POSTs are
// then cancelled and no row starts another attempt.
package tracker

import (
	"bytes"
	"context"
	"io"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
)

// The write results (beacon_go_tracker_writes_total{result}).
const (
	ResultOK       = "ok"
	ResultRejected = "rejected" // a 4xx: not retried, as in Node
	ResultFailed   = "failed"   // 5xx or network, all attempts spent
	ResultDropped  = "dropped"  // the queue was full, the client is closed, or Close gave up on it
)

// Results lists every result, for seeding the counter.
var Results = []string{ResultOK, ResultRejected, ResultFailed, ResultDropped}

// MaxAttempts and BaseDelay are sendWithRetry's MAX_ATTEMPTS and baseDelayMs.
const (
	MaxAttempts = 3
	BaseDelay   = 250 * time.Millisecond
	// AttemptTimeout bounds one POST. The Node fire-and-forget path sets none (undici's 300 s header
	// timeout applies); a bounded queue needs one, or a hung tracker would stall every worker.
	AttemptTimeout = 10 * time.Second
)

// Client is the bounded fire-and-forget sender.
type Client struct {
	BaseURL string
	HTTP    *http.Client
	// Record is called once per Write with its table and result (a direct insert is one Write).
	Record func(table, result string)
	// RecordRows, when set, is called beside every Record with the same table and result and the
	// number of rows the Write carries (RowCount): for a direct insert, the rows it inserts.
	RecordRows func(table, result string, rows int)
	// Observe, when set, is called once per row a worker sent, with its table and how long Send took
	// (every attempt and the waits between them), before Record.
	Observe func(table string, d time.Duration)
	// Sleep waits between attempts (tests replace it).
	Sleep func(ctx context.Context, d time.Duration)
	// URL, when set, is where a row is POSTed instead of `${BaseURL}/track/${table}` (the direct
	// ClickHouse insert, NewClickHouse).
	URL func(w beacon.Write) string
	// Attempts, when above 0, replaces MaxAttempts.
	Attempts int
	// Prepare, when set, finishes each request (credentials, content type).
	Prepare func(r *http.Request)
	// AttemptFailed, when set, is called for every attempt that did not end in a 2xx, with the Write's
	// table, the attempt number (1-based), the HTTP status (0 when no response came back) and the
	// transport error (nil when a status came back). It never sees the Write's body.
	AttemptFailed func(table string, attempt, status int, err error)
	// Retried, when set, is called once for every Write that was sent more than once, with the result
	// the last attempt gave it (the Write's result).
	Retried func(table, result string)

	queue  chan beacon.Write
	wg     sync.WaitGroup
	mu     sync.Mutex
	closed bool
	// reserved is the queue room held by Reservations not yet committed or cancelled (under mu).
	reserved int
	// flights holds, per worker, the row it is sending (nil when idle); abandoned is set once Close
	// has given up, after which a worker sends nothing more.
	flights   []atomic.Pointer[flight]
	abandoned atomic.Bool
	// stop is the context every worker sends on; cancel ends it when Close gives up, cutting the
	// running POSTs short and keeping a retry from starting.
	stop   context.Context
	cancel context.CancelFunc
	// taken, when set (tests only), is called after a worker takes a row off the queue and before it
	// publishes the row as its flight.
	taken func()
}

// flight is one row a worker took off the queue. settled is won by whoever records the row's one
// result: the worker when its send ends, or Close when it gives up while the send is still running.
type flight struct {
	table   string
	rows    int
	settled atomic.Bool
}

// Abandoned is what Close gave up on when its grace period ended. Every row in it was counted as
// dropped.
type Abandoned struct {
	// Dropped is per table: the rows still queued (never sent) plus the rows inside a POST that was
	// still running (whatever that POST returns is never recorded).
	Dropped map[string]int
	// InFlight is how many of those were inside a running POST.
	InFlight int
}

// Total is the number of rows Close gave up on.
func (a Abandoned) Total() int {
	n := 0
	for _, v := range a.Dropped {
		n += v
	}
	return n
}

// Start starts workers draining a queue of the given size.
func (c *Client) Start(workers, queue int) {
	c.queue = make(chan beacon.Write, max(queue, 1))
	c.flights = make([]atomic.Pointer[flight], max(workers, 1))
	c.stop, c.cancel = context.WithCancel(context.Background())
	for i := range c.flights {
		c.wg.Add(1)
		go func(slot *atomic.Pointer[flight]) {
			defer c.wg.Done()
			for w := range c.queue {
				if c.taken != nil {
					c.taken()
				}
				f := &flight{table: w.Table, rows: RowCount(w)}
				slot.Store(f)
				// Close stores abandoned before it reads the slots and this reads it after the Store,
				// so a row taken in the instant Close gives up is seen by Close, by this check, or by
				// both; settled keeps it to one count.
				if c.abandoned.Load() {
					if f.settled.CompareAndSwap(false, true) {
						c.record(w, ResultDropped)
					}
					slot.Store(nil)
					continue
				}
				start := time.Now()
				// Close settles this row before it cancels stop (it sees the flight stored above, or
				// this worker saw abandoned), so a send cut short by stop is never what gets recorded.
				result := c.Send(c.stop, w)
				if f.settled.CompareAndSwap(false, true) {
					if c.Observe != nil {
						c.Observe(w.Table, time.Since(start))
					}
					c.record(w, result)
				}
				slot.Store(nil)
			}
		}(&c.flights[i])
	}
}

// RowCount is the number of rows w carries: Write.Rows, and 1 when it is unset (a tracker row).
func RowCount(w beacon.Write) int { return max(w.Rows, 1) }

// record counts one Write's result: once under Record, and its rows under RecordRows.
func (c *Client) record(w beacon.Write, result string) {
	c.recordRows(w.Table, RowCount(w), result)
}

func (c *Client) recordRows(table string, rows int, result string) {
	if c.Record != nil {
		c.Record(table, result)
	}
	if c.RecordRows != nil {
		c.RecordRows(table, result, rows)
	}
}

// Enqueue queues a row without blocking; false (and a `dropped` count) when the queue is full or the
// client is closed.
//
// It holds the write lock, as every send to the queue does (EnqueueAll, Commit): under a read lock two
// calls could both pass the room check below and the second would take room a Reservation holds.
// With every send under the write lock, len(queue)+reserved <= cap(queue) holds whenever the lock is
// free (the workers only take rows off), which is what lets Commit send without ever blocking. The
// critical section is one non-blocking send.
func (c *Client) Enqueue(w beacon.Write) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	// Room held by a Reservation is not this row's to take.
	if c.closed || len(c.queue)+c.reserved >= cap(c.queue) {
		c.record(w, ResultDropped)
		return false
	}
	select {
	case c.queue <- w:
		return true
	default:
		c.record(w, ResultDropped)
		return false
	}
}

// EnqueueAll queues every row of ws or none of them, without blocking: false when the client is
// closed or the queue has room for fewer than len(ws) rows, and then nothing is queued and nothing is
// counted (the caller hands the whole request to the Node app, which writes the rows). It holds the
// write lock, so no Enqueue or other EnqueueAll can queue a row between its room check and its
// sends; the workers only take rows off meanwhile, which only adds room, so no send below blocks.
func (c *Client) EnqueueAll(ws []beacon.Write) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || cap(c.queue)-len(c.queue)-c.reserved < len(ws) {
		return false
	}
	for _, w := range ws {
		c.queue <- w
	}
	return true
}

// Reservation is queue room held for a number of rows (Reserve): Commit queues them, Cancel gives the
// room back. Exactly one of the two is called.
type Reservation interface {
	Commit(ws []beacon.Write)
	Cancel()
}

// Reserve holds room for n rows without queuing anything, so a caller writing to several clients can
// queue to all of them or to none: false (nothing held, nothing counted) when the client is closed or
// the queue has room for fewer than n rows beside what is already held. Enqueue and EnqueueAll leave
// held room alone.
func (c *Client) Reserve(n int) (Reservation, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || cap(c.queue)-len(c.queue)-c.reserved < n {
		return nil, false
	}
	c.reserved += n
	return &reservation{c: c, n: n}, true
}

type reservation struct {
	c    *Client
	n    int
	done bool
}

// Commit queues the reserved rows (at most n: any beyond are dropped and counted). It never blocks:
// the room was held, and since every send to the queue checks held room under the write lock (see
// Enqueue), the queue has room for all n. Should a send ever find the queue full anyway, that row is
// dropped and counted rather than waited on, so Commit cannot stall the callers waiting on the lock.
// If the client closed after Reserve, the rows are counted as dropped, as Enqueue counts a row after
// Close.
func (r *reservation) Commit(ws []beacon.Write) {
	c := r.c
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.done {
		return
	}
	r.done = true
	c.reserved -= r.n
	for i, w := range ws {
		if c.closed || i >= r.n {
			c.record(w, ResultDropped)
			continue
		}
		select {
		case c.queue <- w:
		default:
			c.record(w, ResultDropped)
		}
	}
}

// Cancel gives the held room back.
func (r *reservation) Cancel() {
	c := r.c
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.done {
		return
	}
	r.done = true
	c.reserved -= r.n
}

// Depth is the number of rows waiting in the queue (not counting the ones being sent).
func (c *Client) Depth() int { return len(c.queue) }

// Close stops accepting rows and waits (until ctx ends) for the queued ones to be sent. When ctx
// ends first, every row still waiting is taken off the queue and every row inside a POST that is
// still running is given up on; each is counted as dropped (uncounted it would be a silent loss: the
// process exits before that POST ends) and returned per table, with ctx's error; then the running
// POSTs are cancelled, so a row counted as dropped starts no further attempt.
func (c *Client) Close(ctx context.Context) (Abandoned, error) {
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		close(c.queue)
	}
	c.mu.Unlock()
	done := make(chan struct{})
	go func() {
		c.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		c.cancel()
		return Abandoned{}, nil
	case <-ctx.Done():
		// When both are ready the select picks either; a drain that did finish is not a give-up.
		select {
		case <-done:
			c.cancel()
			return Abandoned{}, nil
		default:
		}
		a := Abandoned{Dropped: map[string]int{}}
		c.abandoned.Store(true)
		// The queue is closed, so this ends once it is empty; a worker finishing its POST takes the
		// next row in the meantime, and each row is received exactly once either way.
		for w := range c.queue {
			c.record(w, ResultDropped)
			a.Dropped[w.Table]++
		}
		for i := range c.flights {
			if f := c.flights[i].Load(); f != nil && f.settled.CompareAndSwap(false, true) {
				c.recordRows(f.table, f.rows, ResultDropped)
				a.Dropped[f.table]++
				a.InFlight++
			}
		}
		// Only now: every row a worker is sending has been settled above, so cancelling cannot turn a
		// send into a recorded result, it only stops the POST and any retry.
		c.cancel()
		return a, ctx.Err()
	}
}

func (c *Client) sleep(ctx context.Context, d time.Duration) {
	if c.Sleep != nil {
		c.Sleep(ctx, d)
		return
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

// Delay is backoffDelay(attempt - 2, {baseMs: 250, jitterMs: 250}) for attempt 2 and 3, given a
// jitter fraction in [0, 1).
func Delay(attempt int, jitter float64) time.Duration {
	return BaseDelay<<(attempt-2) + time.Duration(jitter*float64(BaseDelay))
}

// Send posts one row with sendWithRetry's policy and returns its result. Once ctx is cancelled it
// starts no further attempt and returns failed.
func (c *Client) Send(ctx context.Context, w beacon.Write) string {
	url := strings.TrimRight(c.BaseURL, "/") + "/track/" + w.Table
	if c.URL != nil {
		url = c.URL(w)
	}
	client := c.HTTP
	if client == nil {
		client = http.DefaultClient
	}
	attempts := MaxAttempts
	if c.Attempts > 0 {
		attempts = c.Attempts
	}
	sent := 0
	result := ResultFailed
	for attempt := 1; attempt <= attempts; attempt++ {
		if attempt > 1 {
			c.sleep(ctx, Delay(attempt, rand.Float64())) //nolint:gosec // G404: retry jitter, not a secret
		}
		// A cancelled ctx (Close gave up on this row) starts no further attempt.
		if ctx.Err() != nil {
			break
		}
		sent = attempt
		status, err := c.post(ctx, client, url, w.Body)
		if err == nil && status >= 200 && status < 300 {
			result = ResultOK
			break
		}
		if c.AttemptFailed != nil {
			c.AttemptFailed(w.Table, attempt, status, err)
		}
		if err == nil && status >= 400 && status < 500 {
			result = ResultRejected
			break
		}
	}
	if sent > 1 && c.Retried != nil {
		c.Retried(w.Table, result)
	}
	return result
}

func (c *Client) post(ctx context.Context, client *http.Client, url string, body []byte) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, AttemptTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.Prepare != nil {
		c.Prepare(req)
	}
	res, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer func() { _ = res.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	return res.StatusCode, nil
}
