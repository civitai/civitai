package tracker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"syscall"
	"testing"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
)

// One attempt as the ClickHouse server saw it.
type chAttempt struct {
	token, dedup, viewDedup, body string
}

// chServer answers the i-th request (0-based) with plan[i]: a status, or 0 to cut the connection
// without an answer (a transport failure). Requests past the plan get a 200.
func chServer(t *testing.T, plan ...int) (*httptest.Server, func() []chAttempt) {
	t.Helper()
	var mu sync.Mutex
	var seen []chAttempt
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		q := r.URL.Query()
		mu.Lock()
		i := len(seen)
		seen = append(seen, chAttempt{q.Get(DedupTokenParam), q.Get("async_insert_deduplicate"),
			q.Get("deduplicate_blocks_in_dependent_materialized_views"), string(b)})
		mu.Unlock()
		status := 200
		if i < len(plan) {
			status = plan[i]
		}
		if status == 0 {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
			return
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(srv.Close)
	return srv, func() []chAttempt {
		mu.Lock()
		defer mu.Unlock()
		return append([]chAttempt(nil), seen...)
	}
}

type failedAttempt struct {
	table   string
	attempt int
	class   string
}

// A 5xx or a transport failure on the first attempt is sent exactly once more, with the SAME dedup
// token and body as the first (so a first attempt that was in fact applied is dropped as a duplicate
// by ClickHouse), and with deduplication on for the table and its materialized views. Every failed
// attempt is reported, and the retried insert counted once with its final result. A 4xx is never
// resent. Red at the base (one attempt, no token, no hooks).
func TestClickHouseRetry(t *testing.T) {
	const body = "{\"userId\":0,\"entityType\":\"Post\",\"entityId\":1}\n{\"userId\":0,\"entityType\":\"Post\",\"entityId\":2}"
	for _, c := range []struct {
		name    string
		plan    []int
		result  string
		posts   int
		failed  []failedAttempt
		retried string // the Retried result, "" when not retried
	}{
		{"5xx then ok", []int{503}, ResultOK, 2, []failedAttempt{{"impressions", 1, "http_503"}}, ResultOK},
		{"transport then ok", []int{0}, ResultOK, 2, []failedAttempt{{"impressions", 1, "eof"}}, ResultOK},
		{"5xx twice", []int{500, 502}, ResultFailed, 2,
			[]failedAttempt{{"impressions", 1, "http_500"}, {"impressions", 2, "http_502"}}, ResultFailed},
		{"5xx then 4xx", []int{503, 400}, ResultRejected, 2,
			[]failedAttempt{{"impressions", 1, "http_503"}, {"impressions", 2, "http_400"}}, ResultRejected},
		{"4xx", []int{400}, ResultRejected, 1, []failedAttempt{{"impressions", 1, "http_400"}}, ""},
		{"ok", nil, ResultOK, 1, nil, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			srv, seen := chServer(t, c.plan...)
			cl := NewClickHouse(srv.URL, "u", "p", srv.Client())
			cl.Sleep = noSleep
			var failed []failedAttempt
			var retried []string
			cl.AttemptFailed = func(table string, attempt, status int, err error) {
				failed = append(failed, failedAttempt{table, attempt, FailureClass(status, err)})
			}
			cl.Retried = func(table, result string) { retried = append(retried, table+":"+result) }

			got := cl.Send(context.Background(), beacon.Write{Table: beacon.TableImpressions, Body: []byte(body), Rows: 2})

			attempts := seen()
			if got != c.result || len(attempts) != c.posts {
				t.Fatalf("result %s after %d POSTs, want %s after %d", got, len(attempts), c.result, c.posts)
			}
			for i, a := range attempts {
				if a.token == "" || a.token != attempts[0].token || a.body != body || a.dedup != "1" || a.viewDedup != "1" {
					t.Fatalf("attempt %d: %+v (first token %q)", i+1, a, attempts[0].token)
				}
			}
			if fmt.Sprint(failed) != fmt.Sprint(c.failed) {
				t.Fatalf("failed attempts %v, want %v", failed, c.failed)
			}
			want := []string{}
			if c.retried != "" {
				want = append(want, "impressions:"+c.retried)
			}
			if fmt.Sprint(retried) != fmt.Sprint(want) {
				t.Fatalf("retried %v, want %v", retried, want)
			}
		})
	}
}

// Two different inserts never share a token, even with identical rows: deduplication only ever drops
// a resend of the same insert, never a second insert that happens to carry the same rows.
func TestClickHouseTokenPerInsert(t *testing.T) {
	srv, seen := chServer(t)
	cl := NewClickHouse(srv.URL, "u", "p", srv.Client())
	w := beacon.Write{Table: beacon.TableFeedEvents, Body: []byte(`{"time":"x"}`)}
	for range 3 {
		if got := cl.Send(context.Background(), w); got != ResultOK {
			t.Fatal(got)
		}
	}
	a := seen()
	if len(a) != 3 || a[0].token == "" || a[0].token == a[1].token || a[1].token == a[2].token || a[0].token == a[2].token {
		t.Fatalf("tokens %q %q %q", a[0].token, a[1].token, a[2].token)
	}
}

// A shutdown that cancels the send starts no retry and reports no retry.
func TestClickHouseNoRetryAfterCancel(t *testing.T) {
	srv, seen := chServer(t, 503)
	cl := NewClickHouse(srv.URL, "u", "p", srv.Client())
	cl.Sleep = noSleep
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// Close gives up right after the first attempt failed.
	cl.AttemptFailed = func(string, int, int, error) { cancel() }
	retried := 0
	cl.Retried = func(string, string) { retried++ }
	if got := cl.Send(ctx, beacon.Write{Table: beacon.TableImpressions, Body: []byte("{}")}); got != ResultFailed || len(seen()) != 1 || retried != 0 {
		t.Fatalf("result %s, %d POSTs, %d retried", got, len(seen()), retried)
	}
}

// The failure class names the status or the transport error, never the error's text.
func TestFailureClass(t *testing.T) {
	refused := &net.OpError{Op: "dial", Err: &osSyscallError{syscall.ECONNREFUSED}}
	for _, c := range []struct {
		status int
		err    error
		want   string
	}{
		{503, nil, "http_503"},
		{400, nil, "http_400"},
		{0, context.Canceled, "canceled"},
		{0, fmt.Errorf("Post \"http://h/?query=secret\": %w", context.DeadlineExceeded), "timeout"},
		{0, &net.DNSError{Err: "no such host", Name: "h"}, "dns"},
		{0, refused, "conn_refused"},
		{0, fmt.Errorf("x: %w", syscall.ECONNRESET), "conn_reset"},
		{0, fmt.Errorf("x: %w", io.EOF), "eof"},
		{0, errors.New("Post \"http://h/?query=secret\": something"), "transport_other"},
	} {
		if got := FailureClass(c.status, c.err); got != c.want {
			t.Errorf("FailureClass(%d, %v) = %q, want %q", c.status, c.err, got, c.want)
		}
	}
}

// osSyscallError wraps an errno as os.SyscallError does, without importing os.
type osSyscallError struct{ err error }

func (e *osSyscallError) Error() string { return "connect: " + e.err.Error() }
func (e *osSyscallError) Unwrap() error { return e.err }
