package auth

// The failed-API-key-authentication throttle (src/server/auth/api-key-auth-throttle.ts), for the
// requests this service answers itself. Both services count into, and read, the same Redis keys on the
// cache cluster (under the same key prefix), so a source over its limit on either side is throttled on
// both. Keys, windows, values and expiries are the app's, byte for byte; both sides are held to the
// hand-written testdata/api-key-auth-throttle/cases.json.
//
// A FAILURE is a request presenting an API key that the lookup matched to no live key: here, a
// principal-cache miss read from the primary that found no ApiKey row (UnknownKey), which is the app's
// `onKeyMiss`. A key refused for anything else (its scope, its user), a token that is no API key (a JWT
// holds `.`, a provider token `:`), a request with no credential or a cookie session only, is never one.
// Every other miss (an unfilled cache miss, a revocation tombstone, an expired cached entry) is handed
// back to the app, which looks the key up and counts it there.
//
// A failure is counted here only when the app does not see the request: it is noted when the lookup
// finds no row and recorded once the request ends (ThrottleRequest.Finish), unless the request was
// handed back to the app (MarkHandedBack), where the app's own lookup counts it. So each failure is
// counted once, by whichever service answered.
//
// Failures are counted per SOURCE: the edge-attested client address (EdgeClientIP, never the transport
// peer) and its network (NetworkOf: IPv4 /24, IPv6 /48), each in a fixed window. A request without an
// edge-attested address is neither counted nor throttled. A source whose count reaches its threshold
// enters a cooldown (SET NX of its end time, so a source already in cooldown keeps its end); the
// request that starts it logs once. While a source is in cooldown, EVERY request from it that presents
// an API key is refused (enforce), a valid key included, before the key is looked up.
//
// Mode is the app's Flipt flag APIKeyAuthThrottleFlag: off (any variant but the two below, no match, an
// unreadable flag) makes no Redis call; shadow counts and records what it would refuse; enforce refuses.
// Fail open: a Redis failure or timeout is counted and the request is treated as not throttled. Nothing
// here stores, logs or labels key material: the keys and the log carry the source only.

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// APIKeyAuthThrottleFlag is FLIPT_FEATURE_FLAGS.API_KEY_AUTH_THROTTLE: a variant flag.
const APIKeyAuthThrottleFlag = "api-key-auth-throttle" //nolint:gosec // G101: a flag key, not a credential

// The modes (the flag's variant keys, and the `mode` label).
const (
	ThrottleOff     = "off"
	ThrottleShadow  = "shadow"
	ThrottleEnforce = "enforce"
)

// ThrottleModes are the modes that count (the `mode` label's values).
var ThrottleModes = []string{ThrottleShadow, ThrottleEnforce}

// The source buckets (the `bucket` label): the client address and its network.
const (
	ThrottleBucketIP  = "ip"
	ThrottleBucketNet = "net"
)

// ThrottleBuckets lists every bucket, the address first.
var ThrottleBuckets = []string{ThrottleBucketIP, ThrottleBucketNet}

// Key prefixes (REDIS_KEYS.CACHES in packages/civitai-redis/src/client.ts).
const (
	// APIKeyAuthFailuresKey is API_KEY_AUTH_FAILURES: `<prefix>:<bucket>:<window>:<source>`, the count of
	// failures from the source in the fixed window, with a TTL of one window.
	APIKeyAuthFailuresKey = "caches:api-key-auth-failures" //nolint:gosec // G101: a Redis key prefix, not a credential
	// APIKeyAuthCooldownKey is API_KEY_AUTH_COOLDOWN: `<prefix>:<bucket>:<source>`, the epoch ms the
	// source's cooldown ends, set if absent with a TTL of the cooldown.
	APIKeyAuthCooldownKey = "caches:api-key-auth-cooldown" //nolint:gosec // G101: a Redis key prefix, not a credential
)

// APIKeyAuthThrottledMessage is API_KEY_AUTH_THROTTLED_MESSAGE: the refusal's prose, which says
// nothing about the key, the threshold or the source.
const APIKeyAuthThrottledMessage = "Too many failed authentication attempts. Try again later."

// The app's defaults (src/env/server-schema.ts), for the variables of the same names.
const (
	DefaultAPIKeyAuthIPThreshold  = 30
	DefaultAPIKeyAuthNetThreshold = 100
	DefaultAPIKeyAuthWindow       = 600 * time.Second
	DefaultAPIKeyAuthCooldown     = 1800 * time.Second
)

// ThrottleFallbackReason is the fallback a lookup is refused with when its request's source is throttled
// (enforce) and the refusal was not written before the route ran (a `?token=` credential, a batch):
// handed back, the app refuses it as it decides from the same cooldown.
const ThrottleFallbackReason = "api-key-auth-throttled"

// MaxKeyThrottleInFlight bounds the failure recordings one process runs at once; past it a failure is
// dropped and counted (KeyThrottleErrorBusy).
const MaxKeyThrottleInFlight = 64

// The `kind` of a throttle error: a cache call failed or passed its deadline (redis), or a failure was
// dropped with MaxKeyThrottleInFlight reached (busy).
const (
	KeyThrottleErrorRedis = "redis"
	KeyThrottleErrorBusy  = "busy"
)

// KeyThrottleErrors lists every error kind.
var KeyThrottleErrors = []string{KeyThrottleErrorRedis, KeyThrottleErrorBusy}

// ThrottleModeOf is readMode over the flag's variant key: shadow or enforce, anything else off.
func ThrottleModeOf(variant string) string {
	if variant == ThrottleShadow || variant == ThrottleEnforce {
		return variant
	}
	return ThrottleOff
}

// IsAPIKeyCredential is isApiKeyCredential: a non-empty token holding neither `:` (a per-provider
// download token) nor `.` (a hub access token, a JWT).
func IsAPIKeyCredential(token string) bool {
	return token != "" && !strings.ContainsAny(token, ":.")
}

// NetworkOf is networkOf over an address as EdgeClientIP writes it: `a.b.c.0/24` for IPv4, the first
// three 16-bit groups in lowercase hex without leading zeros and `::/48` for IPv6 (`2001:db8:0::/48`,
// never compressed further); "" for anything else, an IPv6 text holding a `.` included (the app's
// ipv6Groups refuses it).
func NetworkOf(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil || a.Zone() != "" {
		return ""
	}
	if a.Is4() {
		return ip[:strings.LastIndexByte(ip, '.')] + ".0/24"
	}
	if strings.Contains(ip, ".") {
		return ""
	}
	b := a.As16()
	groups := make([]string, 3)
	for i := range groups {
		groups[i] = strconv.FormatUint(uint64(b[2*i])<<8|uint64(b[2*i+1]), 16)
	}
	return strings.Join(groups, ":") + "::/48"
}

// ThrottleSource is one source a request is counted against.
type ThrottleSource struct {
	Bucket string
	ID     string
}

// ThrottleSources is throttleSources over the request's edge-attested address: the address, then its
// network when it has one; none for "".
func ThrottleSources(ip string) []ThrottleSource {
	if ip == "" {
		return nil
	}
	out := []ThrottleSource{{Bucket: ThrottleBucketIP, ID: ip}}
	if net := NetworkOf(ip); net != "" {
		out = append(out, ThrottleSource{Bucket: ThrottleBucketNet, ID: net})
	}
	return out
}

// ThrottleFailureKey is failureKey, without the store's key prefix.
func ThrottleFailureKey(s ThrottleSource, window int64) string {
	return APIKeyAuthFailuresKey + ":" + s.Bucket + ":" + strconv.FormatInt(window, 10) + ":" + s.ID
}

// ThrottleCooldownKey is cooldownKey, without the store's key prefix.
func ThrottleCooldownKey(s ThrottleSource) string {
	return APIKeyAuthCooldownKey + ":" + s.Bucket + ":" + s.ID
}

// ThrottleRefusal is a throttled request's refusal: the bucket that throttled it (the address before
// its network) and the whole seconds until the cooldown ends (at least 1).
type ThrottleRefusal struct {
	Bucket            string
	RetryAfterSeconds int64
}

// KeyThrottle is the throttle. A nil *KeyThrottle (no Flipt, eval mode, API keys not resolved here)
// does nothing.
type KeyThrottle struct {
	// Redis is the cache cluster; Prefix its key prefix (CACHE_KEY_NAMESPACE outside production), as
	// for the principal cache.
	Redis  redis.UniversalClient
	Prefix string
	// Mode is the flag's current variant key (flipt.VariantSwitch.Value; nil: off).
	Mode func() string
	// IPThreshold and NetThreshold are API_KEY_AUTH_FAILURE_IP_THRESHOLD and _NET_THRESHOLD; Window is
	// API_KEY_AUTH_FAILURE_WINDOW_SECONDS, Cooldown API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS (0: the app's
	// defaults).
	IPThreshold, NetThreshold int
	Window, Cooldown          time.Duration
	// Timeout bounds each Redis call (0 = DefaultClientSignalTimeout, the app's CLUSTER_CALL_DEADLINE_MS).
	Timeout time.Duration
	// Now is the wall clock (nil = time.Now).
	Now func() time.Time
	// Failure counts a failure against a source (feed_go_api_key_auth_failures_total{bucket});
	// Throttled a request from a source in cooldown (feed_go_api_key_auth_throttle_total{mode,bucket});
	// Error a failed cache call or a dropped failure (KeyThrottleErrors). nil: not counted.
	Failure   func(bucket string)
	Throttled func(mode, bucket string)
	Error     func(kind string)
	// Log receives the line of each cooldown started here (nil: not logged).
	Log *slog.Logger

	inFlight atomic.Int32
	running  sync.WaitGroup
}

func (t *KeyThrottle) now() time.Time {
	if t.Now != nil {
		return t.Now()
	}
	return time.Now()
}

func (t *KeyThrottle) timeout() time.Duration {
	if t.Timeout > 0 {
		return t.Timeout
	}
	return DefaultClientSignalTimeout
}

func (t *KeyThrottle) window() time.Duration {
	if t.Window > 0 {
		return t.Window
	}
	return DefaultAPIKeyAuthWindow
}

func (t *KeyThrottle) cooldown() time.Duration {
	if t.Cooldown > 0 {
		return t.Cooldown
	}
	return DefaultAPIKeyAuthCooldown
}

func (t *KeyThrottle) threshold(bucket string) int {
	if bucket == ThrottleBucketNet {
		if t.NetThreshold > 0 {
			return t.NetThreshold
		}
		return DefaultAPIKeyAuthNetThreshold
	}
	if t.IPThreshold > 0 {
		return t.IPThreshold
	}
	return DefaultAPIKeyAuthIPThreshold
}

func (t *KeyThrottle) mode() string {
	if t.Mode == nil {
		return ThrottleOff
	}
	return ThrottleModeOf(t.Mode())
}

func (t *KeyThrottle) err(kind string) {
	if t.Error != nil {
		t.Error(kind)
	}
}

// Wait waits for the failure recordings started so far (a draining shutdown; tests).
func (t *KeyThrottle) Wait() {
	t.running.Wait()
}

// ThrottleRequest is one request's throttle state: its mode, sources and decision, made once, at one
// Redis read, before the route runs; and whether a lookup on it found no key (a failure to record) or
// it was handed back to the app (which records it instead).
type ThrottleRequest struct {
	t         *KeyThrottle
	mode      string
	transport string
	sources   []ThrottleSource
	refusal   *ThrottleRefusal

	failed     atomic.Bool
	handedBack atomic.Bool
	finished   atomic.Bool
}

type throttleRequestKey struct{}

// Begin decides a public request before its route runs. It returns ctx unchanged and nil when there is
// nothing to decide: t nil, the flag off, a request carrying no API key (readRequestBearerCredential's
// token, which isApiKeyCredential accepts) or no edge-attested address, or a sample whose credential is
// a placeholder. Otherwise it reads the sources' cooldowns (one pipelined read; a failure fails open)
// and returns the request's state on the context it hands the route.
func (t *KeyThrottle) Begin(ctx context.Context, req *http.Request) (context.Context, *ThrottleRequest) {
	if t == nil || req == nil || credentialsRedacted(ctx) || sampleRead(ctx) {
		return ctx, nil
	}
	if _, sample := sampleCredentialOf(req); sample {
		return ctx, nil
	}
	mode := t.mode()
	if mode == ThrottleOff {
		return ctx, nil
	}
	c := RequestBearerCredential(req.Header.Get("Authorization"), req.URL.RawQuery, nil)
	if !c.HasToken || !IsAPIKeyCredential(c.Token) {
		return ctx, nil
	}
	sources := ThrottleSources(EdgeClientIP(req.Header))
	if len(sources) == 0 {
		return ctx, nil
	}
	r := &ThrottleRequest{t: t, mode: mode, transport: c.Transport, sources: sources}
	r.refusal = t.decide(ctx, mode, sources)
	return context.WithValue(ctx, throttleRequestKey{}, r), r
}

// decide is decide's cooldown read: the first source (address before network) whose stored end is
// after now is counted (Throttled) and, under enforce, is the refusal.
func (t *KeyThrottle) decide(ctx context.Context, mode string, sources []ThrottleSource) *ThrottleRefusal {
	cctx, cancel := context.WithTimeout(ctx, t.timeout())
	defer cancel()
	cmds := make([]*redis.StringCmd, len(sources))
	_, err := t.Redis.Pipelined(cctx, func(p redis.Pipeliner) error {
		for i, s := range sources {
			cmds[i] = p.Get(cctx, t.Prefix+ThrottleCooldownKey(s))
		}
		return nil
	})
	if err != nil && !errors.Is(err, redis.Nil) {
		t.err(KeyThrottleErrorRedis)
		return nil
	}
	nowMs := t.now().UnixMilli()
	for i, s := range sources {
		v, err := cmds[i].Result()
		if err != nil {
			continue // redis.Nil: not in cooldown
		}
		// Number(until): ASCII-trimmed, anything that is not a number is NaN, which is never after now.
		endsAt, perr := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if perr != nil || math.IsNaN(endsAt) || !(endsAt > float64(nowMs)) {
			continue
		}
		if t.Throttled != nil {
			t.Throttled(mode, s.Bucket)
		}
		if mode != ThrottleEnforce {
			return nil
		}
		return &ThrottleRefusal{Bucket: s.Bucket, RetryAfterSeconds: max(1, int64(math.Ceil((endsAt-float64(nowMs))/1000)))}
	}
	return nil
}

// Refusal is the request's refusal (enforce, a source in cooldown), or nil. Nil-safe.
func (r *ThrottleRequest) Refusal() *ThrottleRefusal {
	if r == nil {
		return nil
	}
	return r.refusal
}

// Transport is where the request's API key was read: TransportHeader or TransportQuery.
func (r *ThrottleRequest) Transport() string {
	if r == nil {
		return ""
	}
	return r.transport
}

// HandedBack reports whether the request was handed back to the app (MarkHandedBack). Nil-safe.
func (r *ThrottleRequest) HandedBack() bool {
	return r != nil && r.handedBack.Load()
}

func throttleOf(ctx context.Context) *ThrottleRequest {
	r, _ := ctx.Value(throttleRequestKey{}).(*ThrottleRequest)
	return r
}

// MarkHandedBack records that the request on ctx was handed back to the app, whose own lookup counts a
// failure: Finish then records none. A no-op on a request Begin did not decide.
func MarkHandedBack(ctx context.Context) {
	if r := throttleOf(ctx); r != nil {
		r.handedBack.Store(true)
	}
}

// lookupGate is the lookup's half of the throttle, called by every API-key lookup (readPrincipalUnmarked)
// before the key is read: the throttled request's fallback (ThrottleFallbackReason), so its key is
// never looked up here, or nil.
func lookupGate(ctx context.Context) error {
	if sampleRead(ctx) {
		return nil
	}
	if r := throttleOf(ctx); r != nil && r.refusal != nil {
		return throttledFallback()
	}
	return nil
}

func throttledFallback() error { return fallback.New(ThrottleFallbackReason) }

// noteKeyMiss marks the request on ctx as having presented a key the lookup matched to no live key.
func noteKeyMiss(ctx context.Context) {
	if sampleRead(ctx) {
		return
	}
	if r := throttleOf(ctx); r != nil {
		r.failed.Store(true)
	}
}

// Finish records the request's failure, once, when a lookup found no key and the request was not
// handed back to the app; in the background (never blocking the request), at most
// MaxKeyThrottleInFlight at once. Nil-safe.
func (r *ThrottleRequest) Finish(ctx context.Context) {
	if r == nil || !r.failed.Load() || r.handedBack.Load() || !r.finished.CompareAndSwap(false, true) {
		return
	}
	t := r.t
	if t.inFlight.Add(1) > MaxKeyThrottleInFlight {
		t.inFlight.Add(-1)
		t.err(KeyThrottleErrorBusy)
		return
	}
	bg := context.WithoutCancel(ctx)
	t.running.Add(1)
	go func() {
		defer t.running.Done()
		defer t.inFlight.Add(-1)
		t.recordFailure(bg, r.mode, r.sources)
	}()
}

// recordFailure is recordApiKeyAuthFailure: per source, the failure counted in its window (SET NX EX
// then INCR, in one MULTI, so the key always carries its TTL), and at or past the threshold the
// cooldown started if absent (SET NX EX of its end, epoch ms); the request that starts it logs.
func (t *KeyThrottle) recordFailure(ctx context.Context, mode string, sources []ThrottleSource) {
	now := t.now()
	window, cooldown := t.window(), t.cooldown()
	w := ClientWindowFor(now, window)
	for _, s := range sources {
		if t.Failure != nil {
			t.Failure(s.Bucket)
		}
		failures, err := t.take(ctx, t.Prefix+ThrottleFailureKey(s, w), window)
		if err != nil {
			t.err(KeyThrottleErrorRedis)
			continue
		}
		threshold := t.threshold(s.Bucket)
		if failures < int64(threshold) {
			continue
		}
		endsAt := now.UnixMilli() + cooldown.Milliseconds()
		started, err := t.startCooldown(ctx, t.Prefix+ThrottleCooldownKey(s), endsAt, cooldown)
		if err != nil {
			t.err(KeyThrottleErrorRedis)
			continue
		}
		if started && t.Log != nil {
			t.Log.LogAttrs(ctx, slog.LevelWarn, "api-key-auth-throttle", slog.String("mode", mode),
				slog.String("bucket", s.Bucket), slog.String("source", s.ID), slog.Int64("failures", failures),
				slog.Int("threshold", threshold), slog.Int("windowSeconds", int(window/time.Second)),
				slog.Int("cooldownSeconds", int(cooldown/time.Second)))
		}
	}
}

// take is takeClusterWindowCount: MULTI SET key 0 NX EX window, INCR key; the total after it.
func (t *KeyThrottle) take(ctx context.Context, key string, window time.Duration) (int64, error) {
	cctx, cancel := context.WithTimeout(ctx, t.timeout())
	defer cancel()
	var incr *redis.IntCmd
	if _, err := t.Redis.TxPipelined(cctx, func(p redis.Pipeliner) error {
		p.SetNX(cctx, key, "0", window)
		incr = p.Incr(cctx, key)
		return nil
	}); err != nil && !errors.Is(err, redis.Nil) {
		return 0, err
	}
	return incr.Result()
}

// startCooldown is the cooldown's SET NX EX: true when this call set it.
func (t *KeyThrottle) startCooldown(ctx context.Context, key string, endsAt int64, cooldown time.Duration) (bool, error) {
	cctx, cancel := context.WithTimeout(ctx, t.timeout())
	defer cancel()
	var set *redis.BoolCmd
	if _, err := t.Redis.Pipelined(cctx, func(p redis.Pipeliner) error {
		set = p.SetNX(cctx, key, strconv.FormatInt(endsAt, 10), cooldown)
		return nil
	}); err != nil && !errors.Is(err, redis.Nil) {
		return false, err
	}
	if errors.Is(set.Err(), redis.Nil) {
		return false, nil
	}
	return set.Result()
}
