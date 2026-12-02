package authhub

import (
	"context"
	"errors"
	"testing"
	"time"
)

const testServiceToken = "svc-secret-delta-echo"

// The request is getSessionUserById's (packages/civitai-auth/src/session-client.ts:227-230): GET
// `{base}/api/auth/identity?userId=<id>` with `authorization: Bearer <AUTH_INTERNAL_TOKEN>`; base is
// hubFetchBase's, trailing slashes stripped (hub.ts).
func TestByIDRequestShape(t *testing.T) {
	h := newHub(t, 200, `{"id":6613,"username":"key-owner-r","browsingLevel":31}`)
	c := &ByID{Base: h.srv.URL + "//", Token: testServiceToken, HTTP: h.srv.Client()}
	u, err := c.Identity(context.Background(), 6613)
	if err != nil {
		t.Fatalf("Identity: %v", err)
	}
	if got := h.hits.Load(); got != 1 {
		t.Fatalf("hub requests = %d, want 1", got)
	}
	method, path, query, auth := h.seen()
	if method != "GET" || path != "/api/auth/identity" || query != "userId=6613" {
		t.Fatalf("request %s %s?%s, want GET /api/auth/identity?userId=6613", method, path, query)
	}
	if auth != "Bearer svc-secret-delta-echo" {
		t.Fatalf("Authorization = %q, want %q", auth, "Bearer svc-secret-delta-echo")
	}
	if u["id"] != float64(6613) || u["username"] != "key-owner-r" || u["browsingLevel"] != float64(31) {
		t.Fatalf("user = %v, want the hub's body", u)
	}
}

// Without a base or a secret nothing is fetched (getSessionUserById returns before hubFetch when
// AUTH_INTERNAL_TOKEN is unset; hubFetch throws when no hub is configured).
func TestByIDUnconfigured(t *testing.T) {
	h := newHub(t, 200, `{"id":1}`)
	for _, c := range []*ByID{
		{Base: "", Token: testServiceToken, HTTP: h.srv.Client()},
		{Base: "/", Token: testServiceToken, HTTP: h.srv.Client()},
		{Base: h.srv.URL, Token: "", HTTP: h.srv.Client()},
	} {
		if _, err := c.Identity(context.Background(), 1); !errors.Is(err, ErrUnconfigured) {
			t.Errorf("base %q token set %v: err %v, want ErrUnconfigured", c.Base, c.Token != "", err)
		}
	}
	if got := h.hits.Load(); got != 0 {
		t.Fatalf("hub requests = %d, want 0", got)
	}
}

// A 404 and a JSON null are the hub saying there is no such user (ErrNoUser); every other failure is
// not, and is not ErrNoUser.
func TestByIDFailures(t *testing.T) {
	for _, c := range []struct {
		name    string
		status  int
		body    string
		noUser  bool
		status2 int // the *StatusError's status; 0 = none
	}{
		{"404", 404, `{"error":"not_found"}`, true, 404},
		{"null body", 200, `null`, true, 0},
		{"401 (secret refused)", 401, `{"error":"unauthorized"}`, false, 401},
		{"400", 400, `{"error":"bad_request"}`, false, 400},
		{"500", 500, `{"error":"boom"}`, false, 500},
		{"503", 503, ``, false, 503},
		{"malformed JSON", 200, `{"id":7`, false, 0},
		{"array body", 200, `[1,2]`, false, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newHub(t, c.status, c.body)
			b := &ByID{Base: h.srv.URL, Token: testServiceToken, HTTP: h.srv.Client()}
			u, err := b.Identity(context.Background(), 77)
			if err == nil || u != nil {
				t.Fatalf("got %v, %v; want an error", u, err)
			}
			if errors.Is(err, ErrNoUser) != c.noUser {
				t.Fatalf("ErrNoUser = %v (%v), want %v", errors.Is(err, ErrNoUser), err, c.noUser)
			}
			var se *StatusError
			got := 0
			if errors.As(err, &se) {
				got = se.Status
			}
			if got != c.status2 {
				t.Fatalf("status %d, want %d", got, c.status2)
			}
		})
	}
}

// The fetch is bounded by Timeout and the timeout is not ErrNoUser.
func TestByIDTimeout(t *testing.T) {
	h := newHub(t, 200, `{"id":9}`)
	h.set(2*time.Second, nil)
	b := &ByID{Base: h.srv.URL, Token: testServiceToken, HTTP: h.srv.Client(), Timeout: 50 * time.Millisecond}
	start := time.Now()
	_, err := b.Identity(context.Background(), 9)
	if err == nil || errors.Is(err, ErrNoUser) {
		t.Fatalf("err %v, want a timeout that is not ErrNoUser", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("took %v, want about the 50ms timeout", d)
	}
}

// Concurrent reads of one id share one request (inflightById); another id gets its own.
func TestByIDSingleFlight(t *testing.T) {
	h := newHub(t, 200, `{"id":31}`)
	gate := make(chan struct{})
	h.set(0, gate)
	b := &ByID{Base: h.srv.URL, Token: testServiceToken, HTTP: h.srv.Client()}
	const n = 5
	errs := make(chan error, n)
	for range n {
		go func() {
			_, err := b.Identity(context.Background(), 31)
			errs <- err
		}()
	}
	waitFor(t, "the callers to join one fetch", func() bool { return b.joined.Load() == n-1 })
	close(gate)
	for range n {
		if err := <-errs; err != nil {
			t.Fatalf("Identity: %v", err)
		}
	}
	if got := h.hits.Load(); got != 1 {
		t.Fatalf("hub requests = %d, want 1", got)
	}
	if _, err := b.Identity(context.Background(), 32); err != nil {
		t.Fatalf("Identity(32): %v", err)
	}
	if _, _, query, _ := h.seen(); h.hits.Load() != 2 || query != "userId=32" {
		t.Fatalf("hits %d query %q, want a second request for userId=32", h.hits.Load(), query)
	}
}
