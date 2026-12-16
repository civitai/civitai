package tracker

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/beacon-go/internal/beacon"
)

// The regression the 2026-12-02 ramp hit: one feedEvents insert answered by a transient 5xx was
// lost (result failed, no second attempt). The direct insert must be sent once more after a 5xx and
// the retry must go through, with the same body and the same URL (the dedup token is in the URL).
// Written against the API the base already has (NewClickHouse, Send), so it compiles there and goes
// red: one POST, result failed.
func TestClickHouseResendsOnceAfter5xx(t *testing.T) {
	var mu sync.Mutex
	var urls, bodies []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		urls, bodies = append(urls, r.URL.RawQuery), append(bodies, string(b))
		n := len(urls)
		mu.Unlock()
		if n == 1 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	cl := NewClickHouse(srv.URL, "u", "p", srv.Client())
	cl.Sleep = noSleep
	const body = `{"event":"click","sessionKey":"s"}`
	got := cl.Send(context.Background(), beacon.Write{Table: beacon.TableFeedEvents, Body: []byte(body), Rows: 1})
	mu.Lock()
	defer mu.Unlock()
	if got != ResultOK || len(urls) != 2 {
		t.Fatalf("result %s after %d POSTs, want ok after 2", got, len(urls))
	}
	if urls[0] != urls[1] || bodies[0] != body || bodies[1] != body {
		t.Fatalf("the retry differs from the first attempt:\n%s %q\n%s %q", urls[0], bodies[0], urls[1], bodies[1])
	}
}
