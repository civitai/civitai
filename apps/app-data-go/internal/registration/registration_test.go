package registration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/app-data-go/internal/registration"
)

// THE REGISTRATION LOOP against a fake adapter that keeps registrations as the registry adapter does
// (src/server/registry-adapter/registrations.ts): a registration is OWNED BY ITS CLIENT; a PUT reads
// the record, then writes it compare-and-set on (lease id, last heartbeat), keeping the lease when the
// client's record is live and minting one otherwise; a PUT while another client's record is live is
// 409; a heartbeat renews only the current lease, else 404.

const (
	urn        = registration.URN
	ourClient  = "app-data-go-service"
	ourToken   = "SVC-TOKEN-7c1e"   //nolint:gosec // G101: a synthetic test fixture, not a credential
	otherToken = "OTHER-TOKEN-02bd" //nolint:gosec // G101: a synthetic test fixture, not a credential
	// heartbeatSeconds the fake answers: not the package default, so a loop that ignores the answer
	// shows.
	answeredHeartbeat = 45
)

type record struct {
	client, lease, body string
	beat                int
}

type call struct {
	method, path, auth string
	body               []byte
}

type fakeAdapter struct {
	t   *testing.T
	srv *httptest.Server

	mu       sync.Mutex
	rec      *record
	clients  map[string]string // token → client id; a token not here is 401
	forbid   map[string]string // token → a 403 message
	status   map[string]int    // method → a status to answer instead (with refuse)
	refuse   string            // the message of that answer
	down     bool              // drop every connection unanswered
	minted   int               // leases minted
	calls    []call
	gate     chan struct{} // PUTs that read no record wait here (the race), until `racers` have read
	racers   int
	arrivals int
}

func newFake(t *testing.T) *fakeAdapter {
	f := &fakeAdapter{t: t, clients: map[string]string{ourToken: ourClient, otherToken: "someone-else"},
		forbid: map[string]string{}, status: map[string]int{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeAdapter) endpoint() string { return f.srv.URL + "/registrations/v1" }

func (f *fakeAdapter) answer(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func (f *fakeAdapter) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.calls = append(f.calls, call{r.Method, r.URL.Path, r.Header.Get("Authorization"), raw})
	down, forced := f.down, f.status[r.Method]
	f.mu.Unlock()
	if down {
		hj, _ := w.(http.Hijacker)
		conn, _, _ := hj.Hijack()
		_ = conn.Close()
		return
	}
	if forced != 0 {
		if forced/100 == 3 {
			w.Header().Set("Location", f.srv.URL+"/elsewhere")
		}
		f.answer(w, forced, map[string]string{"error": "refused", "message": f.refuse})
		return
	}
	tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	client, ok := f.clients[tok]
	if !ok {
		f.answer(w, 401, map[string]string{"error": "invalid_token", "message": "the token is not accepted"})
		return
	}
	if msg, no := f.forbid[tok]; no {
		f.answer(w, 403, map[string]string{"error": "forbidden", "message": msg})
		return
	}
	base := "/registrations/v1/services/" + urn
	switch {
	case r.Method == http.MethodPut && r.URL.Path == base:
		f.put(w, client, raw)
	case r.Method == http.MethodPost && r.URL.Path == base+"/heartbeat":
		f.heartbeat(w, client, raw)
	case r.Method == http.MethodDelete && r.URL.Path == base:
		f.mu.Lock()
		f.rec = nil
		f.mu.Unlock()
		w.WriteHeader(204)
	default:
		f.answer(w, 404, map[string]string{"error": "not_found", "message": "no route " + r.URL.Path})
	}
}

func (f *fakeAdapter) put(w http.ResponseWriter, client string, body []byte) {
	f.mu.Lock()
	var current *record
	if f.rec != nil {
		c := *f.rec
		current = &c
	}
	gate := f.gate
	if gate != nil && current == nil {
		f.arrivals++
		if f.arrivals == f.racers {
			close(gate)
			f.gate = nil
		}
	}
	f.mu.Unlock()
	if gate != nil && current == nil {
		select {
		case <-gate:
		case <-time.After(5 * time.Second):
			f.t.Error("the second PUT never came")
		}
	}
	if current != nil && current.client != client {
		f.answer(w, 409, map[string]string{"error": "conflict", "message": "this URN is registered by another client"})
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	// Compare-and-set on the version read.
	if (current == nil) != (f.rec == nil) || (current != nil && (current.lease != f.rec.lease || current.beat != f.rec.beat)) {
		f.answer(w, 409, map[string]string{"error": "conflict", "message": "the registration changed concurrently; retry"})
		return
	}
	status := 200
	next := record{client: client, body: string(body)}
	if current != nil {
		next.lease, next.beat = current.lease, current.beat+1
	} else {
		f.minted++
		next.lease, status = fmt.Sprintf("lease-%d", f.minted), 201
	}
	f.rec = &next
	f.answer(w, status, map[string]any{"urn": urn, "leaseId": next.lease, "leaseExpiresAt": "2030-01-01T00:00:00.000Z",
		"heartbeatSeconds": answeredHeartbeat, "ttlSeconds": 300})
}

func (f *fakeAdapter) heartbeat(w http.ResponseWriter, client string, body []byte) {
	var b struct {
		LeaseID string `json:"leaseId"`
	}
	_ = json.Unmarshal(body, &b)
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.rec == nil || f.rec.client != client || f.rec.lease != b.LeaseID {
		f.answer(w, 404, map[string]string{"error": "not_found", "message": "no such registration or lease; register again"})
		return
	}
	f.rec.beat++
	f.answer(w, 200, map[string]string{"leaseExpiresAt": "2030-01-01T00:00:00.000Z"})
}

// otherReplicaRegisters is another replica's PUT with no record: a new lease, minted for our client.
func (f *fakeAdapter) otherReplicaRegisters() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.minted++
	f.rec = &record{client: ourClient, lease: fmt.Sprintf("lease-%d", f.minted), body: "{}"}
}

// expire drops the record, as the adapter does with a lease that lapsed.
func (f *fakeAdapter) expire() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rec = nil
}

func (f *fakeAdapter) snapshot() ([]call, *record, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var rec *record
	if f.rec != nil {
		c := *f.rec
		rec = &c
	}
	return slices.Clone(f.calls), rec, f.minted
}

// replica is one running Registrar and what it did.
type replica struct {
	r    *registration.Registrar
	logs *syncBuf

	mu          sync.Mutex
	outcomes    []string
	waits       []time.Duration
	invalidated int
	tokens      []string
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// newReplica is a Registrar against f with the token from tokens (the next one after each
// Invalidate). Waits are recorded and not slept, and jitter is off, so they are exact.
func newReplica(f *fakeAdapter, tokens ...string) *replica {
	rep := &replica{logs: &syncBuf{}}
	body, err := registration.Body("https://apps.civitai.com/data/v1")
	if err != nil {
		f.t.Fatal(err)
	}
	rep.r = &registration.Registrar{
		Endpoint: f.endpoint(), URN: urn, Body: body,
		Token: func(context.Context) (string, error) {
			rep.mu.Lock()
			defer rep.mu.Unlock()
			tok := tokens[min(rep.invalidated, len(tokens)-1)]
			rep.tokens = append(rep.tokens, tok)
			return tok, nil
		},
		Invalidate: func() {
			rep.mu.Lock()
			defer rep.mu.Unlock()
			rep.invalidated++
		},
		HTTP: registration.NewHTTPClient(),
		Observe: func(o string) {
			rep.mu.Lock()
			defer rep.mu.Unlock()
			rep.outcomes = append(rep.outcomes, o)
		},
		Log:        slog.New(slog.NewJSONHandler(rep.logs, nil)),
		MinBackoff: time.Second, MaxBackoff: 10 * time.Second,
		Jitter: func(d time.Duration) time.Duration { return d },
	}
	return rep
}

// run runs the replica until stop holds after a wait (checked at each wait), then cancels it; it
// fails the test when stop never holds within 200 waits or 5 s.
func (rep *replica) run(t *testing.T, stop func() bool) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	rep.r.Sleep = func(ctx context.Context, d time.Duration) bool {
		rep.mu.Lock()
		rep.waits = append(rep.waits, d)
		n := len(rep.waits)
		rep.mu.Unlock()
		if stop() || n >= 200 {
			cancel()
		}
		return ctx.Err() == nil
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		rep.r.Run(ctx)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		cancel()
		<-done
		t.Fatal("the registrar did not stop")
	}
	if !stop() {
		t.Fatalf("stopped before the condition held; outcomes %v", rep.seen())
	}
}

func (rep *replica) seen() []string {
	rep.mu.Lock()
	defer rep.mu.Unlock()
	return slices.Clone(rep.outcomes)
}

func (rep *replica) count(outcome string) int {
	n := 0
	for _, o := range rep.seen() {
		if o == outcome {
			n++
		}
	}
	return n
}

func (rep *replica) waited() []time.Duration {
	rep.mu.Lock()
	defer rep.mu.Unlock()
	return slices.Clone(rep.waits)
}

func leaseOf(c call) string {
	var b struct {
		LeaseID string `json:"leaseId"`
	}
	_ = json.Unmarshal(c.body, &b)
	return b.LeaseID
}

func methods(calls []call) []string {
	out := make([]string, 0, len(calls))
	for _, c := range calls {
		out = append(out, c.method)
	}
	return out
}

func TestItRegistersThenRenewsAtTheAnsweredInterval(t *testing.T) {
	f := newFake(t)
	rep := newReplica(f, ourToken)
	rep.run(t, func() bool { return rep.count(registration.OutcomeRenewed) >= 3 })

	calls, rec, minted := f.snapshot()
	want, _ := registration.Body("https://apps.civitai.com/data/v1")
	if calls[0].method != http.MethodPut || !bytes.Equal(calls[0].body, want) || calls[0].auth != "Bearer "+ourToken {
		t.Fatalf("first call %s %q auth %q; want PUT of the body with the service token", calls[0].method, calls[0].body, calls[0].auth)
	}
	if got := methods(calls); !slices.Equal(got, []string{"PUT", "POST", "POST", "POST"}) {
		t.Fatalf("calls %v; want one PUT, then heartbeats only", got)
	}
	for _, c := range calls[1:] {
		if c.path != "/registrations/v1/services/"+urn+"/heartbeat" || leaseOf(c) != "lease-1" {
			t.Fatalf("heartbeat %s with lease %q; want lease-1", c.path, leaseOf(c))
		}
	}
	if minted != 1 || rec == nil || rec.lease != "lease-1" {
		t.Fatalf("minted %d, record %+v", minted, rec)
	}
	// Every wait after a success is the interval the adapter answered, not the default.
	for i, w := range rep.waited() {
		if w != answeredHeartbeat*time.Second {
			t.Fatalf("wait %d was %v; want %ds (heartbeatSeconds)", i, w, answeredHeartbeat)
		}
	}
	if got := rep.seen(); !slices.Equal(got, []string{"registered", "renewed", "renewed", "renewed"}) {
		t.Fatalf("outcomes %v", got)
	}
}

// 🔴 MANY REPLICAS: two replicas starting together race their PUTs; the adapter's compare-and-set
// refuses one 409, and its retry is answered the SAME lease. Afterwards both renew that one lease,
// no lease is ever minted again, and nothing is answered 404.
func TestTwoReplicasRacingShareOneLease(t *testing.T) {
	f := newFake(t)
	f.gate, f.racers = make(chan struct{}), 2
	a, b := newReplica(f, ourToken), newReplica(f, ourToken)
	var wg sync.WaitGroup
	for _, rep := range []*replica{a, b} {
		wg.Go(func() { rep.run(t, func() bool { return rep.count(registration.OutcomeRenewed) >= 5 }) })
	}
	wg.Wait()

	calls, rec, minted := f.snapshot()
	if minted != 1 {
		t.Fatalf("🔴 %d leases minted; want 1: a replica took the lease from the other", minted)
	}
	if conflicts := a.count(registration.OutcomeConflict) + b.count(registration.OutcomeConflict); conflicts != 1 {
		t.Fatalf("%d conflicts; want exactly the one race (a: %v, b: %v)", conflicts, a.seen(), b.seen())
	}
	for _, rep := range []*replica{a, b} {
		if rep.count(registration.OutcomeRegistered) != 1 || rep.count(registration.OutcomeLeaseLost) != 0 {
			t.Fatalf("🔴 a replica registered %d times, lost the lease %d times; want 1 and 0: %v",
				rep.count(registration.OutcomeRegistered), rep.count(registration.OutcomeLeaseLost), rep.seen())
		}
	}
	// The loser retried after the shortest backoff, not a heartbeat interval.
	loser := a
	if b.count(registration.OutcomeConflict) == 1 {
		loser = b
	}
	if w := loser.waited()[0]; w != time.Second {
		t.Fatalf("the loser waited %v after the 409; want 1s", w)
	}
	puts := 0
	for _, c := range calls {
		switch c.method {
		case http.MethodPut:
			puts++
		case http.MethodPost:
			if leaseOf(c) != "lease-1" {
				t.Fatalf("🔴 a heartbeat renewed %q; want the one lease lease-1", leaseOf(c))
			}
		default:
			t.Fatalf("🔴 a %s was sent", c.method)
		}
	}
	if puts != 3 || rec == nil || rec.lease != "lease-1" {
		t.Fatalf("%d PUTs (want 2 racing + 1 retry), record %+v", puts, rec)
	}
}

// 🔴 A lease the adapter dropped (lapsed): the heartbeat's 404 is followed AT ONCE by a PUT, and the
// replica renews the new lease from then on.
func TestALostLeaseIsRegisteredAgain(t *testing.T) {
	f := newFake(t)
	rep := newReplica(f, ourToken)
	rep.run(t, func() bool {
		if rep.count(registration.OutcomeRenewed) == 2 && rep.count(registration.OutcomeRegistered) == 1 {
			f.expire()
		}
		return rep.count(registration.OutcomeRegistered) == 2 && rep.count(registration.OutcomeRenewed) >= 4
	})
	if got := rep.seen()[:5]; !slices.Equal(got, []string{"registered", "renewed", "renewed", "lease_lost", "registered"}) {
		t.Fatalf("outcomes %v", got)
	}
	if w := rep.waited()[3]; w != 0 {
		t.Fatalf("waited %v after the 404; want 0 (register again at once)", w)
	}
	calls, _, minted := f.snapshot()
	if minted != 2 || leaseOf(calls[len(calls)-1]) != "lease-2" {
		t.Fatalf("minted %d, last heartbeat with %q; want lease-2", minted, leaseOf(calls[len(calls)-1]))
	}
}

// 🔴 A replica whose lease lapsed while ANOTHER replica already registered again: its heartbeat's 404
// is followed by a PUT that the adapter answers with the other replica's new lease (200, no third
// lease), which it renews from then on.
func TestAReplicaJoinsTheLeaseAnotherReplicaRegistered(t *testing.T) {
	f := newFake(t)
	a := newReplica(f, ourToken)
	var once sync.Once
	a.run(t, func() bool {
		if a.count(registration.OutcomeRenewed) == 1 && a.count(registration.OutcomeRegistered) == 1 {
			once.Do(func() {
				// lease-1 lapses, and another replica (same client) registers lease-2.
				f.expire()
				f.otherReplicaRegisters()
			})
		}
		return a.count(registration.OutcomeRegistered) == 2 && a.count(registration.OutcomeRenewed) >= 2
	})
	if got := a.seen(); !slices.Equal(got, []string{"registered", "renewed", "lease_lost", "registered", "renewed"}) {
		t.Fatalf("outcomes %v", got)
	}
	calls, rec, minted := f.snapshot()
	if minted != 2 || rec.lease != "lease-2" {
		t.Fatalf("🔴 minted %d, record %+v; want lease-2 kept (minted by the other replica)", minted, rec)
	}
	if last := calls[len(calls)-1]; last.method != http.MethodPost || leaseOf(last) != "lease-2" {
		t.Fatalf("a renews %s %q; want lease-2", last.method, leaseOf(last))
	}
}

// 🔴 Another CLIENT holds the URN: 409 every time, retried with a growing backoff, never forced and
// never deleted.
func TestAnotherClientsRegistrationIsNeverTaken(t *testing.T) {
	f := newFake(t)
	f.rec = &record{client: "someone-else", lease: "theirs", body: "{}"}
	rep := newReplica(f, ourToken)
	rep.run(t, func() bool { return rep.count(registration.OutcomeConflict) >= 6 })
	calls, rec, _ := f.snapshot()
	if rec == nil || rec.lease != "theirs" || rec.client != "someone-else" {
		t.Fatalf("🔴 their registration changed: %+v", rec)
	}
	for _, c := range calls {
		if c.method != http.MethodPut {
			t.Fatalf("🔴 a %s was sent", c.method)
		}
	}
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 10 * time.Second, 10 * time.Second}
	if got := rep.waited(); !slices.Equal(got, want) {
		t.Fatalf("waits %v; want %v (doubling, capped)", got, want)
	}
	if !strings.Contains(rep.logs.String(), "registered by another client") {
		t.Fatalf("the adapter's reason is not logged: %s", rep.logs)
	}
}

// A 401 drops the token, so the retry carries a newly minted one.
func TestA401DropsTheToken(t *testing.T) {
	f := newFake(t)
	rep := newReplica(f, "EXPIRED-TOKEN-55aa", ourToken)
	rep.run(t, func() bool { return rep.count(registration.OutcomeRegistered) == 1 })
	if got := rep.seen(); !slices.Equal(got, []string{"unauthorized", "registered"}) {
		t.Fatalf("outcomes %v", got)
	}
	rep.mu.Lock()
	defer rep.mu.Unlock()
	if rep.invalidated != 1 || !slices.Equal(rep.tokens, []string{"EXPIRED-TOKEN-55aa", ourToken}) {
		t.Fatalf("invalidated %d, tokens %v; want the token dropped once and a new one used", rep.invalidated, rep.tokens)
	}
	if strings.Contains(rep.logs.String(), "TOKEN") {
		t.Fatalf("🔴 a token is logged: %s", rep.logs)
	}
}

// A 403 (the client is not a registrant, or the endpoint host is not its) and a 422 (the adapter
// refused the body) are configuration: logged as errors with the adapter's reason, counted, retried
// with backoff, never fatal and never a hot loop.
func TestRefusalsAreSurfacedAndRetried(t *testing.T) {
	for _, c := range []struct {
		name, outcome, message string
		setup                  func(*fakeAdapter, string)
	}{
		{"403", registration.OutcomeForbidden, "endpoint host is not allowed for this client", func(f *fakeAdapter, msg string) {
			f.forbid[ourToken] = msg
		}},
		{"422", registration.OutcomeInvalid, `not a valid service@v1 body: /auth: field "x" is not defined by the service@v1 schema`,
			func(f *fakeAdapter, msg string) { f.status[http.MethodPut], f.refuse = 422, msg }},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFake(t)
			c.setup(f, c.message)
			rep := newReplica(f, ourToken)
			rep.run(t, func() bool { return rep.count(c.outcome) >= 4 })
			if got := rep.waited(); !slices.Equal(got, []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second}) {
				t.Fatalf("waits %v; want a doubling backoff", got)
			}
			logged := rep.logs.String()
			wantMsg, _ := json.Marshal(c.message)
			if !strings.Contains(logged, `"level":"ERROR"`) || !strings.Contains(logged, strings.Trim(string(wantMsg), `"`)) {
				t.Fatalf("the refusal is not logged as an error with the adapter's message: %s", logged)
			}
		})
	}
}

// 🔴 The adapter unreachable: with no lease, a doubling backoff; HOLDING a lease, the lease is kept
// and the heartbeat retried no further apart than the heartbeat interval, then renewed with the
// same lease once the adapter answers (no PUT).
func TestANetworkFailureBacksOff(t *testing.T) {
	f := newFake(t)
	f.down = true
	rep := newReplica(f, ourToken)
	rep.r.MaxBackoff = 5 * time.Minute
	rep.run(t, func() bool { return rep.count(registration.OutcomeUnavailable) >= 4 })
	if got := rep.waited(); !slices.Equal(got, []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second}) {
		t.Fatalf("waits %v; want 1s 2s 4s 8s", got)
	}

	f = newFake(t)
	rep = newReplica(f, ourToken)
	rep.r.MaxBackoff = 5 * time.Minute
	rep.run(t, func() bool {
		if rep.count(registration.OutcomeRegistered) == 1 && rep.count(registration.OutcomeUnavailable) == 0 {
			f.mu.Lock()
			f.down = true
			f.mu.Unlock()
		}
		if rep.count(registration.OutcomeUnavailable) == 8 {
			f.mu.Lock()
			f.down = false
			f.mu.Unlock()
		}
		return rep.count(registration.OutcomeRenewed) >= 1
	})
	// The registration's interval, eight failed heartbeats (doubling, capped at the interval), the renewal's.
	got := rep.waited()
	want := []time.Duration{answeredHeartbeat * time.Second, time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second,
		16 * time.Second, 32 * time.Second, answeredHeartbeat * time.Second, answeredHeartbeat * time.Second, answeredHeartbeat * time.Second}
	if !slices.Equal(got, want) {
		t.Fatalf("waits %v; want %v (capped at the heartbeat interval while holding the lease)", got, want)
	}
	calls, _, minted := f.snapshot()
	last := calls[len(calls)-1]
	if minted != 1 || last.method != http.MethodPost || leaseOf(last) != "lease-1" {
		t.Fatalf("🔴 after the outage: minted %d, last %s with %q; want lease-1 renewed", minted, last.method, leaseOf(last))
	}
}

// A service token that cannot be minted sends nothing, and is retried with backoff.
func TestATokenThatCannotBeMintedSendsNothing(t *testing.T) {
	f := newFake(t)
	rep := newReplica(f, ourToken)
	rep.r.Token = func(context.Context) (string, error) {
		return "", errors.New("token endpoint answered HTTP 400 (error unauthorized_client)")
	}
	rep.run(t, func() bool { return rep.count(registration.OutcomeTokenFailed) >= 3 })
	if calls, _, _ := f.snapshot(); len(calls) != 0 {
		t.Fatalf("🔴 %d calls without a token", len(calls))
	}
	if !strings.Contains(rep.logs.String(), "unauthorized_client") {
		t.Fatalf("the token error is not logged: %s", rep.logs)
	}
}

// 🔴 SHUTDOWN does not deregister: the other replicas hold the same lease. Run returns once ctx ends,
// mid-wait or mid-call, and sends no DELETE.
func TestShutdownDoesNotDeregister(t *testing.T) {
	f := newFake(t)
	rep := newReplica(f, ourToken)
	ctx, cancel := context.WithCancel(t.Context())
	renewed := make(chan struct{})
	var once sync.Once
	rep.r.Observe = func(o string) {
		if o == registration.OutcomeRenewed {
			once.Do(func() { close(renewed) })
		}
	}
	// A real wait, cut short: shutdown lands while the loop waits.
	rep.r.Sleep = func(ctx context.Context, _ time.Duration) bool {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(time.Millisecond):
			return true
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		rep.r.Run(ctx)
	}()
	select {
	case <-renewed:
	case <-time.After(5 * time.Second):
		t.Fatal("never renewed")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after ctx ended")
	}
	calls, rec, _ := f.snapshot()
	for _, c := range calls {
		if c.method == http.MethodDelete {
			t.Fatal("🔴 a DELETE on shutdown: it drops the entity while the other replicas serve")
		}
	}
	if rec == nil {
		t.Fatal("🔴 the registration is gone after shutdown")
	}
}

// Any other status is counted by class and retried.
func TestOtherAnswersAreClassified(t *testing.T) {
	for status, want := range map[int]string{500: "unavailable", 503: "unavailable", 429: "unavailable", 400: "invalid", 413: "invalid", 302: "unavailable"} {
		f := newFake(t)
		f.status[http.MethodPut], f.refuse = status, "nope"
		rep := newReplica(f, ourToken)
		rep.run(t, func() bool { return len(rep.seen()) >= 1 })
		if got := rep.seen()[0]; got != want {
			t.Errorf("HTTP %d counted %q; want %q", status, got, want)
		}
	}
	// 🔴 A redirect is not followed: the token goes nowhere else.
	f := newFake(t)
	f.status[http.MethodPut] = 307
	rep := newReplica(f, ourToken)
	rep.run(t, func() bool { return len(rep.seen()) >= 2 })
	calls, _, _ := f.snapshot()
	for _, c := range calls {
		if c.path == "/elsewhere" {
			t.Fatal("🔴 a redirect was followed with the token")
		}
	}
	// A 200 that names no lease is not a registration.
	f = newFake(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, `{"urn":"x"}`) }))
	defer srv.Close()
	rep = newReplica(f, ourToken)
	rep.r.Endpoint = srv.URL
	rep.run(t, func() bool { return len(rep.seen()) >= 1 })
	if got := rep.seen()[0]; got != registration.OutcomeUnavailable {
		t.Fatalf("a lease-less 200 counted %q", got)
	}
}

// The default timer and jitter (Sleep and Jitter nil): a real wait within ±20% of the backoff, and a
// ctx that ends during it ends Run.
func TestTheDefaultTimer(t *testing.T) {
	f := newFake(t)
	f.down = true
	rep := newReplica(f, ourToken)
	rep.r.Sleep, rep.r.Jitter = nil, nil
	rep.r.MinBackoff, rep.r.MaxBackoff = 20*time.Millisecond, 20*time.Millisecond
	ctx, cancel := context.WithCancel(t.Context())
	var mu sync.Mutex
	var at []time.Time
	rep.r.Observe = func(string) {
		mu.Lock()
		defer mu.Unlock()
		at = append(at, time.Now())
		if len(at) == 3 {
			cancel()
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		rep.r.Run(ctx)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return")
	}
	mu.Lock()
	defer mu.Unlock()
	for i := 1; i < len(at); i++ {
		if gap := at[i].Sub(at[i-1]); gap < 16*time.Millisecond {
			t.Fatalf("attempts %v apart; want at least the backoff less 20%%", gap)
		}
	}
}

// A heartbeat's 401 while holding the lease: the token is dropped and the SAME lease renewed with the
// new one, no PUT.
func TestA401OnAHeartbeatKeepsTheLease(t *testing.T) {
	f := newFake(t)
	rep := newReplica(f, ourToken)
	var once sync.Once
	rep.run(t, func() bool {
		if rep.count(registration.OutcomeRegistered) == 1 {
			once.Do(func() {
				f.mu.Lock()
				f.status[http.MethodPost] = 401
				f.mu.Unlock()
			})
		}
		if rep.count(registration.OutcomeUnauthorized) == 1 {
			f.mu.Lock()
			delete(f.status, http.MethodPost)
			f.mu.Unlock()
		}
		return rep.count(registration.OutcomeRenewed) == 1
	})
	if got := rep.seen(); !slices.Equal(got, []string{"registered", "unauthorized", "renewed"}) {
		t.Fatalf("outcomes %v", got)
	}
	calls, _, minted := f.snapshot()
	if minted != 1 || len(calls) != 3 || calls[2].method != http.MethodPost || leaseOf(calls[2]) != "lease-1" {
		t.Fatalf("🔴 minted %d, calls %v; want lease-1 renewed after the 401", minted, methods(calls))
	}
	rep.mu.Lock()
	defer rep.mu.Unlock()
	if rep.invalidated != 1 {
		t.Fatalf("invalidated %d; want 1", rep.invalidated)
	}
}

// The adapter's message is logged bounded, never whole.
func TestALongRefusalIsLoggedBounded(t *testing.T) {
	f := newFake(t)
	f.status[http.MethodPut], f.refuse = 422, strings.Repeat("x", 2000)
	rep := newReplica(f, ourToken)
	rep.run(t, func() bool { return len(rep.seen()) >= 1 })
	logged := rep.logs.String()
	if !strings.Contains(logged, strings.Repeat("x", 300)+"…") || strings.Contains(logged, strings.Repeat("x", 301)) {
		t.Fatalf("the message is not cut at 300: %d bytes logged", len(logged))
	}
}

// A 403 drops the token too: a ServiceRegistrant role granted after the start is on the next mint, so
// the retry succeeds without a restart.
func TestA403DropsTheToken(t *testing.T) {
	f := newFake(t)
	f.clients["NO-ROLE-TOKEN-3f1a"] = ourClient                                   //nolint:gosec // G101: a synthetic test fixture, not a credential
	f.forbid["NO-ROLE-TOKEN-3f1a"] = "the token lacks the ServiceRegistrant role" //nolint:gosec // G101: a synthetic test fixture, not a credential
	rep := newReplica(f, "NO-ROLE-TOKEN-3f1a", ourToken)
	rep.run(t, func() bool { return rep.count(registration.OutcomeRegistered) == 1 })
	if got := rep.seen(); !slices.Equal(got, []string{"forbidden", "registered"}) {
		t.Fatalf("outcomes %v", got)
	}
	if w := rep.waited()[0]; w != time.Second {
		t.Fatalf("waited %v after the 403; want the unchanged backoff, 1s", w)
	}
	rep.mu.Lock()
	defer rep.mu.Unlock()
	if rep.invalidated != 1 || !slices.Equal(rep.tokens, []string{"NO-ROLE-TOKEN-3f1a", ourToken}) {
		t.Fatalf("invalidated %d, tokens %v; want the token dropped after the 403 and a new one used", rep.invalidated, rep.tokens)
	}
}
