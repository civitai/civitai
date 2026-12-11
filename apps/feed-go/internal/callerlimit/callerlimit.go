// Package callerlimit is the app's signed-in tRPC caller rate limit (src/server/trpc/caller-rate-limit.ts),
// for the tRPC calls this service answers itself. Both services count into the same fixed-window counters
// on the cache cluster, under the same key prefix, with the same script, so one caller's calls answered by
// either side fill one budget. Keys, windows, limits, TTLs, the script, the flag's modes and the limits of
// a variant attachment are the app's, byte for byte; both sides are held to the hand-written
// testdata/trpc-caller-limit/cases.json.
//
// What is counted: one call to a procedure, per caller and per account. A caller is an API key
// (`key:<id>`), an OAuth client for its user (`oauth:<clientId>`) or a session (`session`); the account is
// the user. Image detail procedures (ImageDetailProcedures) also count against their own, lower group.
// Every counter of one caller carries the account's hash tag (`{u:<id>}`), so the script runs in one slot.
//
// The mode is the app's variant flag Flag: `off`/`off-…` counts nothing; `enforce`/`enforce-…` waits on
// the count and refuses a call over a limit; any other variant, or no match, is log-only (counted off the
// request path, never refused). This package reads the flag for the global entity (flipt.VariantDetail):
// the app evaluates it per user and site, so only a rule that answers every user and site alike (the
// all-users rule it carries today) is answered here as the app answers it.
//
// A store failure or timeout admits the call (abuse control on reads, not authorization), as in the app.
package callerlimit

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Flag is FLIPT_FEATURE_FLAGS.TRPC_CALLER_RATE_LIMIT: a variant flag.
const Flag = "trpc-caller-rate-limit"

// Message is CALLER_RATE_LIMIT_MESSAGE: the refusal's prose.
const Message = "Too many requests from this account or API key. Please slow down and retry shortly."

// KeyPrefix is COUNTER_KEY_PREFIX: the counters' namespace, under the store's key prefix
// (prefixCacheKey: CACHE_KEY_NAMESPACE outside production).
const KeyPrefix = "trpc:caller-limit"

// CounterTTLSlackSeconds is COUNTER_TTL_SLACK_SECONDS: a counter outlives its window by this much.
const CounterTTLSlackSeconds = 10

// LogDeadline is LOG_DEADLINE_MS: how long a log-only count (off the request path) may take.
const LogDeadline = time.Second

// DefaultEnforceDeadline is TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS's default (src/env/server-schema.ts):
// how long an enforcing count may hold the call before it is admitted uncounted.
const DefaultEnforceDeadline = 500 * time.Millisecond

// The modes (the variant key's reading, and the `mode` metric label).
const (
	ModeOff     = "off"
	ModeLog     = "log"
	ModeEnforce = "enforce"
)

// ModeOfVariant is callerRateLimitModeOfVariant: `off`/`off-…` and `enforce`/`enforce-…`; anything else
// (an empty key included) is log-only.
func ModeOfVariant(key string) string {
	switch {
	case key == "off" || strings.HasPrefix(key, "off-"):
		return ModeOff
	case key == "enforce" || strings.HasPrefix(key, "enforce-"):
		return ModeEnforce
	}
	return ModeLog
}

// The limit groups and scopes (CallerLimitGroup, CallerLimitScope).
const (
	GroupGeneral     = "general"
	GroupImageDetail = "image_detail"
	ScopeCaller      = "caller"
	ScopeAccount     = "account"
)

// The caller kinds (CallerKind).
const (
	KindAPIKey  = "api_key"
	KindOAuth   = "oauth"
	KindSession = "session"
)

// ImageDetailProcedures is IMAGE_DETAIL_PROCEDURES: the image detail reads, which also count against the
// image_detail group.
var ImageDetailProcedures = map[string]bool{
	"image.get":                  true,
	"image.getDetail":            true,
	"image.getGenerationData":    true,
	"image.getStats":             true,
	"image.getPublicProcessData": true,
	"image.getResources":         true,
}

// Window is CallerLimitWindow: at most Max calls in each fixed window of WindowSeconds.
type Window struct {
	Max           int
	WindowSeconds int
}

// GroupLimits are one group's windows per scope.
type GroupLimits struct {
	Caller  []Window
	Account []Window
}

// Limits is CallerRateLimits.
type Limits struct {
	General     GroupLimits
	ImageDetail GroupLimits
}

// DefaultLimits is CALLER_RATE_LIMITS.
var DefaultLimits = Limits{
	General: GroupLimits{
		Caller:  []Window{{Max: 6000, WindowSeconds: 60}, {Max: 1500, WindowSeconds: 10}},
		Account: []Window{{Max: 12000, WindowSeconds: 60}},
	},
	ImageDetail: GroupLimits{
		Caller:  []Window{{Max: 600, WindowSeconds: 60}, {Max: 150, WindowSeconds: 10}},
		Account: []Window{{Max: 1200, WindowSeconds: 60}},
	},
}

func (l Limits) group(g string) GroupLimits {
	if g == GroupImageDetail {
		return l.ImageDetail
	}
	return l.General
}

func (g GroupLimits) scope(s string) []Window {
	if s == ScopeAccount {
		return g.Account
	}
	return g.Caller
}

// Attachment bounds (MAX_WINDOW_SECONDS, MAX_WINDOWS_PER_SCOPE).
const (
	maxWindowSeconds   = 3600
	maxWindowsPerScope = 4
	maxSafeInteger     = 1<<53 - 1
)

// ParseAttachment is parseCallerLimitAttachment: the limits a variant attachment's JSON sets, and
// whether it was read. Its JSON, every part optional:
//
//	{ "limits": { "<general|image_detail>": { "<caller|account>": [{ "max": n, "windowSeconds": s }] } } }
//
// Each group and scope it names replaces that group and scope of DefaultLimits whole. Malformed in ANY
// part (not JSON, an unknown key, an empty or over-long window list, a `max` or `windowSeconds` that is
// not a positive safe integer, a window over an hour, two windows of one length) is (DefaultLimits,
// false). An empty attachment is (DefaultLimits, true).
func ParseAttachment(raw string) (Limits, bool) {
	if raw == "" {
		return DefaultLimits, true
	}
	var top map[string]json.RawMessage
	if !decodeObject([]byte(raw), &top) {
		return DefaultLimits, false
	}
	for k := range top {
		if k != "limits" {
			return DefaultLimits, false
		}
	}
	limitsRaw, ok := top["limits"]
	if !ok {
		return DefaultLimits, true
	}
	var byGroup map[string]json.RawMessage
	if !decodeObject(limitsRaw, &byGroup) {
		return DefaultLimits, false
	}
	for g := range byGroup {
		if g != GroupGeneral && g != GroupImageDetail {
			return DefaultLimits, false
		}
	}
	out := DefaultLimits
	for _, g := range []string{GroupGeneral, GroupImageDetail} {
		scopesRaw, ok := byGroup[g]
		if !ok {
			continue
		}
		var byScope map[string]json.RawMessage
		if !decodeObject(scopesRaw, &byScope) {
			return DefaultLimits, false
		}
		for s := range byScope {
			if s != ScopeCaller && s != ScopeAccount {
				return DefaultLimits, false
			}
		}
		gl := DefaultLimits.group(g)
		for _, s := range []string{ScopeCaller, ScopeAccount} {
			windowsRaw, ok := byScope[s]
			if !ok {
				continue
			}
			windows, ok := parseWindows(windowsRaw)
			if !ok {
				return DefaultLimits, false
			}
			if s == ScopeCaller {
				gl.Caller = windows
			} else {
				gl.Account = windows
			}
		}
		if g == GroupGeneral {
			out.General = gl
		} else {
			out.ImageDetail = gl
		}
	}
	return out, true
}

// decodeObject decodes raw into out when it is a JSON object (not null, not an array), as the app's
// `typeof v === 'object' && v !== null && !Array.isArray(v)` reads it.
func decodeObject(raw []byte, out *map[string]json.RawMessage) bool {
	t := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(t, "{") {
		return false
	}
	return json.Unmarshal(raw, out) == nil && *out != nil
}

func parseWindows(raw json.RawMessage) ([]Window, bool) {
	t := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(t, "[") {
		return nil, false
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil || len(items) < 1 || len(items) > maxWindowsPerScope {
		return nil, false
	}
	out := make([]Window, 0, len(items))
	seen := map[int]bool{}
	for _, it := range items {
		var w map[string]json.RawMessage
		if !decodeObject(it, &w) || len(w) != 2 {
			return nil, false
		}
		maxRaw, ok1 := w["max"]
		wsRaw, ok2 := w["windowSeconds"]
		if !ok1 || !ok2 {
			return nil, false
		}
		maxN, ok1 := safeInteger(maxRaw)
		ws, ok2 := safeInteger(wsRaw)
		if !ok1 || !ok2 || maxN < 1 || ws < 1 || ws > maxWindowSeconds {
			return nil, false
		}
		// Two windows of one length would share a counter key.
		if seen[int(ws)] {
			return nil, false
		}
		seen[int(ws)] = true
		out = append(out, Window{Max: int(maxN), WindowSeconds: int(ws)})
	}
	return out, true
}

// safeInteger is Number.isSafeInteger of a JSON value as JSON.parse reads it: a number (not a string,
// a boolean or null) whose double is an integer of magnitude at most 2^53-1.
func safeInteger(raw json.RawMessage) (int64, bool) {
	t := strings.TrimSpace(string(raw))
	if t == "" || (t[0] != '-' && (t[0] < '0' || t[0] > '9')) {
		return 0, false
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return 0, false
	}
	if math.IsInf(f, 0) || math.IsNaN(f) || f != math.Trunc(f) || math.Abs(f) > maxSafeInteger {
		return 0, false
	}
	return int64(f), true
}

// Subject is CallerSubject: who a call is counted against.
type Subject struct {
	Kind   string
	UserID int
	// Bucket is the caller's own bucket: `key:<id>`, `oauth:<clientId>` or `session`.
	Bucket        string
	APIKeyID      int
	OAuthClientID string
}

// SessionSubject is a session caller's subject.
func SessionSubject(userID int) Subject {
	return Subject{Kind: KindSession, UserID: userID, Bucket: "session"}
}

// APIKeySubject is an API key's subject (bucket `key:<id>`).
func APIKeySubject(userID, apiKeyID int) Subject {
	return Subject{Kind: KindAPIKey, UserID: userID, Bucket: "key:" + strconv.Itoa(apiKeyID), APIKeyID: apiKeyID}
}

// OAuthSubject is an OAuth client's subject for its user (bucket `oauth:<clientId>`): a rotating access
// token's key id is not its bucket.
func OAuthSubject(userID, apiKeyID int, clientID string) Subject {
	return Subject{Kind: KindOAuth, UserID: userID, Bucket: "oauth:" + clientID, APIKeyID: apiKeyID, OAuthClientID: clientID}
}

// Counter is CallerLimitCounter. Key is without the store's key prefix.
type Counter struct {
	Key           string
	Group, Scope  string
	Max           int
	WindowSeconds int
	// WindowEndsAt is when the window ends, epoch seconds.
	WindowEndsAt int64
}

// Counters is callerLimitCounters: the counters one call to path adds to, in the app's order (general
// then image_detail; caller then account; each scope's windows in order).
func Counters(s Subject, path string, now time.Time, limits Limits) []Counter {
	groups := []string{GroupGeneral}
	if ImageDetailProcedures[path] {
		groups = append(groups, GroupImageDetail)
	}
	nowSec := floorDiv(now.UnixMilli(), 1000)
	var out []Counter
	for _, g := range groups {
		for _, sc := range []string{ScopeCaller, ScopeAccount} {
			bucket := s.Bucket
			if sc == ScopeAccount {
				bucket = "account"
			}
			for _, w := range limits.group(g).scope(sc) {
				index := floorDiv(nowSec, int64(w.WindowSeconds))
				out = append(out, Counter{
					Key: KeyPrefix + ":{u:" + strconv.Itoa(s.UserID) + "}:" + bucket + ":" + g + ":" +
						strconv.Itoa(w.WindowSeconds) + ":" + strconv.FormatInt(index, 10),
					Group: g, Scope: sc, Max: w.Max, WindowSeconds: w.WindowSeconds,
					WindowEndsAt: (index + 1) * int64(w.WindowSeconds),
				})
			}
		}
	}
	return out
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if (a%b != 0) && ((a < 0) != (b < 0)) {
		q--
	}
	return q
}

// ScriptArgs is callerLimitScriptArgs: three values per counter, in order: its TTL in seconds (window
// plus CounterTTLSlackSeconds), its limit, and its scope (`c` caller, `a` account).
func ScriptArgs(counters []Counter) []any {
	out := make([]any, 0, 3*len(counters))
	for _, c := range counters {
		scope := "c"
		if c.Scope == ScopeAccount {
			scope = "a"
		}
		out = append(out, strconv.Itoa(c.WindowSeconds+CounterTTLSlackSeconds), strconv.Itoa(c.Max), scope)
	}
	return out
}

// Script is CALLER_LIMIT_SCRIPT, character for character: counts one call and answers every counter's
// total. The caller's own counters are added to first; if any is then over its limit, the account's are
// left alone and answered 0.
const Script = `
local out = {}
local over = false
for i, key in ipairs(KEYS) do
  if ARGV[3 * i] == 'c' then
    local c = redis.call('INCR', key)
    if c == 1 then redis.call('EXPIRE', key, tonumber(ARGV[3 * i - 2])) end
    if c > tonumber(ARGV[3 * i - 1]) then over = true end
    out[i] = c
  end
end
for i, key in ipairs(KEYS) do
  if ARGV[3 * i] == 'a' then
    if over then
      out[i] = 0
    else
      local c = redis.call('INCR', key)
      if c == 1 then redis.call('EXPIRE', key, tonumber(ARGV[3 * i - 2])) end
      out[i] = c
    end
  end
end
return out
`

// RefundScript takes back one call this service counted and then handed to the app, which counts it
// itself: each key named is decremented if it still exists (a key that has expired is not re-created,
// so none is ever left without its TTL). This service's own; the app never refunds.
const RefundScript = `
for _, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 1 then redis.call('DECR', key) end
end
return 0
`

// The store failure kinds (countTrpcCallerLimitStoreFailure's): the script failed, passed its deadline,
// or answered something that is not one total per counter.
const (
	FailureError    = "error"
	FailureTimeout  = "timeout"
	FailureBadReply = "bad_reply"
)

// Settings are one call's mode and limits (CallerRateLimitSettings).
type Settings struct {
	Mode   string
	Limits Limits
}

// DefaultSettings is DEFAULT_SETTINGS: log-only at DefaultLimits (no match, no answer).
var DefaultSettings = Settings{Mode: ModeLog, Limits: DefaultLimits}

// Verdict is one count: whether the call is over a limit (and when it may retry), and what it added,
// for a Refund.
type Verdict struct {
	// Counted is set when the store answered one total per counter.
	Counted bool
	// Failure is the store failure kind when not Counted.
	Failure           string
	Limited           bool
	RetryAfterSeconds int64
	// added are the prefixed keys the script incremented (every caller counter, and the account counters
	// unless a caller counter went over).
	added []string
}

// Limiter counts calls. The zero value is unusable: Redis is required.
type Limiter struct {
	// Redis is the cache cluster; Prefix its key prefix (CACHE_KEY_NAMESPACE outside production).
	Redis  redis.UniversalClient
	Prefix string
	// EnforceDeadline bounds an enforcing count (0: DefaultEnforceDeadline).
	EnforceDeadline time.Duration
	// Now is the wall clock (nil: time.Now).
	Now func() time.Time
	// Log receives the line of each first call over a limit in a window (nil: not logged).
	Log *slog.Logger

	mu          sync.Mutex
	attachments map[string]Limits // parsed attachments by their text (at most attachmentCacheMax)
}

// attachmentCacheMax is ATTACHMENT_CACHE_MAX: past it the parsed attachments are dropped.
const attachmentCacheMax = 64

func (l *Limiter) now() time.Time {
	if l.Now != nil {
		return l.Now()
	}
	return time.Now()
}

// SettingsOf is callerRateLimitSettings over one evaluation of Flag: no match is DefaultSettings; a
// match's mode is its key's (ModeOfVariant) and its limits its attachment's (ParseAttachment; malformed
// is DefaultLimits, logged once per process).
func (l *Limiter) SettingsOf(match bool, key, attachment string) Settings {
	if !match {
		return DefaultSettings
	}
	return Settings{Mode: ModeOfVariant(key), Limits: l.limitsOf(attachment)}
}

func (l *Limiter) limitsOf(raw string) Limits {
	if raw == "" {
		return DefaultLimits
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if v, ok := l.attachments[raw]; ok {
		return v
	}
	limits, ok := ParseAttachment(raw)
	if !ok && l.Log != nil {
		a := raw
		if len(a) > 500 {
			a = a[:500]
		}
		l.Log.Error("Malformed trpc-caller-rate-limit variant attachment; using the default limits", "name", Flag, "attachment", a)
	}
	if l.attachments == nil || len(l.attachments) >= attachmentCacheMax {
		l.attachments = map[string]Limits{}
	}
	l.attachments[raw] = limits
	return limits
}

// Count is countCallerCall: one call to path by s, counted against every counter in one script call
// bounded by the mode's deadline. It never fails: a store failure is a Verdict not Counted (and not
// Limited).
func (l *Limiter) Count(ctx context.Context, s Subject, path, mode string, limits Limits) Verdict {
	deadline := LogDeadline
	if mode == ModeEnforce {
		deadline = l.EnforceDeadline
		if deadline <= 0 {
			deadline = DefaultEnforceDeadline
		}
	}
	now := l.now()
	counters := Counters(s, path, now, limits)
	keys := make([]string, len(counters))
	for i, c := range counters {
		keys[i] = l.Prefix + c.Key
	}
	cctx, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()
	var cmd *redis.Cmd
	_, err := l.Redis.Pipelined(cctx, func(p redis.Pipeliner) error {
		cmd = p.Eval(cctx, Script, keys, ScriptArgs(counters)...)
		return nil
	})
	if err == nil && cmd != nil {
		err = cmd.Err()
	}
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || cctx.Err() != nil {
			return Verdict{Failure: FailureTimeout}
		}
		return Verdict{Failure: FailureError}
	}
	reply, ok := cmd.Val().([]any)
	if !ok || len(reply) != len(counters) {
		return Verdict{Failure: FailureBadReply}
	}
	v := Verdict{Counted: true}
	nowSec := floorDiv(now.UnixMilli(), 1000)
	for i, c := range counters {
		n, ok := reply[i].(int64)
		if !ok {
			// The app's Number(reply[i]) of a non-number is NaN: never over.
			continue
		}
		if n != 0 || c.Scope == ScopeCaller {
			v.added = append(v.added, keys[i])
		}
		if n <= int64(c.Max) {
			continue
		}
		crossed := n == int64(c.Max)+1
		l.reportOver(ctx, s, c, path, mode, crossed)
		v.Limited = true
		v.RetryAfterSeconds = max(v.RetryAfterSeconds, max(1, c.WindowEndsAt-nowSec))
	}
	return v
}

func (l *Limiter) reportOver(ctx context.Context, s Subject, c Counter, path, mode string, crossed bool) {
	if !crossed || l.Log == nil {
		return
	}
	// Ids only: never the key, a token, an email or an address (reportOver's payload).
	attrs := []slog.Attr{
		slog.String("name", Flag), slog.String("mode", mode), slog.String("group", c.Group),
		slog.String("scope", c.Scope), slog.String("callerKind", s.Kind), slog.Int("limit", c.Max),
		slog.Int("windowSeconds", c.WindowSeconds), slog.String("path", path), slog.Int("userId", s.UserID),
	}
	if s.APIKeyID > 0 {
		attrs = append(attrs, slog.Int("apiKeyId", s.APIKeyID))
	}
	if s.OAuthClientID != "" {
		attrs = append(attrs, slog.String("oauthClientId", s.OAuthClientID))
	}
	l.Log.LogAttrs(ctx, slog.LevelWarn, s.Kind+" over the "+c.Group+" "+c.Scope+" limit ("+mode+")", attrs...)
}

// Refund takes back what v counted (RefundScript), bounded by LogDeadline. A verdict that counted
// nothing refunds nothing (nil).
func (l *Limiter) Refund(ctx context.Context, v Verdict) error {
	if !v.Counted || len(v.added) == 0 {
		return nil
	}
	cctx, cancel := context.WithTimeout(ctx, LogDeadline)
	defer cancel()
	var cmd *redis.Cmd
	_, err := l.Redis.Pipelined(cctx, func(p redis.Pipeliner) error {
		cmd = p.Eval(cctx, RefundScript, v.added)
		return nil
	})
	if err == nil && cmd != nil {
		err = cmd.Err()
	}
	return err
}
