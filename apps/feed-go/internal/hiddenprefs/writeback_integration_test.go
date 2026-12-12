//go:build integration

package hiddenprefs

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// The write-back's three Lua scripts (LeaseScript, WriteScript, ReleaseScript) run on the real Redis
// Cluster: the compare-and-set that keeps a fill from resurrecting a removed hide or block is tested
// in Redis's own Lua, not only in the unit tests' Go stand-ins (internal/server's hiddenprefs_fill_test).

const (
	fA = FieldHiddenTags
	fB = FieldBlockedUsers
	fC = FieldHiddenUsers
)

// sentinelAt is a lease value stamped at t.
func sentinelAt(t time.Time, token string) string { return sentinel(t, token) }

func evalInts(ctx context.Context, t *testing.T, c redis.UniversalClient, script, key string, args ...any) []int64 {
	t.Helper()
	got, err := c.Eval(ctx, script, []string{key}, args...).Int64Slice()
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	return got
}

// lease runs LeaseScript as takeLease calls it: expiry, the sentinel, SentinelPrefix, the stale cutoff
// (now - LeaseStaleAfter), the fields.
func leaseArgs(ttl int, s string, now time.Time, fields ...string) []any {
	args := make([]any, 0, 4+len(fields))
	args = append(args, strconv.Itoa(ttl), s, SentinelPrefix, strconv.FormatInt(now.Add(-LeaseStaleAfter).UnixMilli(), 10))
	for _, f := range fields {
		args = append(args, f)
	}
	return args
}

func eqInts(a []int64, b ...int64) bool { return slices.Equal(a, b) }

func hash(ctx context.Context, t *testing.T, c redis.UniversalClient, key string) map[string]string {
	t.Helper()
	h, err := c.HGetAll(ctx, key).Result()
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// del deletes key now and again when the test ends.
func del(ctx context.Context, t *testing.T, c redis.UniversalClient, key string) {
	t.Helper()
	if err := c.Del(ctx, key).Err(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Del(context.WithoutCancel(ctx), key).Err() })
}

func ttlOf(ctx context.Context, t *testing.T, c redis.UniversalClient, key string) time.Duration {
	t.Helper()
	d, err := c.TTL(ctx, key).Result()
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestIntegrationLeaseScript(t *testing.T) {
	c := integtest.Cluster(t)
	ctx := integtest.Ctx(t)
	now := time.Now()
	mine := sentinelAt(now, "mine")

	t.Run("a missing field is leased, and the hash gets its expiry", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(1)
		del(ctx, t, c, key)
		if got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(600, mine, now, fA)...); !eqInts(got, 1) {
			t.Fatalf("lease %v, want [1]", got)
		}
		if h := hash(ctx, t, c, key); h[fA] != mine {
			t.Errorf("field %q, want the sentinel", h[fA])
		}
		if d := ttlOf(ctx, t, c, key); d <= 590*time.Second || d > 600*time.Second {
			t.Errorf("ttl %v, want ~600s", d)
		}
	})
	t.Run("a held field is not leased, and keeps its value", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(2)
		del(ctx, t, c, key)
		c.HSet(ctx, key, fA, "\x90")
		if got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(600, mine, now, fA)...); !eqInts(got, 0) {
			t.Fatalf("lease %v, want [0]", got)
		}
		if h := hash(ctx, t, c, key); h[fA] != "\x90" {
			t.Errorf("field %q, want the held value", h[fA])
		}
		if d := ttlOf(ctx, t, c, key); d != -1 {
			t.Errorf("ttl %v, want none (nothing leased: no EXPIRE)", d)
		}
	})
	t.Run("EXPIRE NX keeps an expiry the hash has", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(3)
		del(ctx, t, c, key)
		c.HSet(ctx, key, fB, "\x90")
		c.Expire(ctx, key, 17*time.Minute)
		if got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(14400, mine, now, fA)...); !eqInts(got, 1) {
			t.Fatalf("lease %v, want [1]", got)
		}
		if d := ttlOf(ctx, t, c, key); d <= 16*time.Minute || d > 17*time.Minute {
			t.Errorf("ttl %v, want the hash's own 17m", d)
		}
	})
	t.Run("EXPIRE NX sets one on a hash without", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(4)
		del(ctx, t, c, key)
		c.HSet(ctx, key, fB, "\x90")
		if got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(14400, mine, now, fA)...); !eqInts(got, 1) {
			t.Fatalf("lease %v, want [1]", got)
		}
		if d := ttlOf(ctx, t, c, key); d <= 14390*time.Second || d > 14400*time.Second {
			t.Errorf("ttl %v, want ~14400s", d)
		}
	})
	t.Run("a live lease of another request is not taken, a stale one is", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(5)
		del(ctx, t, c, key)
		live := sentinelAt(now.Add(-LeaseStaleAfter+5*time.Second), "live")
		stale := sentinelAt(now.Add(-LeaseStaleAfter-5*time.Second), "stale")
		c.HSet(ctx, key, fA, live, fB, stale)
		if got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(600, mine, now, fA, fB)...); !eqInts(got, 0, 1) {
			t.Fatalf("lease %v, want [0 1]", got)
		}
		h := hash(ctx, t, c, key)
		if h[fA] != live || h[fB] != mine {
			t.Errorf("fields %q %q, want the live lease kept and the stale one taken", h[fA], h[fB])
		}
		// The stale lease's holder can no longer write.
		if got := evalInts(ctx, t, c, WriteScript, key, "600", stale, fB, "\x91\x01"); !eqInts(got, 0) {
			t.Errorf("the taken-over holder's write %v, want [0]", got)
		}
	})
	t.Run("a value that only starts like a lease is held", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(6)
		del(ctx, t, c, key)
		c.HSet(ctx, key, fA, SentinelPrefix+"not-a-time")
		if got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(600, mine, now, fA)...); !eqInts(got, 0) {
			t.Fatalf("lease %v, want [0]", got)
		}
	})
}

func TestIntegrationWriteScript(t *testing.T) {
	c := integtest.Cluster(t)
	ctx := integtest.Ctx(t)
	now := time.Now()
	mine := sentinelAt(now, "mine")
	value := "\x92\xce\x00\x01\x11\x70\xa2\xf0\x9f" // any bytes: written as given

	lease := func(t *testing.T, key string, fields ...string) {
		t.Helper()
		del(ctx, t, c, key)
		got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(600, mine, now, fields...)...)
		for i, g := range got {
			if g != 1 {
				t.Fatalf("lease of %s: %v", fields[i], got)
			}
		}
	}
	t.Run("written while the lease stands", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(11)
		lease(t, key, fA)
		if got := evalInts(ctx, t, c, WriteScript, key, "600", mine, fA, value); !eqInts(got, 1) {
			t.Fatalf("write %v, want [1]", got)
		}
		if h := hash(ctx, t, c, key); h[fA] != value {
			t.Errorf("field %x, want %x", h[fA], value)
		}
	})
	t.Run("skipped after a write path's HDEL: the removed value is not resurrected", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(12)
		lease(t, key, fA)
		c.HDel(ctx, key, fA)
		if got := evalInts(ctx, t, c, WriteScript, key, "600", mine, fA, value); !eqInts(got, 0) {
			t.Fatalf("write %v, want [0]", got)
		}
		if _, held := hash(ctx, t, c, key)[fA]; held {
			t.Error("the field was written back after its delete")
		}
	})
	t.Run("skipped after another writer", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(13)
		lease(t, key, fA)
		c.HSet(ctx, key, fA, "\x91\x05")
		if got := evalInts(ctx, t, c, WriteScript, key, "600", mine, fA, value); !eqInts(got, 0) {
			t.Fatalf("write %v, want [0]", got)
		}
		if h := hash(ctx, t, c, key); h[fA] != "\x91\x05" {
			t.Errorf("field %x, want the other writer's", h[fA])
		}
	})
	t.Run("skipped under another request's lease", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(14)
		lease(t, key, fA)
		if got := evalInts(ctx, t, c, WriteScript, key, "600", sentinelAt(now, "other"), fA, value); !eqInts(got, 0) {
			t.Fatalf("write %v, want [0]", got)
		}
		if h := hash(ctx, t, c, key); h[fA] != mine {
			t.Errorf("field %q, want the lease", h[fA])
		}
	})
	t.Run("EXPIRE NX: a written hash with an expiry keeps it", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(15)
		lease(t, key, fA)
		c.Expire(ctx, key, 17*time.Minute)
		evalInts(ctx, t, c, WriteScript, key, "14400", mine, fA, value)
		if d := ttlOf(ctx, t, c, key); d <= 16*time.Minute || d > 17*time.Minute {
			t.Errorf("ttl %v, want 17m", d)
		}
	})
	t.Run("EXPIRE NX: a written hash without an expiry gets one", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(16)
		lease(t, key, fA)
		c.Persist(ctx, key)
		evalInts(ctx, t, c, WriteScript, key, "14400", mine, fA, value)
		if d := ttlOf(ctx, t, c, key); d <= 14390*time.Second || d > 14400*time.Second {
			t.Errorf("ttl %v, want ~14400s", d)
		}
	})
	t.Run("multi-field: each field on its own lease", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(17)
		del(ctx, t, c, key)
		c.HSet(ctx, key, fB, "\x90")
		if got := evalInts(ctx, t, c, LeaseScript, key, leaseArgs(600, mine, now, fA, fB, fC)...); !eqInts(got, 1, 0, 1) {
			t.Fatalf("lease %v, want [1 0 1]", got)
		}
		c.HDel(ctx, key, fC)
		if got := evalInts(ctx, t, c, WriteScript, key, "600", mine, fA, "\x91\x01", fB, "\x91\x02", fC, "\x91\x03"); !eqInts(got, 1, 0, 0) {
			t.Fatalf("write %v, want [1 0 0]", got)
		}
		h := hash(ctx, t, c, key)
		if h[fA] != "\x91\x01" || h[fB] != "\x90" || len(h) != 2 {
			t.Errorf("hash %q, want fA written, fB held, fC absent", h)
		}
	})
}

func TestIntegrationReleaseScript(t *testing.T) {
	c := integtest.Cluster(t)
	ctx := integtest.Ctx(t)
	now := time.Now()
	mine, other := sentinelAt(now, "mine"), sentinelAt(now, "other")
	key := integtest.Prefix(t) + HashKey(21)
	del(ctx, t, c, key)
	c.HSet(ctx, key, fA, mine, fB, other, fC, "\x90")
	if err := c.Eval(ctx, ReleaseScript, []string{key}, mine, fA, fB, fC).Err(); err != nil {
		t.Fatal(err)
	}
	h := hash(ctx, t, c, key)
	if _, held := h[fA]; held {
		t.Error("its own lease was not released")
	}
	if h[fB] != other || h[fC] != "\x90" || len(h) != 2 {
		t.Errorf("hash %q: another request's lease and a value must stay", h)
	}
}

// failWriter passes every round trip to the cluster except the failCall-th (1-based), which it either
// drops (never sent) or, with sendFail, sends and then reports as failed (an EVAL the client gave up on
// after the server ran it).
type failWriter struct {
	c        redis.UniversalClient
	failCall int
	sendFail bool
	mu       sync.Mutex
	calls    int
}

func (w *failWriter) Pipelined(ctx context.Context, fn func(redis.Pipeliner) error) ([]redis.Cmder, error) {
	w.mu.Lock()
	w.calls++
	n := w.calls
	w.mu.Unlock()
	if n == w.failCall {
		if w.sendFail {
			_, _ = w.c.Pipelined(ctx, fn)
		}
		return nil, errors.New("timed out")
	}
	return w.c.Pipelined(ctx, fn)
}

// waitFor polls cond for up to 2s (a failed lease's or write's release runs in the background).
func waitFor(t *testing.T, cond func() bool) bool {
	t.Helper()
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if cond() {
			return true
		}
	}
	return false
}

// The Deps methods against the real scripts: the argument layout takeLease, writeLeased and
// releaseLease send is the one the Lua reads.
func TestIntegrationWriteBackDeps(t *testing.T) {
	c := integtest.Cluster(t)
	ctx := integtest.Ctx(t)
	newDeps := func(w Writer, outcomes map[string]string, mu *sync.Mutex) *Deps {
		return &Deps{FillMisses: true, WriteBack: true, Writer: w,
			Expiry: func() time.Duration { return 600 * time.Second },
			Observe: func(f, o string) {
				mu.Lock()
				outcomes[f] = o
				mu.Unlock()
			}}
	}
	lists := map[string][]any{fA: {jspack.Obj{{K: "id", V: float64(70000)}, {K: "name", V: "🦊 a tag name of more than 32 bytes"}}}, fC: {}}

	t.Run("lease, a delete during the read, write", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(31)
		del(ctx, t, c, key)
		var mu sync.Mutex
		out := map[string]string{}
		d := newDeps(c, out, &mu)
		l := d.takeLease(ctx, key, []string{fA, fC})
		if l == nil || len(l.fields) != 2 {
			t.Fatalf("lease %+v, want both fields", l)
		}
		c.HDel(ctx, key, fC)
		d.writeLeased(ctx, key, l, lists)
		h := hash(ctx, t, c, key)
		if h[fA] != string(jspack.Pack(lists[fA])) {
			t.Errorf("fA %x, want jspack's bytes", h[fA])
		}
		if _, held := h[fC]; held {
			t.Error("fC written after its delete")
		}
		if out[fA] != FillWrittenBack || out[fC] != FillWriteBackSkipped {
			t.Errorf("outcomes %v", out)
		}
	})
	t.Run("a failed write releases the lease", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(32)
		del(ctx, t, c, key)
		var mu sync.Mutex
		out := map[string]string{}
		d := newDeps(&failWriter{c: c, failCall: 2}, out, &mu) // the lease, then the write
		l := d.takeLease(ctx, key, []string{fA})
		if l == nil || hash(ctx, t, c, key)[fA] != l.sentinel {
			t.Fatal("not leased")
		}
		d.writeLeased(ctx, key, l, lists)
		if !waitFor(t, func() bool { _, held := hash(ctx, t, c, key)[fA]; return !held }) {
			t.Errorf("the lease is still there after the failed write: %q", hash(ctx, t, c, key)[fA])
		}
		mu.Lock()
		defer mu.Unlock()
		if out[fA] != FillWriteBackFailed {
			t.Errorf("outcome %q", out[fA])
		}
	})
	t.Run("a lease the client gave up on but the server ran is released", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(33)
		del(ctx, t, c, key)
		var mu sync.Mutex
		out := map[string]string{}
		w := &failWriter{c: c, failCall: 1, sendFail: true}
		d := newDeps(w, out, &mu)
		if l := d.takeLease(ctx, key, []string{fA}); l != nil {
			t.Fatal("a failed lease returned a lease")
		}
		if !waitFor(t, func() bool { _, held := hash(ctx, t, c, key)[fA]; return !held }) {
			t.Errorf("the orphaned lease is still there: %q", hash(ctx, t, c, key)[fA])
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.calls != 2 {
			t.Errorf("round trips %d, want the lease then a release", w.calls)
		}
	})
	t.Run("another request's lease is not taken while it is live", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(35)
		del(ctx, t, c, key)
		var mu sync.Mutex
		d := newDeps(c, map[string]string{}, &mu)
		live := sentinelAt(time.Now().Add(-LeaseStaleAfter+3*time.Second), "live")
		c.HSet(ctx, key, fA, live)
		if l := d.takeLease(ctx, key, []string{fA}); l == nil || len(l.fields) != 0 {
			t.Fatalf("lease %+v, want none (the field is under a live lease)", l)
		}
		if h := hash(ctx, t, c, key); h[fA] != live {
			t.Errorf("fA %q, want the live lease", h[fA])
		}
	})
	t.Run("an orphaned lease the release missed is taken over once stale", func(t *testing.T) {
		key := integtest.Prefix(t) + HashKey(34)
		del(ctx, t, c, key)
		var mu sync.Mutex
		out := map[string]string{}
		d := newDeps(c, out, &mu)
		orphan := sentinelAt(time.Now().Add(-LeaseStaleAfter-time.Second), "orphan")
		c.HSet(ctx, key, fA, orphan)
		l := d.takeLease(ctx, key, []string{fA})
		if l == nil || len(l.fields) != 1 {
			t.Fatalf("the stale lease was not taken over: %+v", l)
		}
		d.writeLeased(ctx, key, l, lists)
		if h := hash(ctx, t, c, key); h[fA] != string(jspack.Pack(lists[fA])) {
			t.Errorf("fA %q, want written", h[fA])
		}
	})
}
