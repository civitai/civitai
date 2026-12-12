//go:build integration

package usercreator

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The write-back's three Lua scripts (LeaseScript, WriteScript, ReleaseScript) on the real Redis
// Cluster: the compare-and-set that keeps a fill from writing a card read before a bust over the bust
// is tested in Redis's own Lua, not only in the unit tests' Go stand-ins (testkit.StringLease*); and
// the fill's two statements on the real Postgres schema (citext, enums, json_agg, bigint and numeric
// sums), which the golden tests' recorded rows cannot reach.

func evalInt(ctx context.Context, t *testing.T, c redis.UniversalClient, script, key string, args ...any) int64 {
	t.Helper()
	got, err := c.Eval(ctx, script, []string{key}, args...).Int64()
	if err != nil {
		t.Fatalf("eval: %v", err)
	}
	return got
}

// leaseArgs are takeLease's: the sentinel, SentinelPrefix, the stale cutoff (now - LeaseStaleAfter),
// the lease's EX.
func leaseArgs(s string, now time.Time) []any {
	return []any{s, SentinelPrefix, strconv.FormatInt(now.Add(-LeaseStaleAfter).UnixMilli(), 10), strconv.Itoa(int(LeaseTTL / time.Second))}
}

// checkLeaseScripts runs every branch of the three scripts on c, under keys starting with prefix.
func checkLeaseScripts(ctx context.Context, t *testing.T, c redis.UniversalClient, prefix string) {
	t.Helper()
	now := time.Now()
	key := prefix + Key(42)
	if err := c.Del(ctx, key).Err(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Del(context.WithoutCancel(ctx), key).Err() })
	mine, other := sentinel(now, "mine"), sentinel(now, "other")
	entry := string(jspack.Pack(jspack.O("id", float64(42), "username", "node", "cachedAt", now)))
	marker := string(jspack.Pack(jspack.O("id", float64(42), "debounce", true)))
	get := func() (string, bool) {
		v, err := c.Get(ctx, key).Result()
		if errors.Is(err, redis.Nil) {
			return "", false
		}
		if err != nil {
			t.Fatal(err)
		}
		return v, true
	}
	ttl := func() time.Duration {
		d, err := c.TTL(ctx, key).Result()
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	write := func(s string) int64 {
		return evalInt(ctx, t, c, WriteScript, key, s, "written-by-"+s, strconv.Itoa(int(EntryTTL/time.Second)))
	}

	// Absent: leased, with the lease's EX.
	if got := evalInt(ctx, t, c, LeaseScript, key, leaseArgs(mine, now)...); got != 1 {
		t.Fatalf("lease on an absent key: %d, want 1", got)
	}
	if v, _ := get(); v != mine || ttl() <= LeaseTTL-5*time.Second || ttl() > LeaseTTL {
		t.Fatalf("after the lease: %q ttl %v; want the sentinel, ttl %v", v, ttl(), LeaseTTL)
	}
	// Held by a live lease: not leased.
	if got := evalInt(ctx, t, c, LeaseScript, key, leaseArgs(other, now)...); got != 0 {
		t.Fatalf("lease over a live lease: %d, want 0", got)
	}
	// Written where the lease stands: the value, with the entry's EX.
	if got := write(mine); got != 1 {
		t.Fatalf("write under the lease: %d, want 1", got)
	}
	if v, _ := get(); v != "written-by-"+mine || ttl() <= EntryTTL-5*time.Second || ttl() > EntryTTL {
		t.Fatalf("after the write: %q ttl %v", v, ttl())
	}
	// A value (Node's entry) is never leased, and never written over.
	if err := c.Set(ctx, key, entry, time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if got := evalInt(ctx, t, c, LeaseScript, key, leaseArgs(mine, now)...); got != 0 {
		t.Fatalf("lease over an entry: %d, want 0", got)
	}
	if got := write(mine); got != 0 {
		t.Fatalf("write over an entry: %d, want 0", got)
	}
	if v, _ := get(); v != entry {
		t.Fatalf("the entry changed: %q", v)
	}
	// A bust between the lease and the write: the marker stands.
	if err := c.Del(ctx, key).Err(); err != nil {
		t.Fatal(err)
	}
	evalInt(ctx, t, c, LeaseScript, key, leaseArgs(mine, now)...)
	if err := c.Set(ctx, key, marker, 2*time.Second).Err(); err != nil {
		t.Fatal(err)
	}
	if got := write(mine); got != 0 {
		t.Fatalf("write over a bust: %d, want 0", got)
	}
	if v, _ := get(); v != marker {
		t.Fatalf("the bust's marker was overwritten: %q", v)
	}
	// A reader's eviction (or an expired bust) between the lease and the write: nothing written.
	if err := c.Del(ctx, key).Err(); err != nil {
		t.Fatal(err)
	}
	evalInt(ctx, t, c, LeaseScript, key, leaseArgs(mine, now)...)
	if err := c.Del(ctx, key).Err(); err != nil {
		t.Fatal(err)
	}
	if got := write(mine); got != 0 {
		t.Fatalf("write after an eviction: %d, want 0", got)
	}
	if _, has := get(); has {
		t.Fatal("a write after an eviction created the key")
	}
	// Another request's lease: not written by this one, not released by it.
	evalInt(ctx, t, c, LeaseScript, key, leaseArgs(other, now)...)
	if got := write(mine); got != 0 {
		t.Fatalf("write under another's lease: %d, want 0", got)
	}
	if got := evalInt(ctx, t, c, ReleaseScript, key, mine); got != 0 {
		t.Fatalf("release of another's lease: %d, want 0", got)
	}
	if v, _ := get(); v != other {
		t.Fatalf("another's lease changed: %q", v)
	}
	// A stale lease (stamped before the cutoff) is taken over; its holder's write then skipped.
	stale := sentinel(now.Add(-LeaseStaleAfter-time.Second), "stale")
	if err := c.Set(ctx, key, stale, LeaseTTL).Err(); err != nil {
		t.Fatal(err)
	}
	if got := evalInt(ctx, t, c, LeaseScript, key, leaseArgs(mine, now)...); got != 1 {
		t.Fatalf("lease over a stale lease: %d, want 1", got)
	}
	if got := write(stale); got != 0 {
		t.Fatalf("the stale holder's write: %d, want 0", got)
	}
	// Release: its own lease only.
	if got := evalInt(ctx, t, c, ReleaseScript, key, mine); got != 1 {
		t.Fatalf("release of its own lease: %d, want 1", got)
	}
	if _, has := get(); has {
		t.Fatal("the released lease is still there")
	}
}

func TestIntegrationUserCreatorLeaseScripts(t *testing.T) {
	c := integtest.Cluster(t)
	checkLeaseScripts(integtest.Ctx(t), t, c, integtest.Prefix(t))
}

// The Go side over the real cluster: a fill leases, reads, writes the entry Node's reader reads (EX 60)
// and answers; a bust landing during the read keeps its marker.
func TestIntegrationUserCreatorFillWritesBack(t *testing.T) {
	ctx := integtest.Ctx(t)
	c := integtest.Cluster(t)
	prefix := integtest.Prefix(t)
	key := prefix + Key(42)
	integtest.Del(t, c, key)
	marker := jspack.Pack(jspack.O("id", float64(42), "debounce", true))
	for _, bust := range []bool{false, true} {
		integtest.Del(t, c, key)
		rep := &fakeReplica{user: userRow(nil)}
		if bust {
			rep.during = func() { _ = c.Set(ctx, key, marker, 2*time.Second).Err() }
		}
		d := &Deps{Cache: c, Prefix: prefix, FillMisses: true, Replica: rep, WriteBack: true, Writer: c,
			Now: func() time.Time { return fillNow }}
		v, err := Serve(ctx, d, Request{ID: 42})
		if err != nil {
			t.Fatalf("bust %v: %v", bust, err)
		}
		if id, _ := v.(superjson.Object).Get("id"); id != float64(42) {
			t.Fatalf("bust %v: answer id %v", bust, id)
		}
		got, err := c.Get(ctx, key).Bytes()
		if err != nil {
			t.Fatal(err)
		}
		want := packedEntry(t, userRow(nil))
		if bust {
			want = marker
		}
		if string(got) != string(want) {
			t.Errorf("bust %v: entry %x, want %x", bust, got, want)
		}
		if !bust {
			if ttl, _ := c.TTL(ctx, key).Result(); ttl <= EntryTTL-5*time.Second || ttl > EntryTTL {
				t.Errorf("EX %v, want %v", ttl, EntryTTL)
			}
		}
	}
}

// The fill's statements on the real schema: the enum, citext and limit parameters bind; json_agg,
// jsonb, citext, enum, timestamp, bigint and numeric columns scan into the values Node's mapping
// gives; links of a banned user are not read; a deleted user is not found; a username matches in any
// case (citext).
func TestIntegrationUserCreatorFillStatements(t *testing.T) {
	pool := integtest.Postgres(t)
	clean := func() {
		for _, q := range []string{
			`DELETE FROM "UserLink" WHERE "userId" BETWEEN 7262000 AND 7262999`,
			`DELETE FROM "UserRank" WHERE "userId" BETWEEN 7262000 AND 7262999`,
			`DELETE FROM "UserStat" WHERE "userId" BETWEEN 7262000 AND 7262999`,
			`DELETE FROM "UserCosmetic" WHERE "userId" BETWEEN 7262000 AND 7262999`,
			`DELETE FROM "Cosmetic" WHERE id BETWEEN 7262000 AND 7262999`,
			`DELETE FROM "Model" WHERE id BETWEEN 7262000 AND 7262999`,
			`DELETE FROM "Image" WHERE id BETWEEN 7262000 AND 7262999`,
			`DELETE FROM "User" WHERE id BETWEEN 7262000 AND 7262999`,
		} {
			integtest.Exec(t, pool, q)
		}
	}
	clean()
	t.Cleanup(clean)
	integtest.Exec(t, pool, `INSERT INTO "User" (id, username, image, "profilePictureId", "createdAt", "publicSettings", settings, flags, "excludeFromLeaderboards")
		VALUES (7262001, 'Mixed_Case', 'https://img.example.test/a.png', 7262101, '2023-04-05 06:07:08.123', '{"b": 1, "10": "x", "a": [1, 2]}', '{"creatorShop": {"enabled": true}}', 6, true)`)
	integtest.Exec(t, pool, `INSERT INTO "User" (id, username, "bannedAt", muted, "createdAt") VALUES (7262002, 'banned_one', '2026-01-02 03:04:05.006', true, '2020-02-29 00:00:00')`)
	integtest.Exec(t, pool, `INSERT INTO "User" (id, username, "deletedAt") VALUES (7262003, 'gone', '2026-01-01 00:00:00')`)
	integtest.Exec(t, pool, `INSERT INTO "Image" (id, name, url, "userId", type, metadata, "nsfwLevel", ingestion, width, height)
		VALUES (7262101, 'p.png', '00000000-0000-4000-8000-000007262101', 7262001, 'image', '{"width": 2, "ruleId": "r", "csamHold": true}', 1, 'Scanned', 512, 256)`)
	integtest.Exec(t, pool, `INSERT INTO "UserLink" ("userId", url, type) VALUES (7262001, 'https://s.example.test/x', 'Social'), (7262002, 'https://s.example.test/y', 'Sponsorship')`)
	integtest.Exec(t, pool, `INSERT INTO "UserRank" ("userId", "leaderboardRank", "leaderboardId", "leaderboardTitle") VALUES (7262001, 3, 'overall', 'Overall')`)
	integtest.Exec(t, pool, `INSERT INTO "UserStat" ("userId", "downloadCountAllTime", "thumbsUpCountAllTime", "followerCountAllTime", "reactionCountAllTime", "uploadCountAllTime", "generationCountAllTime")
		VALUES (7262001, 9007199254740993, 9007199254740993, 1, NULL, 0, 5)`)
	integtest.Exec(t, pool, `INSERT INTO "Cosmetic" (id, name, description, type, source, data) VALUES (7262201, 'Badge', NULL, 'Badge', 'Trophy', '{"url": "u", "2": 1}'), (7262202, 'Off', 'd', 'Badge', 'Event', '{}')`)
	integtest.Exec(t, pool, `INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "equippedAt", data) VALUES (7262001, 7262201, now(), '{"k": "v"}'), (7262001, 7262202, NULL, NULL)`)
	integtest.Exec(t, pool, `INSERT INTO "Model" (id, "userId", status) VALUES (7262301, 7262001, 'Published'), (7262302, 7262001, 'Published'), (7262303, 7262001, 'Draft')`)

	ctx := integtest.Ctx(t)
	d := &Deps{Cache: testkit.NewRedis(), FillMisses: true, ServeUsername: true, Replica: PoolConns{Pool: pool}}
	for _, k := range []struct {
		name string
		req  Request
		want string // the superjson envelope's `json` and `meta`; "" for not found
	}{
		{"by id", Request{ID: 7262001},
			`{"json":{"id":7262001,"image":"https://img.example.test/a.png","username":"Mixed_Case","muted":false,"bannedAt":null,"deletedAt":null,` +
				`"createdAt":"2023-04-05T06:07:08.123Z","publicSettings":{"10":"x","a":[1,2],"b":1},"excludeFromLeaderboards":false,"excludeFromEventPoints":false,` +
				`"memorialized":true,"links":[{"url":"https://s.example.test/x","type":"Social"}],"stats":{"downloadCountAllTime":9007199254740992,` +
				`"thumbsUpCountAllTime":9007199254740992,"followerCountAllTime":1,"reactionCountAllTime":null,"uploadCountAllTime":0,"generationCountAllTime":5},` +
				`"rank":{"leaderboardRank":3,"leaderboardId":"overall","leaderboardTitle":"Overall","leaderboardCosmetic":null},` +
				`"cosmetics":[{"data":{"k":"v"},"cosmetic":{"id":7262201,"name":"Badge","description":null,"type":"Badge","source":"Trophy","data":{"2":1,"url":"u"}}}],` +
				`"profilePicture":{"id":7262101,"name":"p.png","url":"00000000-0000-4000-8000-000007262101","nsfwLevel":1,"hash":null,"userId":7262001,` +
				`"ingestion":"Scanned","type":"image","width":512,"height":256,"metadata":{"width":2}},"creatorShopEnabled":true,"_count":{"models":2},` +
				`"showcaseHat":null},"meta":{"values":{"createdAt":["Date"]},"v":1}}`},
		{"banned: no links", Request{ID: 7262002},
			`{"json":{"id":7262002,"image":null,"username":"banned_one","muted":true,"bannedAt":"2026-01-02T03:04:05.006Z","deletedAt":null,` +
				`"createdAt":"2020-02-29T00:00:00.000Z","publicSettings":{},"excludeFromLeaderboards":false,"excludeFromEventPoints":false,"memorialized":false,"links":[],` +
				`"stats":null,"rank":null,"cosmetics":[],"profilePicture":null,"creatorShopEnabled":false,"_count":{"models":0},"showcaseHat":null},` +
				`"meta":{"values":{"bannedAt":["Date"],"createdAt":["Date"]},"v":1}}`},
		{"deleted", Request{ID: 7262003}, ""},
		{"username, any case", Request{Username: "mixed_case", HasUsername: true}, "same as by id"},
	} {
		v, err := Serve(ctx, d, k.req)
		if k.want == "" {
			if err == nil {
				t.Errorf("%s: %v, want not found", k.name, v)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: %v", k.name, err)
		}
		b, err := superjson.Serialize(v)
		if err != nil {
			t.Fatal(err)
		}
		got := string(b)
		want := k.want
		if want == "same as by id" {
			want = `{"json":{"id":7262001,`
			if len(got) < len(want) || got[:len(want)] != want {
				t.Errorf("%s: %s", k.name, got)
			}
			continue
		}
		if got != want {
			t.Errorf("%s:\n got %s\nwant %s", k.name, got, want)
		}
	}
}
