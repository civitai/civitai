package server

// The signed-in tRPC caller rate limit (callerlimit; the app's src/server/trpc/caller-rate-limit.ts) on
// the public tRPC routes. The app runs it in publicProcedure after the origin, client-version and token
// scope checks, so every procedure it answers is counted; a call this service answers never reaches
// that chain, so it is counted here, into the same counters (DESIGN.md §4.2.4):
//
//   - withCallerLimit puts a callerRequest on each public tRPC request's context (only with
//     Server.CallerLimit set: FEED_GO_TRPC_CALLER_LIMIT). Its gate (auth.WithResolveGate) sees the viewer
//     the route resolves and decides the call once: the subject (viewerSubject, or scopedKeySubject where
//     keyScopeViewer admits a scoped key: a session, an API key, an OAuth client; a moderator on a session
//     or a full-scope key is exempt, a signed-out call is not counted), the mode, and the count.
//   - log-only: counted in the background, never refused. enforce: the route waits on the count (bounded
//     by TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS, failing open), and a call over a limit is turned into the
//     ReasonCallerRateLimited fallback, which handBack answers with the app's own refusal
//     (writeCallerLimited: TOO_MANY_REQUESTS, data.rateLimit, Retry-After). A batched call is handed
//     back for the app to refuse from the same counters where it can be, else answered with the app's
//     batch refusal here.
//   - The mode: FEED_GO_TRPC_CALLER_LIMIT=log is log-only whatever the flag says; =flag follows the
//     app's flag (flipt.VariantSwitch.KeepLastGood), counting log-only before the first read (the app's
//     reading of no answer). The flag never makes a call hand back.
//   - One count per call: a call counted here that the app counts again is refunded
//     (callerlimit.RefundScript), once: a hand-back to the app for any reason, a refused batched call
//     included (handedBack, in the background), and a serve-parity replay of a served call (replayed,
//     before the replay is sent). The one exception is a call the app's thin forwarder sends here (it
//     counted it already, and its header is client-settable, so never trusted): counted by both.

import (
	"context"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/callerlimit"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// ReasonCallerRateLimited is the fallback of a call over a limit under enforce: answered with the app's
// 429, or handed back when batched.
const ReasonCallerRateLimited = "caller-rate-limited"

// The outcomes of feed_go_trpc_caller_limit_total: counted (under every limit), over (log-only, over a
// limit: the app's would-be refusal, admitted), limited (enforce: refused), handed_back (a caller this
// service cannot key: handed to the app uncounted), refunded (counted, then handed back, and taken back), error
// (the store failed or passed its deadline: admitted uncounted; or a background count or refund was
// dropped or failed).
const (
	CallerLimitCounted    = "counted"
	CallerLimitOver       = "over"
	CallerLimitLimited    = "limited"
	CallerLimitHandedBack = "handed_back"
	CallerLimitRefunded   = "refunded"
	CallerLimitError      = "error"
)

// CallerLimitOutcomes lists every outcome, for seeding.
var CallerLimitOutcomes = []string{CallerLimitCounted, CallerLimitOver, CallerLimitLimited, CallerLimitHandedBack, CallerLimitRefunded, CallerLimitError}

// CallerLimitModeNone is the `mode` label of a call decided before a mode was read: a caller this
// service cannot key, handed back.
const CallerLimitModeNone = "none"

// CallerLimitModes lists every `mode` label value.
var CallerLimitModes = []string{callerlimit.ModeLog, callerlimit.ModeEnforce, CallerLimitModeNone}

// MaxCallerLimitInFlight bounds the background counts and refunds one process runs at once; past it one
// is dropped (outcome error).
const MaxCallerLimitInFlight = 256

// SystemUserID is constants.system.user.id: the internal system account, whose moderator rights the app
// keeps on some of its scoped keys (withholdsModerator). Its scoped-key calls are not counted here.
const SystemUserID = -1

// CallerLimit is the caller rate limit's wiring.
type CallerLimit struct {
	Limiter *callerlimit.Limiter
	// LogOnly is FEED_GO_TRPC_CALLER_LIMIT=log: every call is counted log-only at the default limits and
	// never refused, whatever the app's flag says (Flag is not read).
	LogOnly bool
	// Flag is the app's flag's current evaluation and whether it is known (flipt.VariantSwitch.Detail):
	// FEED_GO_TRPC_CALLER_LIMIT=flag.
	Flag func() (flipt.VariantDetail, bool)
	// Count counts one decision (feed_go_trpc_caller_limit_total: endpoint, mode, outcome); nil: not
	// counted.
	Count func(endpoint, mode, outcome string)

	inFlight atomic.Int32
	running  sync.WaitGroup
}

// Wait waits for the background counts and refunds started so far (a draining shutdown; tests).
func (c *CallerLimit) Wait() {
	if c != nil {
		c.running.Wait()
	}
}

func (c *CallerLimit) count(endpoint, mode, outcome string) {
	if c.Count != nil {
		c.Count(endpoint, mode, outcome)
	}
}

// background runs f off the request path, at most MaxCallerLimitInFlight at once: false (and an error
// counted) when dropped.
func (c *CallerLimit) background(endpoint, mode string, f func()) bool {
	if c.inFlight.Add(1) > MaxCallerLimitInFlight {
		c.inFlight.Add(-1)
		c.count(endpoint, mode, CallerLimitError)
		return false
	}
	c.running.Add(1)
	go func() {
		defer c.running.Done()
		defer c.inFlight.Add(-1)
		f()
	}()
	return true
}

// viewerSubject is callerLimitSubject for the viewer a route's Resolve answered (a session, or a
// full-scope personal key: auth.SessionUser.APIKey): counted unless it is a moderator (the app's
// ctx.user.isModerator; a banned viewer is the app's ctx.bannedUser, which no moderator check reads, so
// it is counted). A key's bucket is its row id: a key whose id this service did not read cannot be keyed
// (keyed false). A signed-out call (nil) is not counted.
func viewerSubject(u *auth.SessionUser) (s callerlimit.Subject, counted, keyed bool) {
	if u == nil || (u.IsModerator && !u.Banned) {
		return s, false, true
	}
	if u.APIKey {
		if u.APIKeyID <= 0 {
			return s, false, false
		}
		return callerlimit.APIKeySubject(u.ID, u.APIKeyID), true, true
	}
	return callerlimit.SessionSubject(u.ID), true, true
}

// scopedKeySubject is callerLimitSubject for a scoped key or an OAuth client's key a route admitted
// (keyScopeViewer, after enforceTokenScope's check, as the app counts it after that check): its OAuth
// client for its user, or its key. The app withholds moderator rights from such a key, so a moderator is
// counted; the system account, whose rights it keeps on some keys, is not.
func scopedKeySubject(k auth.ScopedKey) (s callerlimit.Subject, counted, keyed bool) {
	if k.User == nil || k.User.ID == SystemUserID {
		return s, false, true
	}
	if k.OAuthClient {
		return callerlimit.OAuthSubject(k.User.ID, k.User.APIKeyID, k.ClientID), true, true
	}
	if k.User.APIKeyID <= 0 {
		return s, false, false
	}
	return callerlimit.APIKeySubject(k.User.ID, k.User.APIKeyID), true, true
}

// ReasonCallerLimitUnkeyed is the hand-back of a counted caller this service cannot key (a key whose row
// id it did not read): the app counts it.
const ReasonCallerLimitUnkeyed = "caller-limit-unkeyed"

// callerRequest is one public tRPC request's caller-limit state: decided once, by the first Resolve.
type callerRequest struct {
	c           *CallerLimit
	endpoint    string
	procedure   string
	canHandBack bool

	mu      sync.Mutex
	decided bool
	mode    string
	// replaced is the fallback the gate answers every Resolve with once the call is refused or handed
	// back; nil: Resolve's own answer.
	replaced error
	// retryAfter is the refusal's (ReasonCallerRateLimited) whole seconds; 0 when not refused.
	retryAfter int64
	// verdict is the count, once known; done is closed when it is (nil: nothing was counted).
	verdict callerlimit.Verdict
	done    chan struct{}
	// refund is set when the request is handed back or replayed; refunded runs the refund once, and a
	// second caller waits for it to finish (replayed must not send the replay before it has).
	refund   atomic.Bool
	refunded sync.Once
}

type callerRequestKey struct{}

func callerRequestOf(ctx context.Context) *callerRequest {
	cr, _ := ctx.Value(callerRequestKey{}).(*callerRequest)
	return cr
}

// withCallerLimit is the caller limit on one public tRPC route (publicRoutes): h unchanged without
// s.CallerLimit.
func (s *Server) withCallerLimit(endpoint string, h http.Handler) http.Handler {
	if s.CallerLimit == nil {
		return h
	}
	procedure := trpcProcedures[endpoint]
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cr := &callerRequest{c: s.CallerLimit, endpoint: endpoint, procedure: procedure, canHandBack: !s.handBackOff(r, endpoint)}
		ctx := context.WithValue(r.Context(), callerRequestKey{}, cr)
		ctx = auth.WithResolveGate(ctx, cr.gate)
		h.ServeHTTP(w, r.WithContext(ctx))
	})
}

// gate is the request's auth.ResolveGate: it decides the call by the first viewer Resolve answers. A
// scoped key's hand-back (auth.ScopedKeyOf) is passed through undecided: a route that admits one decides
// it then (admitScopedKey). Every other answer, signed out and fallbacks included, decides the call
// uncounted.
func (cr *callerRequest) gate(ctx context.Context, u *auth.SessionUser, err error) (*auth.SessionUser, error) {
	cr.mu.Lock()
	defer cr.mu.Unlock()
	if cr.decided {
		if cr.replaced != nil {
			return nil, cr.replaced
		}
		return u, err
	}
	if err != nil {
		if _, scoped := auth.ScopedKeyOf(err); !scoped {
			cr.decided = true
		}
		return u, err
	}
	s, counted, keyed := viewerSubject(u)
	if r := cr.decide(ctx, s, counted, keyed); r != nil {
		return nil, r
	}
	return u, err
}

// admitScopedKey decides the call of a scoped key the route admitted (keyScopeViewer): nil to go on, or
// the fallback the call is refused or handed back with. Once per request; nil-safe.
func (cr *callerRequest) admitScopedKey(ctx context.Context, k auth.ScopedKey) error {
	if cr == nil {
		return nil
	}
	cr.mu.Lock()
	defer cr.mu.Unlock()
	if cr.decided {
		return cr.replaced
	}
	s, counted, keyed := scopedKeySubject(k)
	return cr.decide(ctx, s, counted, keyed)
}

// decide decides the call (cr.mu held): nothing for an uncounted caller; a hand-back for one this
// service cannot key (where a hand-back is possible); otherwise the count in the flag's mode, and the refusal of a call an
// enforced limit takes over. Its answer is the fallback the call ends with, or nil.
func (cr *callerRequest) decide(ctx context.Context, subject callerlimit.Subject, counted, keyed bool) error {
	cr.decided = true
	if !keyed {
		if cr.canHandBack {
			cr.replaced = fallback.New(ReasonCallerLimitUnkeyed)
			cr.c.count(cr.endpoint, CallerLimitModeNone, CallerLimitHandedBack)
		}
		return cr.replaced
	}
	if !counted {
		return nil
	}
	// Log-only at the default limits with FEED_GO_TRPC_CALLER_LIMIT=log, and before the flag's first
	// read (the app's reading of no answer); otherwise the flag's reading.
	settings := callerlimit.DefaultSettings
	if !cr.c.LogOnly && cr.c.Flag != nil {
		if detail, known := cr.c.Flag(); known {
			settings = cr.c.Limiter.SettingsOf(detail.Match, detail.Key, detail.Attachment)
		}
	}
	cr.mode = settings.Mode
	switch settings.Mode {
	case callerlimit.ModeOff:
		return nil
	case callerlimit.ModeLog:
		done := make(chan struct{})
		bg := context.WithoutCancel(ctx)
		if cr.c.background(cr.endpoint, cr.mode, func() {
			v := cr.c.Limiter.Count(bg, subject, cr.procedure, callerlimit.ModeLog, settings.Limits)
			cr.verdict = v
			close(done)
			cr.record(v)
			if cr.refund.Load() {
				cr.doRefund(bg)
			}
		}) {
			cr.done = done
		}
		return nil
	}
	v := cr.c.Limiter.Count(ctx, subject, cr.procedure, callerlimit.ModeEnforce, settings.Limits)
	cr.verdict = v
	cr.done = make(chan struct{})
	close(cr.done)
	cr.record(v)
	if v.Limited {
		cr.retryAfter = v.RetryAfterSeconds
		cr.replaced = fallback.New(ReasonCallerRateLimited)
		return cr.replaced
	}
	return nil
}

// record counts a verdict: error (not counted), limited (enforce, over), over (log, over) or counted.
func (cr *callerRequest) record(v callerlimit.Verdict) {
	switch {
	case !v.Counted:
		cr.c.count(cr.endpoint, cr.mode, CallerLimitError)
	case v.Limited && cr.mode == callerlimit.ModeEnforce:
		cr.c.count(cr.endpoint, cr.mode, CallerLimitLimited)
	case v.Limited:
		cr.c.count(cr.endpoint, cr.mode, CallerLimitOver)
	default:
		cr.c.count(cr.endpoint, cr.mode, CallerLimitCounted)
	}
}

// refusal is the request's refusal: the whole seconds until it may retry, 0 when not refused. Nil-safe.
func (cr *callerRequest) refusal() int64 {
	if cr == nil {
		return 0
	}
	cr.mu.Lock()
	defer cr.mu.Unlock()
	return cr.retryAfter
}

// handedBack takes back what the request counted, now it is handed to the app (which counts it, a
// refused batched call included: the app counts it again and refuses it): in the background, after the
// count when that is still running. An uncounted request takes nothing back. Once per request (shared
// with replayed). Nil-safe.
func (cr *callerRequest) handedBack(ctx context.Context) {
	if cr == nil {
		return
	}
	cr.mu.Lock()
	done := cr.done
	cr.mu.Unlock()
	if done == nil || !cr.refund.CompareAndSwap(false, true) {
		return
	}
	select {
	case <-done:
	default:
		// The background count is still running: it refunds when it finishes (it reads cr.refund).
		return
	}
	bg := context.WithoutCancel(ctx)
	cr.c.background(cr.endpoint, cr.mode, func() { cr.doRefund(bg) })
}

// replayed takes back what the request counted, now the serve-parity sampler replays it to the app,
// whose publicProcedure counts the replay: the replay's count stands for the call, so the caller's
// budget moves by one, and an enforcing app does not refuse a replay of a call this service admitted
// (which would read as a parity mismatch). Synchronous, before the replay is sent, waiting (within ctx)
// for a background count still running; if ctx ends first the count refunds itself when it finishes.
// Once per request (shared with handedBack). Nil-safe.
func (cr *callerRequest) replayed(ctx context.Context) {
	if cr == nil {
		return
	}
	cr.mu.Lock()
	done := cr.done
	cr.mu.Unlock()
	if done == nil || !cr.refund.CompareAndSwap(false, true) {
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
		return
	}
	cr.doRefund(ctx)
}

func (cr *callerRequest) doRefund(ctx context.Context) {
	cr.refunded.Do(func() {
		if !cr.verdict.Counted {
			return
		}
		if err := cr.c.Limiter.Refund(ctx, cr.verdict); err != nil {
			cr.c.count(cr.endpoint, cr.mode, CallerLimitError)
			return
		}
		cr.c.count(cr.endpoint, cr.mode, CallerLimitRefunded)
	})
}

// writeCallerLimited writes the app's refusal of a call over its caller limit (runCallerRateLimit's
// throwRateLimited) when the request on r was refused, and reports whether it did: TOO_MANY_REQUESTS,
// 429, CALLER_RATE_LIMIT_MESSAGE and errorFormatter's `data.rateLimit`, with Retry-After
// (retryAfterHeader: the one call's retry time) and X-Feed-Go-Served: go. An unbatched call gets the
// error envelope in the request's write format (trpc.WriteAppError). A batched call (a batch of one,
// the only batch this service computes) is handed back where it can be (false: the app refuses it from
// the same counters, after this service's count is taken back); where it cannot (handBackOff: the
// route's hand-back off, or X-Feed-Go-No-Handback), it gets the app's batch answer here
// (trpc.WriteBatchAppError), never the hand-back-off 503.
func (s *Server) writeCallerLimited(w http.ResponseWriter, r *http.Request, handBackOff bool) bool {
	cr := callerRequestOf(r.Context())
	secs := cr.refusal()
	if secs == 0 {
		return false
	}
	_, batched := r.URL.Query()["batch"]
	if batched && !handBackOff {
		return false
	}
	h := w.Header()
	h.Set("Retry-After", strconv.FormatInt(secs, 10))
	h.Set(ServedByHeader, ServedByGo)
	e := &trpc.Error{
		Code: "TOO_MANY_REQUESTS", HTTPStatus: http.StatusTooManyRequests, Message: callerlimit.Message,
		RateLimit: trpc.RateLimitMetaFor(secs, s.callerLimitNow()),
	}
	if batched {
		trpc.WriteBatchAppError(w, cr.procedure, e)
		return true
	}
	trpc.WriteAppError(w, cr.procedure, e, s.WriteDevalue && trpc.CanDecodeDevalueResponse(r.Header))
	return true
}

func (s *Server) callerLimitNow() time.Time {
	if s.CallerLimit != nil && s.CallerLimit.Limiter != nil && s.CallerLimit.Limiter.Now != nil {
		return s.CallerLimit.Limiter.Now()
	}
	return time.Now()
}
