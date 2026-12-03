package flipt

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// BooleanFor sends the entity id and the context as given (Node's isFlipt(flag, entityId, context));
// Boolean is it for the global entity with an empty context.
func TestBooleanForRequest(t *testing.T) {
	f := &fakeFlipt{flags: map[string]bool{"lead-flag": true}}
	srv := f.serve(t)
	c, err := New(Config{URL: srv.URL, ClientToken: "tok-2", Environment: "env-y"})
	if err != nil {
		t.Fatal(err)
	}
	on, err := c.BooleanFor(context.Background(), "lead-flag", "4101", map[string]string{"userId": "4101", "tier": "gold"})
	if err != nil || !on {
		t.Fatalf("BooleanFor = %v, %v; want true", on, err)
	}
	if len(f.reqs) != 1 {
		t.Fatalf("%d requests, want 1", len(f.reqs))
	}
	want := map[string]any{"namespaceKey": "default", "flagKey": "lead-flag", "entityId": "4101",
		"context": map[string]any{"userId": "4101", "tier": "gold"}}
	if got := f.reqs[0]; !reflect.DeepEqual(got.body, want) || got.path != "/evaluate/v1/boolean" ||
		got.auth != "Bearer tok-2" || got.env != "env-y" {
		t.Fatalf("request %+v, want body %v", got, want)
	}
	if _, err := c.BooleanFor(context.Background(), "lead-flag", "4102", nil); err != nil {
		t.Fatal(err)
	}
	if got := f.reqs[1].body["context"]; !reflect.DeepEqual(got, map[string]any{}) {
		t.Fatalf("nil context sent as %#v, want {}", got)
	}
}

// A flag Flipt does not know is an error (ErrFlagNotFound), not off: the caller fails closed.
func TestUserFlagNotFoundIsAnError(t *testing.T) {
	f := &fakeFlipt{flags: map[string]bool{}}
	srv := f.serve(t)
	c, err := New(Config{URL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if on, err := NewUserFlag(c, "missing-flag").Enabled(context.Background(), "4101", nil); on || !errors.Is(err, ErrFlagNotFound) {
		t.Fatalf("unknown flag: %v, %v; want ErrFlagNotFound", on, err)
	}
	f.setCode(http.StatusInternalServerError)
	if _, err := NewUserFlag(c, "missing-flag").Enabled(context.Background(), "4101", nil); err == nil {
		t.Fatal("a 500 answered without an error")
	}
}

// The client's own per-read timeout (Config.Timeout) is a Flipt failure, not the caller's: it backs
// off, and the next viewer within Backoff is answered without a request.
func TestUserFlagClientTimeoutBacksOff(t *testing.T) {
	var hits atomic.Int32
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	// Cleanups run last-registered first: the handler is released, then the server closes.
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	c, err := New(Config{URL: srv.URL, Timeout: 30 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	f := NewUserFlag(c, "lead-flag")
	if _, err := f.Enabled(context.Background(), "4101", nil); err == nil || errors.Is(err, fliptuser.ErrBackoff) {
		t.Fatalf("slow server: %v, want the timeout", err)
	}
	if _, err := f.Enabled(context.Background(), "5202", nil); !errors.Is(err, fliptuser.ErrBackoff) {
		t.Fatalf("next viewer after the timeout: %v, want ErrBackoff", err)
	}
	if n := hits.Load(); n != 1 {
		t.Fatalf("server asked %d times, want 1", n)
	}
}

// UserFlags asks Flipt for each flag by its own name and caches each flag's answers apart: the same
// viewer on two flags is two reads, the same flag again none.
func TestUserFlagsPerFlag(t *testing.T) {
	f := &fakeFlipt{flags: map[string]bool{"flag-a": true, "flag-b": false}}
	srv := f.serve(t)
	c, err := New(Config{URL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	u := NewUserFlags(c)
	evalCtx := map[string]string{"userId": "4101", "isModerator": "false"}
	for _, step := range []struct {
		flag string
		want bool
		reqs int
	}{{"flag-a", true, 1}, {"flag-b", false, 2}, {"flag-a", true, 2}, {"flag-b", false, 2}} {
		on, err := u.Enabled(context.Background(), step.flag, "4101", evalCtx)
		if err != nil || on != step.want || len(f.reqs) != step.reqs {
			t.Fatalf("%s: %v, %v after %d requests; want %v after %d", step.flag, on, err, len(f.reqs), step.want, step.reqs)
		}
	}
	if got := f.reqs[1].body["flagKey"]; got != "flag-b" {
		t.Fatalf("second read asked for %v, want flag-b", got)
	}
}
