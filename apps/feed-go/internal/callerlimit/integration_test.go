//go:build integration

package callerlimit

// The counter and refund scripts against a real Redis Cluster: the app's Lua (Script, pinned to
// CALLER_LIMIT_SCRIPT by the fixture) runs in one slot for every counter of a caller (the `{u:<id>}`
// hash tag under any key prefix), sets each new counter's TTL to its window plus the slack, answers one
// total per counter, leaves the account alone once a caller counter is over, and the refund takes back
// exactly what was added without re-creating an expired key.

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

func TestIntegrationCountAndRefund(t *testing.T) {
	c := integtest.Cluster(t)
	ctx := integtest.Ctx(t)
	prefix := integtest.Prefix(t)
	at := time.UnixMilli(1_800_000_037_000)
	l := &Limiter{Redis: c, Prefix: prefix, Now: func() time.Time { return at }}
	s := APIKeySubject(4152041, 977)
	limits := Limits{
		General:     GroupLimits{Caller: []Window{{Max: 2, WindowSeconds: 60}}, Account: []Window{{Max: 5, WindowSeconds: 60}}},
		ImageDetail: DefaultLimits.ImageDetail,
	}
	caller := prefix + "trpc:caller-limit:{u:4152041}:key:977:general:60:30000000"
	account := prefix + "trpc:caller-limit:{u:4152041}:account:general:60:30000000"
	integtest.Del(t, c, caller, account)

	for i := 1; i <= 2; i++ {
		if v := l.Count(ctx, s, "model.getAll", ModeEnforce, limits); !v.Counted || v.Limited {
			t.Fatalf("call %d: %+v, want counted", i, v)
		}
	}
	v := l.Count(ctx, s, "model.getAll", ModeEnforce, limits)
	if !v.Counted || !v.Limited || v.RetryAfterSeconds != 23 {
		t.Fatalf("call 3: %+v, want limited, retry 23", v)
	}
	if n, _ := c.Get(ctx, caller).Int(); n != 3 {
		t.Fatalf("caller %d, want 3", n)
	}
	if n, _ := c.Get(ctx, account).Int(); n != 2 {
		t.Fatalf("account %d, want 2: the refused call left it alone", n)
	}
	if ttl := c.TTL(ctx, caller).Val(); ttl <= 60*time.Second || ttl > 70*time.Second {
		t.Fatalf("caller TTL %v, want the window plus the 10 s slack", ttl)
	}

	under := l.Count(ctx, APIKeySubject(4152041, 978), "model.getAll", ModeEnforce, limits)
	if !under.Counted || under.Limited {
		t.Fatalf("another key of the account: %+v, want counted", under)
	}
	if err := l.Refund(ctx, under); err != nil {
		t.Fatal(err)
	}
	if n, _ := c.Get(ctx, account).Int(); n != 2 {
		t.Fatalf("account after the refund %d, want 2", n)
	}
	other := prefix + "trpc:caller-limit:{u:4152041}:key:978:general:60:30000000"
	integtest.Del(t, c, other)
	if err := l.Refund(ctx, under); err != nil {
		t.Fatal(err)
	}
	if n, err := c.Exists(ctx, other).Result(); err != nil || n != 0 {
		t.Fatalf("a refund re-created an expired key (exists %d, %v)", n, err)
	}
}
