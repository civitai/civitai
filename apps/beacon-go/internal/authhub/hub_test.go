package authhub

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// hub is a test auth hub: it records each request and answers with status and body.
type hub struct {
	srv    *httptest.Server
	hits   atomic.Int32
	mu     sync.Mutex
	method string
	path   string
	query  string
	auth   string
	status int
	body   string
	delay  time.Duration
	gate   chan struct{} // when set, each request waits for it to close
}

func newHub(t *testing.T, status int, body string) *hub {
	t.Helper()
	h := &hub{status: status, body: body}
	h.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.hits.Add(1)
		h.mu.Lock()
		h.method, h.path, h.query, h.auth = r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization")
		status, body, delay, gate := h.status, h.body, h.delay, h.gate
		h.mu.Unlock()
		if gate != nil {
			<-gate
		}
		if delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(h.srv.Close)
	return h
}

// seen is the last request's method, path, query and Authorization header.
func (h *hub) seen() (method, path, query, auth string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.method, h.path, h.query, h.auth
}

func (h *hub) set(delay time.Duration, gate chan struct{}) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.delay, h.gate = delay, gate
}

const (
	testIssuer = "https://hub-issuer.example.test"
	testToken  = "tok-alpha.bravo.charlie"
)

// The request is fetchIdentity's (packages/civitai-auth/src/session-client.ts:357-365): GET
// `{base}/api/auth/identity`, no query, `authorization: Bearer <token>`; base is AUTH_HUB_INTERNAL_URL
// with its trailing slashes stripped (session-client.ts:179, :357).
func TestIdentityRequestShape(t *testing.T) {
	h := newHub(t, 200, `{"id":4417,"username":"hub-user-q"}`)
	c := &Client{Issuer: testIssuer, InternalURL: h.srv.URL + "//", HTTP: h.srv.Client()}
	u, err := c.Identity(context.Background(), 4417, testIssuer, testToken)
	if err != nil {
		t.Fatalf("Identity: %v", err)
	}
	if got := h.hits.Load(); got != 1 {
		t.Fatalf("hub requests = %d, want 1", got)
	}
	method, path, query, auth := h.seen()
	if method != "GET" || path != "/api/auth/identity" || query != "" {
		t.Fatalf("request %s %s?%s, want GET /api/auth/identity with no query", method, path, query)
	}
	if auth != "Bearer tok-alpha.bravo.charlie" {
		t.Fatalf("Authorization = %q, want %q", auth, "Bearer tok-alpha.bravo.charlie")
	}
	if u["id"] != float64(4417) || u["username"] != "hub-user-q" {
		t.Fatalf("user = %v, want the hub's body", u)
	}
}

// Without AUTH_HUB_INTERNAL_URL the fetch goes to the token's issuer, trailing slashes stripped
// (session-client.ts:179 `?? baseUrl`, trustedHubBase's return at :345).
func TestIdentityWithoutInternalURLFetchesTheIssuer(t *testing.T) {
	h := newHub(t, 200, `{"id":5521}`)
	c := &Client{Issuer: h.srv.URL, HTTP: h.srv.Client()}
	if _, err := c.Identity(context.Background(), 5521, h.srv.URL+"/", testToken); err != nil {
		t.Fatalf("Identity: %v", err)
	}
	if _, path, _, _ := h.seen(); h.hits.Load() != 1 || path != "/api/auth/identity" {
		t.Fatalf("hits %d path %q, want 1 request to /api/auth/identity", h.hits.Load(), path)
	}
}

// A token issuer whose origin is neither AUTH_JWT_ISSUER's nor AUTH_JWKS_URI's is never fetched from:
// Node resolves `invalid` without a request (session-client.ts:172, :181, trustedHubBase :344). The
// JWKS origin alone is trusted (:336).
func TestIdentityUntrustedIssuer(t *testing.T) {
	h := newHub(t, 200, `{"id":6630}`)
	c := &Client{Issuer: testIssuer, InternalURL: h.srv.URL, HTTP: h.srv.Client()}
	_, err := c.Identity(context.Background(), 6630, "https://elsewhere.example.test", testToken)
	if Reason(err) != ReasonInvalid || !errors.Is(err, ErrInvalid) {
		t.Fatalf("err = %v (reason %q), want %q", err, Reason(err), ReasonInvalid)
	}
	if got := h.hits.Load(); got != 0 {
		t.Fatalf("hub requests = %d, want 0", got)
	}
	c = &Client{JWKSURI: "https://jwks-only.example.test/.well-known/jwks.json", InternalURL: h.srv.URL, HTTP: h.srv.Client()}
	if _, err := c.Identity(context.Background(), 6630, "https://JWKS-only.example.test:443/", testToken); err != nil {
		t.Fatalf("JWKS-origin issuer: %v", err)
	}
	if got := h.hits.Load(); got != 1 {
		t.Fatalf("hub requests = %d, want 1 (positive control)", got)
	}
}

// Each hub answer and the reason Node gives it (session-client.ts:366-368, :187-193).
func TestIdentityFailures(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   string
	}{
		{"401", 401, `{"error":"unauthorized"}`, ReasonInvalid},    // :366
		{"404", 404, `{"error":"not_found"}`, ReasonInvalid},       // :366
		{"null body", 200, `null`, ReasonInvalid},                  // :187 user null → INVALID
		{"500", 500, `{"error":"boom"}`, ReasonUnavailable},        // :367
		{"503", 503, ``, ReasonUnavailable},                        // :367
		{"400", 400, `{"error":"bad_request"}`, ReasonUnavailable}, // :367
		{"malformed JSON", 200, `{"id":7741,`, ReasonUnavailable},  // :368 res.json() throws
		{"empty 204", 204, ``, ReasonUnavailable},                  // :368 res.json() throws
		{"array body", 200, `[7741]`, ReasonUnavailable},
		{"string body", 200, `"user-7741"`, ReasonUnavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHub(t, tc.status, tc.body)
			c := &Client{Issuer: testIssuer, InternalURL: h.srv.URL, HTTP: h.srv.Client()}
			u, err := c.Identity(context.Background(), 7741, testIssuer, testToken)
			if u != nil || Reason(err) != tc.want {
				t.Fatalf("got %v, %v (reason %q); want reason %q", u, err, Reason(err), tc.want)
			}
			if got := h.hits.Load(); got != 1 {
				t.Fatalf("hub requests = %d, want 1", got)
			}
			var se *StatusError
			if isStatus := errors.As(err, &se); isStatus != (tc.status < 200 || tc.status > 299) || (isStatus && se.HTTPStatus() != tc.status) {
				t.Fatalf("err %v: StatusError %v, want one carrying %d only for a non-2xx status", err, se, tc.status)
			}
		})
	}
}

// Without its own HTTP client, a hub's redirect is not followed: the token reaches no other host, and
// the 3xx is a non-2xx answer (unavailable, carrying its status).
func TestIdentityDefaultClientFollowsNoRedirect(t *testing.T) {
	target := newHub(t, 200, `{"id":6631}`)
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.srv.URL+"/api/auth/identity", http.StatusFound)
	}))
	t.Cleanup(redirect.Close)
	c := &Client{Issuer: testIssuer, InternalURL: redirect.URL}
	u, err := c.Identity(context.Background(), 6631, testIssuer, testToken)
	var se *StatusError
	if u != nil || Reason(err) != ReasonUnavailable || !errors.As(err, &se) || se.HTTPStatus() != http.StatusFound {
		t.Fatalf("got %v, %v; want unavailable with status 302", u, err)
	}
	if got := target.hits.Load(); got != 0 {
		t.Fatalf("the redirect target got %d requests, want 0", got)
	}
	// Positive control: the same target answers a direct fetch.
	c = &Client{Issuer: testIssuer, InternalURL: target.srv.URL}
	if u, err := c.Identity(context.Background(), 6631, testIssuer, testToken); err != nil || u["id"] != float64(6631) || target.hits.Load() != 1 {
		t.Fatalf("direct fetch: %v, %v, hits %d", u, err, target.hits.Load())
	}
}

// A hub slower than the timeout is `unavailable` (AbortSignal.timeout, session-client.ts:364, :188-193).
func TestIdentityTimeout(t *testing.T) {
	h := newHub(t, 200, `{"id":8852}`)
	h.set(2*time.Second, nil)
	c := &Client{Issuer: testIssuer, InternalURL: h.srv.URL, HTTP: h.srv.Client(), Timeout: 40 * time.Millisecond}
	start := time.Now()
	u, err := c.Identity(context.Background(), 8852, testIssuer, testToken)
	if u != nil || Reason(err) != ReasonUnavailable || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("got %v, %v; want a deadline error (unavailable)", u, err)
	}
	if took := time.Since(start); took > time.Second {
		t.Fatalf("took %v, want about the 40ms timeout", took)
	}
}

// IDENTITY_FETCH_TIMEOUT_MS = 1500 (session-client.ts:351).
func TestDefaultTimeout(t *testing.T) {
	if DefaultTimeout != 1500*time.Millisecond {
		t.Fatalf("DefaultTimeout = %v, want 1.5s", DefaultTimeout)
	}
}

// A body past the read bound is `unavailable`, never a truncated user.
func TestIdentityOversizedBody(t *testing.T) {
	big := `{"id":1204,"pad":"` + strings.Repeat("p", maxBody) + `"}`
	h := newHub(t, 200, big)
	c := &Client{Issuer: testIssuer, InternalURL: h.srv.URL, HTTP: h.srv.Client()}
	if u, err := c.Identity(context.Background(), 1204, testIssuer, testToken); u != nil || Reason(err) != ReasonUnavailable {
		t.Fatalf("got %v, %v; want unavailable", u, err)
	}
}

// A transport error (nothing listening) is `unavailable` (session-client.ts:188-193).
func TestIdentityTransportError(t *testing.T) {
	h := newHub(t, 200, `{"id":9963}`)
	url := h.srv.URL
	h.srv.Close()
	c := &Client{Issuer: testIssuer, InternalURL: url}
	if _, err := c.Identity(context.Background(), 9963, testIssuer, testToken); Reason(err) != ReasonUnavailable {
		t.Fatalf("err = %v, want unavailable", err)
	}
}

// Concurrent misses for one user share one fetch (session-client.ts:168-169, :194-195); another user
// gets its own.
func TestIdentitySingleFlight(t *testing.T) {
	h := newHub(t, 200, `{"id":3108,"username":"shared-r"}`)
	gate := make(chan struct{})
	h.set(0, gate)
	c := &Client{Issuer: testIssuer, InternalURL: h.srv.URL, HTTP: h.srv.Client()}
	type result struct {
		u   map[string]any
		err error
	}
	first, second := make(chan result, 1), make(chan result, 1)
	go func() {
		u, err := c.Identity(context.Background(), 3108, testIssuer, testToken)
		first <- result{u, err}
	}()
	waitFor(t, "the first fetch to reach the hub", func() bool { return h.hits.Load() == 1 })
	go func() {
		u, err := c.Identity(context.Background(), 3108, testIssuer, testToken)
		second <- result{u, err}
	}()
	waitFor(t, "the second caller to join", func() bool { return c.joined.Load() == 1 })
	close(gate)
	for _, ch := range []chan result{first, second} {
		r := <-ch
		if r.err != nil || r.u["username"] != "shared-r" {
			t.Fatalf("got %v, %v; want the shared user", r.u, r.err)
		}
	}
	if got := h.hits.Load(); got != 1 {
		t.Fatalf("hub requests = %d, want 1", got)
	}
	// Once done, the next miss fetches again.
	if _, err := c.Identity(context.Background(), 3108, testIssuer, testToken); err != nil {
		t.Fatal(err)
	}
	if got := h.hits.Load(); got != 2 {
		t.Fatalf("hub requests = %d, want 2", got)
	}
}

// A caller whose context ends stops waiting without failing the fetch another caller shares.
func TestIdentityCallerCancelDoesNotFailTheSharedFetch(t *testing.T) {
	h := newHub(t, 200, `{"id":2297}`)
	gate := make(chan struct{})
	h.set(0, gate)
	c := &Client{Issuer: testIssuer, InternalURL: h.srv.URL, HTTP: h.srv.Client()}
	ctx, cancel := context.WithCancel(context.Background())
	firstErr := make(chan error, 1)
	go func() {
		_, err := c.Identity(ctx, 2297, testIssuer, testToken)
		firstErr <- err
	}()
	waitFor(t, "the first fetch to reach the hub", func() bool { return h.hits.Load() == 1 })
	second := make(chan error, 1)
	go func() {
		_, err := c.Identity(context.Background(), 2297, testIssuer, testToken)
		second <- err
	}()
	waitFor(t, "the second caller to join", func() bool { return c.joined.Load() == 1 })
	cancel()
	if err := <-firstErr; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled caller: %v, want context.Canceled", err)
	}
	close(gate)
	if err := <-second; err != nil {
		t.Fatalf("joined caller: %v, want the user", err)
	}
}

func TestOrigin(t *testing.T) {
	cases := map[string]string{
		"https://Auth.Example.test/path?q=1": "https://auth.example.test",
		"https://auth.example.test:443":      "https://auth.example.test",
		"http://auth.example.test:80/":       "http://auth.example.test",
		"http://auth.example.test:3000":      "http://auth.example.test:3000",
		"HTTPS://auth.example.test:8443/x":   "https://auth.example.test:8443",
		"http://[::1]:5173":                  "http://[::1]:5173",
		"auth.example.test":                  "",
		"/relative":                          "",
		"ftp://auth.example.test":            "",
		"":                                   "",
	}
	for in, want := range cases {
		if got := origin(in); got != want {
			t.Errorf("origin(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestReason(t *testing.T) {
	if Reason(nil) != "" || Reason(errors.New("x")) != ReasonUnavailable || Reason(ErrInvalid) != ReasonInvalid {
		t.Fatal("Reason misclassifies")
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}
