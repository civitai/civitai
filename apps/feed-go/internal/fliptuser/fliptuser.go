// Package fliptuser is how the Node app targets a Flipt evaluation at a viewer, for the Go services
// that evaluate the same per-viewer flags: the entity id and context Node's
// isFlipt(flag, String(user.id), buildFliptContext(user)) sends (Target, TargetFromSession,
// UserContext, AnonymousContext), and a bounded per-viewer cache of the Flipt server's boolean
// answers (UserFlag).
//
// 🔴 TWO BYTE-IDENTICAL COPIES: apps/feed-go/internal/fliptuser and apps/beacon-go/internal/fliptuser.
// Each Go module here is self-contained (its Docker build context is the app directory), so neither
// can import the other; parity_test.go in each module compares the two copies file for file, so a
// change made to one only fails in both CIs. vectors.json is written from the REAL Node builder by
// apps/beacon-go/testdata/golden/flipt-context-gen.ts (both copies at once) and pinned by
// fliptuser_test.go.
//
// Stdlib only: a copy must compile in either module.
package fliptuser

import (
	"context"
	"errors"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Target is the session user as Node's buildFliptContext reads it (packages/civitai-flipt/src/
// context.ts, extended by src/server/services/feature-flags.service.ts with isInCreatorProgram).
type Target struct {
	ID          int
	IsModerator bool
	// Tier is the session's `tier`; nil when absent or null (Node's `user.tier ?? 'free'`).
	Tier               *string
	IsEarlyAdopter     bool
	AppBuilderApproved bool
	// InCreatorProgram is Flags.hasFlag(onboarding, OnboardingSteps.CreatorProgram) (InCreatorProgram).
	InCreatorProgram bool
}

// UserContext is buildFliptContext(user) as the Node app builds it for a signed-in user: every value
// a string, `deploymentId` only when deploymentID (FLIPT_DEPLOYMENT_ID) is set.
func UserContext(u Target, deploymentID string) map[string]string {
	tier := "free"
	if u.Tier != nil {
		tier = *u.Tier
	}
	ctx := map[string]string{
		"userId":             strconv.Itoa(u.ID),
		"isModerator":        strconv.FormatBool(u.IsModerator),
		"tier":               tier,
		"isLoggedIn":         "true",
		"isMember":           strconv.FormatBool(u.Tier != nil && *u.Tier != "" && *u.Tier != "free"),
		"isEarlyAdopter":     strconv.FormatBool(u.IsEarlyAdopter),
		"appBuilderApproved": strconv.FormatBool(u.AppBuilderApproved),
		"isInCreatorProgram": strconv.FormatBool(u.InCreatorProgram),
	}
	if deploymentID != "" {
		ctx["deploymentId"] = deploymentID
	}
	return ctx
}

// AnonymousEntityID is the entity id the Node app's feature flags evaluate a request without a session
// user with (hasFeature: `user ? String(user.id) : 'anonymous'`).
const AnonymousEntityID = "anonymous"

// AnonymousContext is buildFliptContext() as the Node app builds it without a user: `isLoggedIn`
// 'false', and `deploymentId` only when deploymentID (FLIPT_DEPLOYMENT_ID) is set.
func AnonymousContext(deploymentID string) map[string]string {
	ctx := map[string]string{"isLoggedIn": "false"}
	if deploymentID != "" {
		ctx["deploymentId"] = deploymentID
	}
	return ctx
}

// CreatorProgram is OnboardingSteps.CreatorProgram (src/server/common/enums.ts).
const CreatorProgram = 16

// InCreatorProgram is Flags.hasFlag(onboarding, CreatorProgram) for a number: `(onboarding | flag) ===
// onboarding`, on JS's int32 bitwise result, so a value outside int32 is never a member (ToInt32 of
// it differs from the value itself). A negative int32 with the bit set is one.
func InCreatorProgram(onboarding int) bool {
	return onboarding >= math.MinInt32 && onboarding <= math.MaxInt32 && onboarding&CreatorProgram != 0
}

// The session keys TargetFromSession can refuse (its doubt result).
const (
	KeyIsModerator        = "isModerator"
	KeyTier               = "tier"
	KeyIsEarlyAdopter     = "isEarlyAdopter"
	KeyAppBuilderApproved = "appBuilderApproved"
	KeyOnboarding         = "onboarding"
)

// TargetFromSession reads a cached session user (the decoded `session:data2:<id>` value) as
// buildFliptContext does, for the verified user id. doubt is "" when every targeting property has a
// type Node's session carries (SessionUser: a boolean, a string tier, a number onboarding, each also
// absent or null); otherwise it is the first key (in the Key* order above) whose value does not, and
// the caller must not evaluate: Node's `!!value` of a string or a number, or a non-string tier
// written into the context as itself, is not something to reproduce by guessing.
//
// onboarding is total: Flags.hasFlag of anything but a number is false (`(x | 16) === x` with a
// strict comparison), so only a number can be a member, and an integer number is read by
// InCreatorProgram. A fraction is never a member (ToInt32 drops it, so the result differs).
func TargetFromSession(id int, m map[string]any) (t Target, doubt string) {
	t.ID = id
	var ok bool
	if t.IsModerator, ok = flag(m, KeyIsModerator); !ok {
		return Target{}, KeyIsModerator
	}
	switch v := m[KeyTier].(type) {
	case nil:
	case string:
		t.Tier = &v
	default:
		return Target{}, KeyTier
	}
	if t.IsEarlyAdopter, ok = flag(m, KeyIsEarlyAdopter); !ok {
		return Target{}, KeyIsEarlyAdopter
	}
	if t.AppBuilderApproved, ok = flag(m, KeyAppBuilderApproved); !ok {
		return Target{}, KeyAppBuilderApproved
	}
	if n, ok := number(m[KeyOnboarding]); ok {
		t.InCreatorProgram = InCreatorProgram(n)
	}
	return t, ""
}

// flag reads an optional boolean: absent or null is false.
func flag(m map[string]any, key string) (bool, bool) {
	switch v := m[key].(type) {
	case nil:
		return false, true
	case bool:
		return v, true
	}
	return false, false
}

// number reads an integer-valued number of any decoded width; false for anything else (a fraction, a
// numeric string, a value past int's range), none of which Flags.hasFlag can count as a member.
func number(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int8:
		return int(n), true
	case int16:
		return int(n), true
	case int32:
		return int(n), true
	case int64:
		return int(n), true
	case uint8:
		return int(n), true
	case uint16:
		return int(n), true
	case uint32:
		return int(n), true
	case uint64:
		if n > math.MaxInt32 {
			// Past int32 either way: not a member, whatever int's width.
			return 0, false
		}
		return int(n), true
	case float32:
		return floatInt(float64(n))
	case float64:
		return floatInt(n)
	}
	return 0, false
}

func floatInt(f float64) (int, bool) {
	if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
		return 0, false
	}
	return int(f), true
}

// ErrBackoff is UserFlag answering without asking Flipt, because a read failed within Backoff.
var ErrBackoff = errors.New("flipt: backing off after a failed read")

// UserFlag answers one boolean flag per entity id and context, as Node's isFlipt(flag, entityId,
// context) does, by asking the Flipt server and caching each answer for TTL.
//
// What it does NOT do: hold Flipt's rules. A cache miss is one request to the Flipt server, on the
// caller's request path; an answer it has cached is a map read. The server evaluates with its own
// evaluator, not the engine Node runs: Flipt computes a boolean threshold rollout the same way in
// both (crc32 of entity id + flag key, mod 100) and matches segment constraints on the context, but
// that is not parity-checked here, so the caller must make a disagreement safe in both directions.
//
// Every failure is returned (never cached, never read as off): an unreachable server, a non-200, a
// flag Flipt does not know, the client's per-read timeout. After one, for Backoff, every uncached
// read answers ErrBackoff without a request, so an outage costs one timeout per Backoff rather than
// one per call. A read that failed because the caller's own context ended starts no backoff: the
// next viewer is still asked.
// Safe for concurrent use.
type UserFlag struct {
	read func(ctx context.Context, entityID string, evalCtx map[string]string) (bool, error)
	// TTL is how long an answer is reused (0: DefaultUserTTL). A flip reaches a cached viewer within it.
	TTL time.Duration
	// Backoff is how long a failed read stops further reads (0: DefaultUserBackoff).
	Backoff time.Duration
	// MaxEntries bounds the cache (0: DefaultUserMaxEntries). When it is full, expired entries are
	// dropped, and if none were, every entry.
	MaxEntries int
	// Now is the clock (nil: time.Now).
	Now func() time.Time

	mu       sync.Mutex
	entries  map[string]userEntry
	failedAt time.Time // zero: no failure within Backoff
}

type userEntry struct {
	on      bool
	expires time.Time
}

const (
	// DefaultUserTTL is UserFlag's default TTL.
	DefaultUserTTL = 30 * time.Second
	// DefaultUserBackoff is UserFlag's default Backoff.
	DefaultUserBackoff = 5 * time.Second
	// DefaultUserMaxEntries is UserFlag's default MaxEntries (Node's eval cache holds 10 000).
	DefaultUserMaxEntries = 10_000
)

// NewUserFlag is a UserFlag over read: one boolean evaluation by the Flipt server of one flag, for
// an entity id and a context.
func NewUserFlag(read func(ctx context.Context, entityID string, evalCtx map[string]string) (bool, error)) *UserFlag {
	return &UserFlag{read: read}
}

// Enabled is the flag for entityID with evalCtx: a cached answer younger than TTL, else a read.
func (f *UserFlag) Enabled(ctx context.Context, entityID string, evalCtx map[string]string) (bool, error) {
	key := cacheKey(entityID, evalCtx)
	now := f.now()
	f.mu.Lock()
	if e, ok := f.entries[key]; ok && now.Before(e.expires) {
		f.mu.Unlock()
		return e.on, nil
	}
	if !f.failedAt.IsZero() && now.Sub(f.failedAt) < f.backoff() {
		f.mu.Unlock()
		return false, ErrBackoff
	}
	f.mu.Unlock()

	on, err := f.read(ctx, entityID, evalCtx)
	now = f.now()
	f.mu.Lock()
	defer f.mu.Unlock()
	if err != nil {
		// The caller's own context ended (its request was cancelled or ran out of budget): that says
		// nothing about Flipt, so it starts no backoff. The client's own per-read timeout is a
		// child of ctx, so ctx is still live when that one fires: it backs off.
		if ctx.Err() == nil {
			f.failedAt = now
		}
		return false, err
	}
	f.failedAt = time.Time{}
	if f.entries == nil {
		f.entries = map[string]userEntry{}
	}
	if len(f.entries) >= f.maxEntries() {
		for k, e := range f.entries {
			if !now.Before(e.expires) {
				delete(f.entries, k)
			}
		}
		if len(f.entries) >= f.maxEntries() {
			clear(f.entries)
		}
	}
	f.entries[key] = userEntry{on: on, expires: now.Add(f.ttl())}
	return on, nil
}

// cacheKey is the entity id and the context's pairs in key order: one viewer whose targeting
// properties change (a tier, a moderator grant) is a new key, as Node's eval cache keys it.
func cacheKey(entityID string, evalCtx map[string]string) string {
	keys := make([]string, 0, len(evalCtx))
	for k := range evalCtx {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString(entityID)
	for _, k := range keys {
		b.WriteByte(0)
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(evalCtx[k])
	}
	return b.String()
}

func (f *UserFlag) now() time.Time {
	if f.Now != nil {
		return f.Now()
	}
	return time.Now()
}

func (f *UserFlag) ttl() time.Duration {
	if f.TTL > 0 {
		return f.TTL
	}
	return DefaultUserTTL
}

func (f *UserFlag) backoff() time.Duration {
	if f.Backoff > 0 {
		return f.Backoff
	}
	return DefaultUserBackoff
}

func (f *UserFlag) maxEntries() int {
	if f.MaxEntries > 0 {
		return f.MaxEntries
	}
	return DefaultUserMaxEntries
}
