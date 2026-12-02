package fliptuser

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"reflect"
	"strconv"
	"testing"
	"time"
)

// vectorFile is vectors.json: what the real Node buildFliptContext builds for each session user
// (flipt-context-gen.ts).
type vectorFile struct {
	GeneratedBy string `json:"generatedBy"`
	Cases       []struct {
		Name         string            `json:"name"`
		User         map[string]any    `json:"user"`
		DeploymentID *string           `json:"deploymentId"`
		Canonical    bool              `json:"canonical"`
		EntityID     *string           `json:"entityId"`
		Context      map[string]string `json:"context"`
	} `json:"cases"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	b, err := os.ReadFile("vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectorFile
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// Every vector: a canonical signed-in user's context and entity id are Node's, byte for byte; a
// non-canonical one (a boolean property holding a string or a number) is a doubt naming its key, never
// a context; a signed-out one is AnonymousContext. The counts are pinned so a vector file that lost its
// cases (or a loop that skipped them) cannot pass.
func TestNodeVectors(t *testing.T) {
	v := loadVectors(t)
	if v.GeneratedBy != "apps/beacon-go/testdata/golden/flipt-context-gen.ts" {
		t.Fatalf("generatedBy %q", v.GeneratedBy)
	}
	wantDoubt := map[string]string{
		"moderator-string-false": KeyIsModerator,
		"moderator-number":       KeyIsModerator,
		"early-adopter-string":   KeyIsEarlyAdopter,
		"app-builder-zero":       KeyAppBuilderApproved,
	}
	var signedIn, signedOut, doubts int
	for _, c := range v.Cases {
		dep := ""
		if c.DeploymentID != nil {
			dep = *c.DeploymentID
		}
		if c.User == nil {
			signedOut++
			if got := AnonymousContext(dep); !reflect.DeepEqual(got, c.Context) {
				t.Errorf("%s: %v, want Node's %v", c.Name, got, c.Context)
			}
			continue
		}
		id, ok := c.User["id"].(float64)
		if !ok || c.EntityID == nil {
			t.Fatalf("%s: no id / entity id", c.Name)
		}
		if got := strconv.Itoa(int(id)); got != *c.EntityID {
			t.Errorf("%s: entity id %q, want Node's %q", c.Name, got, *c.EntityID)
		}
		target, doubt := TargetFromSession(int(id), c.User)
		if !c.Canonical {
			doubts++
			if doubt != wantDoubt[c.Name] || doubt == "" {
				t.Errorf("%s: doubt %q, want %q", c.Name, doubt, wantDoubt[c.Name])
			}
			continue
		}
		signedIn++
		if doubt != "" {
			t.Errorf("%s: doubt %q on a canonical user", c.Name, doubt)
			continue
		}
		if got := UserContext(target, dep); !reflect.DeepEqual(got, c.Context) {
			t.Errorf("%s: %v, want Node's %v", c.Name, got, c.Context)
		}
	}
	if signedIn != 26 || signedOut != 2 || doubts != len(wantDoubt) {
		t.Fatalf("%d signed-in, %d signed-out, %d doubt vectors; want 26, 2, %d", signedIn, signedOut, doubts, len(wantDoubt))
	}
}

// Pinned literals for the properties the vectors carry: the moderator who is every other property too,
// and the creator-program bit at its edges.
func TestUserContextLiterals(t *testing.T) {
	gold := "gold"
	got := UserContext(Target{ID: 5202, IsModerator: true, Tier: &gold, IsEarlyAdopter: true, AppBuilderApproved: true, InCreatorProgram: true}, "dep-9")
	want := map[string]string{"userId": "5202", "isModerator": "true", "tier": "gold", "isLoggedIn": "true", "isMember": "true",
		"isEarlyAdopter": "true", "appBuilderApproved": "true", "isInCreatorProgram": "true", "deploymentId": "dep-9"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v, want %v", got, want)
	}
	empty := ""
	got = UserContext(Target{ID: 6303, Tier: &empty}, "")
	want = map[string]string{"userId": "6303", "isModerator": "false", "tier": "", "isLoggedIn": "true", "isMember": "false",
		"isEarlyAdopter": "false", "appBuilderApproved": "false", "isInCreatorProgram": "false"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("empty tier: %v, want %v", got, want)
	}
	if got := AnonymousContext(""); !reflect.DeepEqual(got, map[string]string{"isLoggedIn": "false"}) {
		t.Fatalf("anonymous: %v", got)
	}
}

func TestInCreatorProgram(t *testing.T) {
	for n, want := range map[int]bool{16: true, 17: true, 48: true, 15: false, 32: false, 0: false, -16: true, -17: false,
		math.MaxInt32: true, math.MinInt32: false, math.MinInt32 + 16: true, math.MaxInt32 + 17: false, 1<<32 + 16: false} {
		if got := InCreatorProgram(n); got != want {
			t.Errorf("InCreatorProgram(%d) = %v, want %v", n, got, want)
		}
	}
}

// A decoded session holds numbers in whatever width its decoder chose; each is read as the number.
// A tier that is not a string is a doubt. Absent and null are false / no tier.
func TestTargetFromSessionTypes(t *testing.T) {
	for _, v := range []any{int(16), int8(16), int16(16), int32(16), int64(16), uint8(16), uint16(16), uint32(16), uint64(16),
		float32(16), float64(16), int64(-16)} {
		if got, doubt := TargetFromSession(7, map[string]any{"onboarding": v}); !got.InCreatorProgram || doubt != "" {
			t.Errorf("onboarding %T(%v): member %v doubt %q, want a member", v, v, got.InCreatorProgram, doubt)
		}
	}
	for _, v := range []any{uint64(1<<32 + 16), int64(1<<32 + 16), float64(1<<32 + 16), 16.5, "16", true, nil, []any{16}, map[string]any{}} {
		if got, doubt := TargetFromSession(7, map[string]any{"onboarding": v}); got.InCreatorProgram || doubt != "" {
			t.Errorf("onboarding %T(%v): member %v doubt %q, want neither", v, v, got.InCreatorProgram, doubt)
		}
	}
	if _, doubt := TargetFromSession(7, map[string]any{"tier": 5.0}); doubt != KeyTier {
		t.Errorf("numeric tier: doubt %q, want %q", doubt, KeyTier)
	}
	got, doubt := TargetFromSession(7, map[string]any{"isModerator": nil, "tier": nil, "isEarlyAdopter": false, "appBuilderApproved": true})
	if doubt != "" || !reflect.DeepEqual(got, Target{ID: 7, AppBuilderApproved: true}) {
		t.Errorf("nulls: %+v %q", got, doubt)
	}
	// The first doubtful key in order is the one named.
	if _, doubt := TargetFromSession(7, map[string]any{"appBuilderApproved": "x", "isModerator": 1.0}); doubt != KeyIsModerator {
		t.Errorf("two doubts: %q, want %q", doubt, KeyIsModerator)
	}
	if got, doubt := TargetFromSession(7, nil); doubt != "" || !reflect.DeepEqual(got, Target{ID: 7}) {
		t.Errorf("nil map: %+v %q", got, doubt)
	}
}

// userFlagHarness is a UserFlag over a scripted read, on a settable clock.
type userFlagHarness struct {
	f     *UserFlag
	now   time.Time
	reads []string // entity ids read, in order
	on    map[string]bool
	err   error
}

func newUserFlagHarness() *userFlagHarness {
	h := &userFlagHarness{now: time.Date(2026, 11, 23, 9, 0, 0, 0, time.UTC), on: map[string]bool{}}
	h.f = NewUserFlag(func(_ context.Context, id string, _ map[string]string) (bool, error) {
		h.reads = append(h.reads, id)
		if h.err != nil {
			return false, h.err
		}
		return h.on[id], nil
	})
	h.f.TTL, h.f.Backoff = 30*time.Second, 7*time.Second
	h.f.Now = func() time.Time { return h.now }
	return h
}

func (h *userFlagHarness) enabled(t *testing.T, id string, ctx map[string]string) (bool, error) {
	t.Helper()
	return h.f.Enabled(context.Background(), id, ctx)
}

// An answer is reused for TTL per entity id and context, then read again; a changed context is a
// new read.
func TestUserFlagCachesPerViewer(t *testing.T) {
	h := newUserFlagHarness()
	h.on["4101"] = true
	ctxA := map[string]string{"userId": "4101", "tier": "free"}
	for i := 0; i < 3; i++ {
		if on, err := h.enabled(t, "4101", ctxA); !on || err != nil {
			t.Fatalf("read %d: %v, %v; want true", i, on, err)
		}
	}
	if on, err := h.enabled(t, "5202", map[string]string{"userId": "5202"}); on || err != nil {
		t.Fatalf("5202: %v, %v; want false", on, err)
	}
	if want := []string{"4101", "5202"}; !reflect.DeepEqual(h.reads, want) {
		t.Fatalf("reads %v, want %v (one per viewer)", h.reads, want)
	}
	// The flag flips; the cached answer holds until TTL.
	h.on["4101"] = false
	h.now = h.now.Add(29 * time.Second)
	if on, _ := h.enabled(t, "4101", ctxA); !on {
		t.Fatal("within TTL: the cached true was not reused")
	}
	h.now = h.now.Add(2 * time.Second)
	if on, _ := h.enabled(t, "4101", ctxA); on {
		t.Fatal("past TTL: still the old answer")
	}
	// Same viewer, another tier: its own read.
	n := len(h.reads)
	if _, err := h.enabled(t, "4101", map[string]string{"userId": "4101", "tier": "gold"}); err != nil || len(h.reads) != n+1 {
		t.Fatalf("changed context: %v, reads %d -> %d, want one more", err, n, len(h.reads))
	}
}

// A failure is returned (never read as off, never cached); for Backoff after it, an uncached viewer
// is ErrBackoff without a read, while a cached one keeps its answer; after Backoff reads resume.
func TestUserFlagFailureAndBackoff(t *testing.T) {
	h := newUserFlagHarness()
	h.on["4101"] = true
	if _, err := h.enabled(t, "4101", nil); err != nil {
		t.Fatal(err)
	}
	h.err = errors.New("flipt: lead-flag: http 503")
	if _, err := h.enabled(t, "5202", nil); err == nil || errors.Is(err, ErrBackoff) {
		t.Fatalf("failed read: %v, want the read's error", err)
	}
	reads := len(h.reads)
	h.now = h.now.Add(6 * time.Second)
	if _, err := h.enabled(t, "6303", nil); !errors.Is(err, ErrBackoff) || len(h.reads) != reads {
		t.Fatalf("within backoff: %v, reads %d -> %d; want ErrBackoff and no read", err, reads, len(h.reads))
	}
	if on, err := h.enabled(t, "4101", nil); !on || err != nil {
		t.Fatalf("cached viewer within backoff: %v, %v; want the cached true", on, err)
	}
	h.err = nil
	h.on["6303"] = true
	h.now = h.now.Add(2 * time.Second)
	if on, err := h.enabled(t, "6303", nil); !on || err != nil || len(h.reads) != reads+1 {
		t.Fatalf("after backoff: %v, %v, reads %d; want a read answering true", on, err, len(h.reads))
	}
}

// The cache never holds more than MaxEntries: expired entries go first, else all of them.
func TestUserFlagBounded(t *testing.T) {
	h := newUserFlagHarness()
	h.f.MaxEntries = 3
	for _, id := range []string{"11", "12", "13"} {
		_, _ = h.enabled(t, id, nil)
	}
	h.now = h.now.Add(31 * time.Second) // all three expired
	_, _ = h.enabled(t, "14", nil)
	if n := len(h.f.entries); n != 1 {
		t.Fatalf("after expiry: %d entries, want 1", n)
	}
	_, _ = h.enabled(t, "15", nil)
	_, _ = h.enabled(t, "16", nil)
	_, _ = h.enabled(t, "17", nil) // full, none expired: cleared, then 17
	if n := len(h.f.entries); n != 1 {
		t.Fatalf("full of live entries: %d entries, want 1", n)
	}
}

// The defaults: TTL 30 s, Backoff 5 s, 10 000 entries, the real clock.
func TestUserFlagDefaults(t *testing.T) {
	f := NewUserFlag(nil)
	if f.ttl() != 30*time.Second || f.backoff() != 5*time.Second || f.maxEntries() != 10_000 {
		t.Fatalf("defaults %v %v %d", f.ttl(), f.backoff(), f.maxEntries())
	}
	if d := time.Since(f.now()); d < 0 || d > time.Minute {
		t.Fatalf("clock %v off", d)
	}
}

// A read that failed because the CALLER's context ended (cancelled, or past its deadline) is returned
// but starts no backoff: the next viewer is still asked. Control: an ordinary failure does back off.
func TestUserFlagCallerContextStartsNoBackoff(t *testing.T) {
	reads := 0
	f := NewUserFlag(func(ctx context.Context, _ string, _ map[string]string) (bool, error) {
		reads++
		if err := ctx.Err(); err != nil {
			return false, err
		}
		return true, nil
	})
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, cancel2 := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel2()
	for name, ctx := range map[string]context.Context{"cancelled": cancelled, "past its deadline": expired} {
		if _, err := f.Enabled(ctx, "4101", nil); err == nil || errors.Is(err, ErrBackoff) {
			t.Fatalf("%s caller: %v, want the context's error", name, err)
		}
	}
	before := reads
	if on, err := f.Enabled(context.Background(), "5202", nil); !on || err != nil || reads != before+1 {
		t.Fatalf("next viewer: %v, %v, reads %d -> %d; want a read answering true (no backoff)", on, err, before, reads)
	}
	// Control: the same flag after a failure the caller did not cause backs off.
	g := NewUserFlag(func(context.Context, string, map[string]string) (bool, error) {
		return false, errors.New("flipt: lead-flag: http 502")
	})
	_, _ = g.Enabled(context.Background(), "6303", nil)
	if _, err := g.Enabled(context.Background(), "7404", nil); !errors.Is(err, ErrBackoff) {
		t.Fatalf("control: %v, want ErrBackoff", err)
	}
}
