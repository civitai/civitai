//go:build integration

package callerlimit

// The counter and refund scripts against a real Redis Cluster (the job's cluster, .github/workflows/
// feed-go.yml): the app's Lua itself (Script, pinned to CALLER_LIMIT_SCRIPT by the fixture), which the
// unit tests only ever fake (testkit.CallerLimitScript). Every counter of one caller is in one slot (the
// `{u:<id>}` hash tag under any key prefix).

import (
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// clusterLimiter is a limiter on the real cluster under a per-test prefix, at a fixed clock 37 s into a
// 60 s window, with a caller limit of 2 and an account limit of 5 per 60 s on the general group.
func clusterLimiter(t *testing.T) (*Limiter, *redis.ClusterClient, string, Limits) {
	t.Helper()
	c := integtest.Cluster(t)
	prefix := integtest.Prefix(t)
	at := time.UnixMilli(1_800_000_037_000)
	limits := Limits{
		General:     GroupLimits{Caller: []Window{{Max: 2, WindowSeconds: 60}}, Account: []Window{{Max: 5, WindowSeconds: 60}}},
		ImageDetail: DefaultLimits.ImageDetail,
	}
	return &Limiter{Redis: c, Prefix: prefix, Now: func() time.Time { return at }}, c, prefix, limits
}

// A call that takes its caller's counter over the limit leaves the account counter alone: the script
// answers 0 for it and does not INCR it. Under the limit both are incremented, and a new counter gets
// its window plus the 10 s slack as TTL.
func TestIntegrationCallerOverLeavesAccount(t *testing.T) {
	l, c, prefix, limits := clusterLimiter(t)
	ctx := integtest.Ctx(t)
	s := APIKeySubject(4152041, 977)
	caller := prefix + "trpc:caller-limit:{u:4152041}:key:977:general:60:30000000"
	account := prefix + "trpc:caller-limit:{u:4152041}:account:general:60:30000000"
	integtest.Del(t, c, caller, account)

	for i := 1; i <= 2; i++ {
		if v := l.Count(ctx, s, "model.getAll", ModeEnforce, limits); !v.Counted || v.Limited {
			t.Fatalf("call %d: %+v, want counted, under the limit", i, v)
		}
	}
	if ttl := c.TTL(ctx, caller).Val(); ttl <= 60*time.Second || ttl > 70*time.Second {
		t.Fatalf("caller TTL %v, want the window plus the 10 s slack", ttl)
	}
	// The third call, run as the limiter runs it: the script's own reply for the account counter is 0.
	counters := Counters(s, "model.getAll", l.Now(), limits)
	reply, err := c.Eval(ctx, Script, []string{prefix + counters[0].Key, prefix + counters[1].Key}, ScriptArgs(counters)...).Slice()
	if err != nil {
		t.Fatal(err)
	}
	if len(reply) != 2 || reply[0] != int64(3) || reply[1] != int64(0) {
		t.Fatalf("script reply %v, want [3 0]: the caller counter over, the account not counted", reply)
	}
	if n, _ := c.Get(ctx, caller).Int(); n != 3 {
		t.Fatalf("caller %d, want 3", n)
	}
	if n, _ := c.Get(ctx, account).Int(); n != 2 {
		t.Fatalf("account %d, want 2: a call over the caller limit must not add to the account", n)
	}
	if v := l.Count(ctx, s, "model.getAll", ModeEnforce, limits); !v.Limited || v.RetryAfterSeconds != 23 {
		t.Fatalf("fourth call %+v, want limited, retry 23", v)
	}
	if n, _ := c.Get(ctx, account).Int(); n != 2 {
		t.Fatalf("account %d after a fourth over call, want still 2", n)
	}
}

// A refund takes back exactly what the count added (the caller and the account counters), keeps the
// counter's TTL, and never re-creates a key that has expired.
func TestIntegrationRefund(t *testing.T) {
	l, c, prefix, limits := clusterLimiter(t)
	ctx := integtest.Ctx(t)
	s := APIKeySubject(4152042, 978)
	caller := prefix + "trpc:caller-limit:{u:4152042}:key:978:general:60:30000000"
	account := prefix + "trpc:caller-limit:{u:4152042}:account:general:60:30000000"
	integtest.Del(t, c, caller, account)

	l.Count(ctx, s, "model.getAll", ModeLog, limits)
	v := l.Count(ctx, s, "model.getAll", ModeLog, limits)
	if !v.Counted || v.Limited {
		t.Fatalf("second call %+v, want counted", v)
	}
	if err := l.Refund(ctx, v); err != nil {
		t.Fatal(err)
	}
	if n, _ := c.Get(ctx, caller).Int(); n != 1 {
		t.Fatalf("caller after the refund %d, want 1", n)
	}
	if n, _ := c.Get(ctx, account).Int(); n != 1 {
		t.Fatalf("account after the refund %d, want 1", n)
	}
	if ttl := c.TTL(ctx, caller).Val(); ttl <= 0 {
		t.Fatalf("caller TTL after the refund %v, want it kept", ttl)
	}
	integtest.Del(t, c, caller, account)
	if err := l.Refund(ctx, v); err != nil {
		t.Fatal(err)
	}
	if n, err := c.Exists(ctx, caller, account).Result(); err != nil || n != 0 {
		t.Fatalf("a refund re-created an expired key (exists %d, %v)", n, err)
	}
}
