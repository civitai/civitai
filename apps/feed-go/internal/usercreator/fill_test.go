package usercreator

import (
	"context"
	"errors"
	"math"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The byte parity of the fill with Node is internal/server's golden tests' (usercreator_fill_test.go,
// every case gen-user-creator.mjs recorded); these hold the write-back's races, which a golden run
// cannot reach, and the mapping's hand-backs.

func init() {
	testkit.Scripts[LeaseScript] = testkit.StringLeaseScript
	testkit.Scripts[WriteScript] = testkit.StringLeaseWriteScript
	testkit.Scripts[ReleaseScript] = testkit.StringLeaseReleaseScript
}

// userRow is a getUserCreatorRow row (creatorColumns order) for id, a Scanned rated picture, over.
func userRow(id int, over map[string]any) []any {
	base := map[string]any{
		"id": float64(id), "image": "https://img.example.test/a.png", "username": "u", "muted": false,
		"bannedAt": nil, "deletedAt": nil, "createdAt": time.Date(2023, 4, 5, 6, 7, 8, 123e6, time.UTC),
		"publicSettings": []byte(`{}`), "settings": []byte(`{}`), "excludeFromLeaderboards": false, "flags": float64(0),
		"rankUserId": nil, "leaderboardRank": nil, "leaderboardId": nil, "leaderboardTitle": nil, "leaderboardCosmetic": nil,
		"profilePictureId": float64(9), "profilePictureName": "p", "profilePictureUrl": "00000000-0000-4000-8000-000000000009",
		"profilePictureNsfwLevel": float64(1), "profilePictureHash": nil, "profilePictureUserId": float64(id),
		"profilePictureIngestion": "Scanned", "profilePictureNeedsReview": nil, "profilePictureModelRestricted": false,
		"profilePictureBlockedFor": nil, "profilePictureType": "image", "profilePictureWidth": nil,
		"profilePictureHeight": nil, "profilePictureMetadata": []byte(`{}`), "links": []byte(`[]`),
		"cosmetics": []byte(`[]`), "modelCount": float64(2),
	}
	for k, v := range over {
		if _, ok := base[k]; !ok {
			panic("no column " + k)
		}
		base[k] = v
	}
	out := make([]any, len(creatorColumns))
	for i, c := range creatorColumns {
		out[i] = base[c]
	}
	return out
}

// fakeReplica answers getUserCreatorRow with user (nil: no row) and getUserStatRow with no row; during
// runs before each statement (a writer racing the read).
type fakeReplica struct {
	user   []any
	fail   error
	during func()

	mu   sync.Mutex
	sent []string
}

func (f *fakeReplica) WithConn(ctx context.Context, fn func(Querier) error) error { return fn(f) }

func (f *fakeReplica) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	f.mu.Lock()
	f.sent = append(f.sent, sql)
	f.mu.Unlock()
	if f.during != nil {
		f.during()
	}
	if f.fail != nil {
		return nil, f.fail
	}
	if sql == SQLUserStat {
		return testkit.NewRows(statColumns), nil
	}
	if f.user == nil {
		return testkit.NewRows(creatorColumns), nil
	}
	return testkit.NewRows(creatorColumns, f.user), nil
}

var fillNow = time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)

// fillDeps is a fill with the write-back on, over r (both the cache and the writer), counting outcomes.
func fillDeps(r *testkit.Redis, rep *fakeReplica) (*Deps, map[string]int) {
	seen := map[string]int{}
	var mu sync.Mutex
	return &Deps{
		Cache: r, Prefix: "ns:", FillMisses: true, ServeUsername: true, Replica: rep,
		WriteBack: true, Writer: r, Now: func() time.Time { return fillNow },
		Observe: func(lookup, outcome string) {
			mu.Lock()
			defer mu.Unlock()
			seen[lookup+"/"+outcome]++
		},
	}, seen
}

const key42 = "ns:packed:caches:user-creator:42"

// The entry a fill of row writes: the record, then `cachedAt`.
func packedEntry(t *testing.T, row []any) []byte {
	t.Helper()
	rows := testkit.NewRows(creatorColumns, row)
	rows.Next()
	cr, err := scanCreatorRow(rows)
	if err != nil {
		t.Fatal(err)
	}
	rec, err := buildRecord(cr, nil)
	if err != nil {
		t.Fatal(err)
	}
	return jspack.Pack(append(rec, jspack.KV{K: "cachedAt", V: fillNow}))
}

// A miss is leased before the read, written after it where the lease stands (EX 60), and answered.
func TestFillWritesBackThroughTheLease(t *testing.T) {
	r := testkit.NewRedis()
	var during []byte
	rep := &fakeReplica{user: userRow(42, nil)}
	rep.during = func() {
		if during == nil {
			during, _ = r.String(key42)
		}
	}
	d, seen := fillDeps(r, rep)
	v, err := Serve(context.Background(), d, Request{ID: 42})
	if err != nil {
		t.Fatal(err)
	}
	if !IsLease(during) {
		t.Errorf("the key held %q during the read, want a lease", during)
	}
	got, _ := r.String(key42)
	if want := packedEntry(t, userRow(42, nil)); string(got) != string(want) {
		t.Errorf("entry %x, want %x", got, want)
	}
	if ttl := r.Expiry(key42); ttl != EntryTTL {
		t.Errorf("EX %v, want %v", ttl, EntryTTL)
	}
	if id, _ := v.(superjson.Object).Get("id"); id != float64(42) {
		t.Errorf("answer id %v", id)
	}
	if seen["cache_miss/filled"] != 1 || seen["cache_miss/written_back"] != 1 || len(seen) != 2 {
		t.Errorf("outcomes %v", seen)
	}
	// The next request is a hit: nothing more is read.
	rep.sent = nil
	if _, err := Serve(context.Background(), d, Request{ID: 42}); err != nil || len(rep.sent) != 0 {
		t.Errorf("second request: %v, %d statements; want a hit", err, len(rep.sent))
	}
}

// Every writer that touches the key between the lease and the write wins: a bust's debounce marker, a
// Node fill's SET, a Node reader's eviction of the (unreadable) lease. The request is still answered;
// nothing it read is written.
func TestFillNeverOverwritesAnotherWriter(t *testing.T) {
	marker := jspack.Pack(jspack.O("id", float64(42), "debounce", true))
	nodeFill := jspack.Pack(jspack.O("id", float64(42), "username", "fresh"))
	for _, k := range []struct {
		name  string
		write func(r *testkit.Redis)
		want  []byte // nil: no key
	}{
		{"bust", func(r *testkit.Redis) { r.SetStringTTL(key42, marker, 2*time.Second) }, marker},
		{"node fill", func(r *testkit.Redis) { r.SetStringTTL(key42, nodeFill, time.Minute) }, nodeFill},
		{"node reader evicts", func(r *testkit.Redis) { r.DelKey(key42) }, nil},
		{"bust expired", func(r *testkit.Redis) { r.DelKey(key42) }, nil},
	} {
		r := testkit.NewRedis()
		rep := &fakeReplica{user: userRow(42, nil)}
		wrote := false
		rep.during = func() {
			if !wrote {
				wrote = true
				k.write(r)
			}
		}
		d, seen := fillDeps(r, rep)
		if _, err := Serve(context.Background(), d, Request{ID: 42}); err != nil {
			t.Fatalf("%s: %v", k.name, err)
		}
		got, has := r.String(key42)
		if (k.want == nil) == has || string(got) != string(k.want) {
			t.Errorf("%s: key %x (present %v), want %x", k.name, got, has, k.want)
		}
		if seen["cache_miss/writeback_skipped"] != 1 || seen["cache_miss/written_back"] != 0 {
			t.Errorf("%s: outcomes %v", k.name, seen)
		}
	}
}

// A lease another request holds is not taken: the fill answers and writes nothing, the lease stands.
// One stamped more than LeaseStaleAfter ago is taken over and the entry written.
func TestFillLeaseHeldAndStale(t *testing.T) {
	for _, k := range []struct {
		name    string
		age     time.Duration
		written bool
	}{
		{"live", time.Second, false},
		{"just under stale", LeaseStaleAfter - time.Millisecond, false},
		{"stale", LeaseStaleAfter + time.Millisecond, true},
	} {
		r := testkit.NewRedis()
		other := sentinel(fillNow.Add(-k.age), "other")
		r.SetStringTTL(key42, []byte(other), LeaseTTL)
		d, seen := fillDeps(r, &fakeReplica{user: userRow(42, nil)})
		if _, err := Serve(context.Background(), d, Request{ID: 42}); err != nil {
			t.Fatalf("%s: %v", k.name, err)
		}
		got, _ := r.String(key42)
		if k.written {
			if want := packedEntry(t, userRow(42, nil)); string(got) != string(want) || seen["cache_miss/written_back"] != 1 {
				t.Errorf("%s: key %q, outcomes %v; want the entry written", k.name, got, seen)
			}
			continue
		}
		if string(got) != other || seen["cache_miss/writeback_skipped"] != 1 || seen["cache_miss/filled"] != 1 {
			t.Errorf("%s: key %q, outcomes %v; want the other lease kept, the fill answered", k.name, got, seen)
		}
		// A held lease ends the write-back: the GET and the lease, no write round trip after it.
		if r.Calls != 2 {
			t.Errorf("%s: %d cache round trips, want 2 (the read, the lease)", k.name, r.Calls)
		}
	}
}

// failingWriter fails every round trip.
type failingWriter struct{ calls int }

func (f *failingWriter) Pipelined(ctx context.Context, fn func(redis.Pipeliner) error) ([]redis.Cmder, error) {
	f.calls++
	return nil, errors.New("cache down")
}

// A write-back that cannot reach the cache never fails the request: the fill answers, the outcome is
// counted.
func TestFillWriteBackFailureAnswers(t *testing.T) {
	r := testkit.NewRedis()
	d, seen := fillDeps(r, &fakeReplica{user: userRow(42, nil)})
	w := &failingWriter{}
	d.Writer = w
	if _, err := Serve(context.Background(), d, Request{ID: 42}); err != nil {
		t.Fatal(err)
	}
	if seen["cache_miss/writeback_failed"] != 1 || seen["cache_miss/filled"] != 1 || len(r.AllKeys()) != 0 {
		t.Errorf("outcomes %v, keys %v", seen, r.AllKeys())
	}
}

// With the write-back off (eval mode) the fill answers and nothing is written or leased.
func TestFillWithoutWriteBack(t *testing.T) {
	r := testkit.NewRedis()
	d, seen := fillDeps(r, &fakeReplica{user: userRow(42, nil)})
	d.WriteBack = false
	if _, err := Serve(context.Background(), d, Request{ID: 42}); err != nil {
		t.Fatal(err)
	}
	if len(r.AllKeys()) != 0 || seen["cache_miss/filled"] != 1 || len(seen) != 1 {
		t.Errorf("keys %v, outcomes %v", r.AllKeys(), seen)
	}
}

// The switch decides: off, a miss and a lease are both the cache-miss hand-back, nothing read.
func TestFillSwitchOff(t *testing.T) {
	for _, lease := range []bool{false, true} {
		r := testkit.NewRedis()
		if lease {
			r.SetString(key42, []byte(sentinel(fillNow, "x")))
		}
		rep := &fakeReplica{user: userRow(42, nil)}
		d, _ := fillDeps(r, rep)
		d.FillMisses = false
		_, err := Serve(context.Background(), d, Request{ID: 42})
		if fallback.Reason(err) != ReasonCacheMiss || len(rep.sent) != 0 {
			t.Errorf("lease %v: %v, %d statements; want %s and none", lease, err, len(rep.sent), ReasonCacheMiss)
		}
	}
}

// The username switch decides too, at Serve (not only at the route's parse): off, a username lookup is
// handed back with nothing read.
func TestUsernameSwitchOff(t *testing.T) {
	rep := &fakeReplica{user: userRow(42, nil)}
	d, _ := fillDeps(testkit.NewRedis(), rep)
	d.ServeUsername = false
	_, err := Serve(context.Background(), d, Request{Username: "u", HasUsername: true})
	if fallback.Reason(err) != ReasonUsername || len(rep.sent) != 0 {
		t.Errorf("%v, %d statements; want %s and none", err, len(rep.sent), ReasonUsername)
	}
}

// A value the cache holds but superjson writes otherwise (U+2028) is written back as Node writes it,
// then handed back: the Node app answers it from that entry.
func TestFillValueWrittenThenHandedBack(t *testing.T) {
	r := testkit.NewRedis()
	row := userRow(42, map[string]any{"publicSettings": []byte(`{"a":"x y"}`)})
	d, seen := fillDeps(r, &fakeReplica{user: row})
	_, err := Serve(context.Background(), d, Request{ID: 42})
	if fallback.Reason(err) != ReasonValue {
		t.Fatalf("%v, want %s", err, ReasonValue)
	}
	if got, _ := r.String(key42); string(got) != string(packedEntry(t, row)) || seen["cache_miss/written_back"] != 1 {
		t.Errorf("entry %x, outcomes %v; want the entry written", got, seen)
	}
}

// The image fallback's case-insensitive match on non-ASCII text is handed back (String#toLowerCase is
// not Go's), the lease released; the same row with ASCII text is mapped.
func TestFillNonASCIIImageMatchHandedBack(t *testing.T) {
	held := map[string]any{"profilePictureNeedsReview": "minor"}
	for _, k := range []struct {
		image  string
		reason string
	}{
		{"https://img.example.test/İ/00000000-0000-4000-8000-000000000009", ReasonFillValue},
		{"https://img.example.test/I/00000000-0000-4000-8000-000000000009", ""},
	} {
		over := map[string]any{"image": k.image}
		for kk, v := range held {
			over[kk] = v
		}
		r := testkit.NewRedis()
		d, _ := fillDeps(r, &fakeReplica{user: userRow(42, over)})
		v, err := Serve(context.Background(), d, Request{ID: 42})
		if fallback.Reason(err) != k.reason {
			t.Errorf("%q: %v, want %q", k.image, err, k.reason)
		}
		if k.reason != "" {
			if keys := r.AllKeys(); len(keys) != 0 {
				t.Errorf("%q: keys %v, want the lease released", k.image, keys)
			}
			continue
		}
		if img, _ := v.(superjson.Object).Get("image"); img != nil {
			t.Errorf("%q: image %v, want null (it names the held picture)", k.image, img)
		}
	}
}

// The columns are read as node-postgres reads them for Kysely: an int8 / NUMERIC through parseFloat
// (rounded to the nearest double), a timestamp as its UTC wall clock.
func TestColumnScanners(t *testing.T) {
	for _, k := range []struct {
		in   any
		want float64
	}{
		{int64(9007199254740993), 9007199254740992},
		{"9007199254740993", 9007199254740992},
		{"18446744073709551615", 18446744073709552000}, // node: parseFloat(...)
		{[]byte("12.5"), 12.5},
		{int64(-3), -3},
		{float64(4), 4},
		{"340282366920938463463374607", 3.4028236692093846e+26}, // node: parseFloat(...)
		{"1e400", math.Inf(1)},
	} {
		var c numCol
		if err := c.Scan(k.in); err != nil {
			t.Fatalf("%v: %v", k.in, err)
		}
		if got := c.v.(float64); got != k.want {
			t.Errorf("%v: %v, want %v", k.in, got, k.want)
		}
	}
	var tc timeCol
	local := time.Date(2026, 1, 2, 3, 4, 5, 6e6, time.FixedZone("x", 3600))
	if err := tc.Scan(local); err != nil || !tc.v.(time.Time).Equal(time.Date(2026, 1, 2, 3, 4, 5, 6e6, time.UTC)) {
		t.Errorf("timestamp %v (%v), want its wall clock as UTC", tc.v, err)
	}
}

// Flags.hasFlag on the two bits the card reads.
func TestHasFlag(t *testing.T) {
	for _, k := range []struct {
		flags      float64
		event, mem bool
	}{{0, false, false}, {2, true, false}, {4, false, true}, {6, true, true}, {1, false, false}, {-1, true, true}} {
		if hasFlag(k.flags, flagExcludeFromEventPoints) != k.event || hasFlag(k.flags, flagMemorialized) != k.mem {
			t.Errorf("flags %v", k.flags)
		}
	}
}

// A username lookup: the schema's characters only, lowercased; an empty one handed back; the system
// user's name null before anything is read; with an id, both bound.
func TestParseLookupUsername(t *testing.T) {
	for in, want := range map[string]Request{
		`{"username":"Creator_1"}`:          {Username: "creator_1", HasUsername: true},
		`{"username":"a","id":5}`:           {ID: 5, Username: "a", HasUsername: true},
		`{"username":"a","id":-1}`:          {ID: SystemUserID, Username: "a", HasUsername: true},
		`{"username":"CIVITAI","authed":1}`: {Username: "civitai", HasUsername: true},
	} {
		got, err := ParseLookup(raw(t, in), true)
		if err != nil || got != want {
			t.Errorf("%s: %+v, %v; want %+v", in, got, err, want)
		}
	}
	for in, reason := range map[string]string{
		`{"username":""}`:           ReasonUsername,
		`{"username":"a b"}`:        "input-invalid",
		`{"username":"é"}`:          "input-invalid",
		`{"username":null}`:         "input-invalid",
		`{"username":"a","id":0}`:   ReasonID,
		`{"username":"a","id":"5"}`: "input-invalid",
	} {
		if _, err := ParseLookup(raw(t, in), true); fallback.Reason(err) != reason {
			t.Errorf("%s: %v, want %q", in, err, reason)
		}
	}
	// Off, any username is handed back whatever its value (the old contract).
	if _, err := ParseLookup(raw(t, `{"username":null,"id":5}`), false); fallback.Reason(err) != ReasonUsername {
		t.Errorf("off: %v", err)
	}
	r := testkit.NewRedis()
	rep := &fakeReplica{}
	d, _ := fillDeps(r, rep)
	v, err := Serve(context.Background(), d, Request{Username: systemUsername, HasUsername: true})
	if v != nil || err != nil || len(rep.sent) != 0 || r.Calls != 0 {
		t.Errorf("system username: %v, %v, %d statements, %d cache calls; want null and nothing read", v, err, len(rep.sent), r.Calls)
	}
	if _, err := Serve(context.Background(), d, Request{Username: "a", HasUsername: true}); fallback.Reason(err) != ReasonFillNotFound ||
		!strings.Contains(strings.Join(rep.sent, ""), `"User"."username" = $4`) || r.Calls != 0 {
		t.Errorf("unknown username: %v, sent %v, %d cache calls", err, rep.sent, r.Calls)
	}
}
