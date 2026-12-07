// Package registration keeps this service's own service@v1 entity (URN) registered with the registry
// adapter's service registration API, under a lease it renews, so the adapter publishes the app data
// service entity from this registration rather than from its own environment.
//
// The API (`/registrations/v1` on the adapter): `PUT {endpoint}/services/{urn}` with the body
// registers it and answers a lease id; `POST {endpoint}/services/{urn}/heartbeat` with `{leaseId}`
// renews the lease (404: the lease is gone, register again); the lease lapses `ttlSeconds` (300) after
// the last renewal (later if the adapter or its store was down meanwhile: its freeze rule). Every call carries this service's own hub service token (client credentials), whose
// client the adapter must list as a registrant.
//
// MANY REPLICAS, ONE REGISTRATION. Every replica registers the same URN as the same hub client, and the
// adapter keys a registration's ownership by CLIENT, not by caller: a PUT while the client's lease is
// live updates the body and answers THE SAME lease id, so every replica ends up renewing one lease and
// none takes it from another. What follows from that:
//   - A replica registers (PUT) only when it holds no lease: at start, and after a heartbeat answered
//     404. Otherwise it only renews. So replicas never alternate the body: in a rolling deploy the
//     newest replica's PUT is the last one, and while any replica renews the lease it does not lapse,
//     so no older replica registers again. (A lease lost mid-rollout anyway, the store wiped, has every
//     replica register again; the last PUT's body stands until the next loss.)
//   - Two PUTs at once (replicas starting together, or a PUT racing another replica's heartbeat) are
//     a compare-and-set race at the adapter: one answers 409. The loser retries after a short backoff,
//     finds the client's live lease, and is answered it (200).
//   - A 404 on a heartbeat (the lease lapsed, or another replica already registered a new one after it
//     lapsed, or the store lost it) is followed by an immediate PUT, which answers whichever lease is
//     live now, or a new one.
//   - NO DELETE ON SHUTDOWN. A replica that stops just stops renewing. A DELETE would drop the entity
//     from the stream while the other replicas still serve, until each heartbeat 404s and re-registers.
//     The lease lapses on its own, 300 s (or more, as above) after the last replica stops renewing.
//   - A 409 that persists is another client holding the URN: retried with backoff, never forced.
//
// Every failure is counted (Outcomes) and logged, and retried with backoff; none stops the service.
// While a lease is held, the backoff never exceeds the heartbeat interval, so a renewal is retried
// several times before the lease could lapse.
package registration

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"
)

// The `outcome` values of app_data_registration_total: one per call to the registration API (or per
// attempt that could not make one).
const (
	// OutcomeRegistered: a PUT answered 200 or 201; the lease it named is renewed from now on.
	OutcomeRegistered = "registered"
	// OutcomeRenewed: a heartbeat answered 200.
	OutcomeRenewed = "renewed"
	// OutcomeLeaseLost: a heartbeat answered 404; the next call registers again.
	OutcomeLeaseLost = "lease_lost"
	// OutcomeConflict: a PUT answered 409 (a concurrent write, or another client holds the URN).
	OutcomeConflict = "conflict"
	// OutcomeUnauthorized: 401, the token refused; it is dropped and a new one minted for the retry.
	OutcomeUnauthorized = "unauthorized"
	// OutcomeForbidden: 403, the client or the endpoint host is not allowed (the adapter's registrant
	// list, the token's role); the token is dropped too, so a role granted since is on the retry's.
	OutcomeForbidden = "forbidden"
	// OutcomeInvalid: 422 (or another 4xx): the adapter refused the body or the request itself.
	OutcomeInvalid = "invalid"
	// OutcomeTokenFailed: the service token could not be minted; nothing was sent.
	OutcomeTokenFailed = "token_failed"
	// OutcomeUnavailable: no answer (network, timeout), a 5xx or 429, or an answer that could not be read.
	OutcomeUnavailable = "unavailable"
)

// Outcomes are every outcome a Registrar observes.
var Outcomes = []string{
	OutcomeRegistered, OutcomeRenewed, OutcomeLeaseLost, OutcomeConflict, OutcomeUnauthorized,
	OutcomeForbidden, OutcomeInvalid, OutcomeTokenFailed, OutcomeUnavailable,
}

// Defaults of the Registrar's timings.
const (
	// DefaultHeartbeat is the renewal interval until the adapter names its own (heartbeatSeconds).
	DefaultHeartbeat = 60 * time.Second
	// MinBackoff and MaxBackoff bound the wait after a failure: it doubles from MinBackoff per failure
	// in a row, up to MaxBackoff, and never past the heartbeat interval while a lease is held.
	MinBackoff = time.Second
	MaxBackoff = 5 * time.Minute
	// RequestTimeout bounds one call to the registration API.
	RequestTimeout = 10 * time.Second
	// maxAnswerBytes bounds what is read of an answer.
	maxAnswerBytes = 64 << 10
	// maxLoggedMessage bounds the adapter's refusal message as logged.
	maxLoggedMessage = 300
)

// Registrar keeps one registration. Set the fields, then Run.
type Registrar struct {
	// Endpoint is the registration API's endpoint (…/registrations/v1); `/services/{urn}` is appended.
	Endpoint string
	// URN is the entity registered, and Body its service@v1 body (see Body).
	URN  string
	Body []byte
	// Token is this service's hub service token; Invalidate drops it after a 401 or 403, so the next Token
	// mints a new one (token.Source).
	Token      func(context.Context) (string, error)
	Invalidate func()
	// HTTP makes the calls; nil is NewHTTPClient's (RequestTimeout, no redirects).
	HTTP *http.Client
	// Observe, when set, counts each outcome (Outcomes).
	Observe func(outcome string)
	// Log; nil logs nothing.
	Log *slog.Logger

	// Heartbeat is the renewal interval until the adapter names one; zero is DefaultHeartbeat.
	Heartbeat time.Duration
	// MinBackoff and MaxBackoff; zero is the package's.
	MinBackoff, MaxBackoff time.Duration
	// Jitter spreads a wait; nil is ±20%, so the replicas of one deploy do not call in step.
	Jitter func(time.Duration) time.Duration
	// Sleep waits d, false when ctx ended first; nil is a timer.
	Sleep func(ctx context.Context, d time.Duration) bool
}

// Run registers, then renews, until ctx ends. It returns only then, and never panics on the API's
// answers: every failure is observed, logged and retried. On ctx's end it stops without deregistering
// (see the package comment).
func (r *Registrar) Run(ctx context.Context) {
	interval := r.Heartbeat
	if interval <= 0 {
		interval = DefaultHeartbeat
	}
	var lease string
	failures := 0
	for {
		var outcome, why string
		var wait time.Duration
		if lease == "" {
			var got registered
			outcome, got, why = r.register(ctx)
			if outcome == OutcomeRegistered {
				lease = got.LeaseID
				if hb := time.Duration(got.HeartbeatSeconds) * time.Second; hb > 0 && (got.TTLSeconds <= 0 || got.HeartbeatSeconds < got.TTLSeconds) {
					interval = hb
				}
			}
		} else {
			outcome, why = r.heartbeat(ctx, lease)
			if outcome == OutcomeLeaseLost {
				lease = ""
			}
		}
		if ctx.Err() != nil {
			// Shutting down: the call was cut off, not answered.
			return
		}
		r.observe(outcome)
		switch outcome {
		case OutcomeRegistered, OutcomeRenewed:
			if outcome == OutcomeRegistered || failures > 0 {
				r.log(ctx, slog.LevelInfo, "registration "+outcome, "urn", r.URN, "after_failures", failures)
			}
			failures = 0
			wait = r.jitter(interval)
		case OutcomeLeaseLost:
			// Register again at once: the PUT answers whichever lease is live now.
			r.log(ctx, slog.LevelWarn, "registration lease lost; registering again", "urn", r.URN)
			failures = 0
			wait = 0
		default:
			failures++
			// A 401's token is refused; a 403's may predate a role granted since (ServiceRegistrant): both
			// are dropped, so the retry carries a newly minted one.
			if (outcome == OutcomeUnauthorized || outcome == OutcomeForbidden) && r.Invalidate != nil {
				r.Invalidate()
			}
			wait = r.backoff(failures, lease != "", interval)
			level := slog.LevelWarn
			if outcome == OutcomeForbidden || outcome == OutcomeInvalid {
				// The configuration (the adapter's registrant list, this body), not a passing fault.
				level = slog.LevelError
			}
			r.log(ctx, level, "registration call failed; retrying", "urn", r.URN, "outcome", outcome,
				"detail", why, "holding_lease", lease != "", "retry_in", wait.String())
		}
		if !r.sleep(ctx, wait) {
			return
		}
	}
}

// registered is a PUT's answer.
type registered struct {
	LeaseID          string `json:"leaseId"`
	HeartbeatSeconds int    `json:"heartbeatSeconds"`
	TTLSeconds       int    `json:"ttlSeconds"`
}

func (r *Registrar) register(ctx context.Context) (string, registered, string) {
	var got registered
	status, answer, outcome, why := r.call(ctx, http.MethodPut, "", r.Body)
	if outcome != "" {
		return outcome, got, why
	}
	switch status {
	case http.StatusOK, http.StatusCreated:
		if err := json.Unmarshal(answer, &got); err != nil || got.LeaseID == "" {
			return OutcomeUnavailable, got, "the registration answer names no lease"
		}
		return OutcomeRegistered, got, ""
	}
	return failed(status), got, refusal(status, answer)
}

func (r *Registrar) heartbeat(ctx context.Context, lease string) (string, string) {
	body, _ := json.Marshal(map[string]string{"leaseId": lease})
	status, answer, outcome, why := r.call(ctx, http.MethodPost, "/heartbeat", body)
	if outcome != "" {
		return outcome, why
	}
	switch status {
	case http.StatusOK:
		return OutcomeRenewed, ""
	case http.StatusNotFound:
		return OutcomeLeaseLost, refusal(status, answer)
	}
	return failed(status), refusal(status, answer)
}

// failed is the outcome of an answer that is neither success nor one the caller handles itself.
func failed(status int) string {
	switch {
	case status == http.StatusUnauthorized:
		return OutcomeUnauthorized
	case status == http.StatusForbidden:
		return OutcomeForbidden
	case status == http.StatusConflict:
		return OutcomeConflict
	case status == http.StatusTooManyRequests || status >= 500:
		return OutcomeUnavailable
	case status >= 400:
		return OutcomeInvalid
	}
	// A 1xx or 3xx (redirects are not followed): nothing this client can act on.
	return OutcomeUnavailable
}

// call makes one API call: the status and answer, or a non-empty outcome when none was had.
func (r *Registrar) call(ctx context.Context, method, suffix string, body []byte) (int, []byte, string, string) {
	tok, err := r.Token(ctx)
	if err != nil {
		// token.Source's errors name only the endpoint's status and OAuth error code.
		return 0, nil, OutcomeTokenFailed, err.Error()
	}
	target := strings.TrimRight(r.Endpoint, "/") + "/services/" + r.URN + suffix
	req, err := http.NewRequestWithContext(ctx, method, target, bytes.NewReader(body))
	if err != nil {
		return 0, nil, OutcomeUnavailable, "the request could not be built"
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res, err := r.client().Do(req)
	if err != nil {
		// Never the error's text: it names the URL, which may be an in-cluster address.
		return 0, nil, OutcomeUnavailable, "the registration API did not answer"
	}
	defer func() { _ = res.Body.Close() }()
	answer, err := io.ReadAll(io.LimitReader(res.Body, maxAnswerBytes))
	if err != nil {
		return 0, nil, OutcomeUnavailable, "the answer could not be read"
	}
	return res.StatusCode, answer, "", ""
}

// refusal is an error answer as logged: its status, and the adapter's `error` and `message`.
func refusal(status int, answer []byte) string {
	var e struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(answer, &e)
	msg := e.Message
	if len(msg) > maxLoggedMessage {
		msg = msg[:maxLoggedMessage] + "…"
	}
	return fmt.Sprintf("HTTP %d %s: %s", status, e.Error, msg)
}

// backoff is the wait after `failures` failures in a row: MinBackoff doubled per failure, up to
// MaxBackoff, and while a lease is held never past the heartbeat interval.
func (r *Registrar) backoff(failures int, holding bool, interval time.Duration) time.Duration {
	lo, hi := r.MinBackoff, r.MaxBackoff
	if lo <= 0 {
		lo = MinBackoff
	}
	if hi <= 0 {
		hi = MaxBackoff
	}
	if holding {
		hi = min(hi, interval)
	}
	d := lo
	for i := 1; i < failures && d < hi; i++ {
		d *= 2
	}
	return r.jitter(min(d, hi))
}

func (r *Registrar) jitter(d time.Duration) time.Duration {
	if r.Jitter != nil {
		return r.Jitter(d)
	}
	if d <= 0 {
		return d
	}
	// ±20%.
	return d - d/5 + time.Duration(rand.Int64N(int64(2*d/5)+1)) //nolint:gosec // G404: jitter, not a secret
}

func (r *Registrar) sleep(ctx context.Context, d time.Duration) bool {
	if r.Sleep != nil {
		return r.Sleep(ctx, d)
	}
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func (r *Registrar) client() *http.Client {
	if r.HTTP != nil {
		return r.HTTP
	}
	return NewHTTPClient()
}

// noRedirects keeps the bearer token from following a redirect anywhere.
func noRedirects(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// NewHTTPClient is the client Run uses when HTTP is nil: RequestTimeout, redirects not followed.
func NewHTTPClient() *http.Client {
	return &http.Client{Timeout: RequestTimeout, CheckRedirect: noRedirects}
}

func (r *Registrar) observe(outcome string) {
	if r.Observe != nil {
		r.Observe(outcome)
	}
}

func (r *Registrar) log(ctx context.Context, level slog.Level, msg string, args ...any) {
	if r.Log != nil {
		r.Log.Log(ctx, level, msg, args...)
	}
}
