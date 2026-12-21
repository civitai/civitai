package auth

import (
	"bytes"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_BEARER_KEY_MISS_FILL (APIKeys.Primary): a principal-cache miss is read from the primary as
// getSessionFromBearerToken reads it, cached as cacheApiKey caches it, then decided as a hit. Every
// test here would fail before the switch existed: the miss was `bearer-key-cache-miss`, nothing was
// read and nothing written.

// keyColumns are sqlAPIKeyByHash's columns, in order.
var keyColumns = []string{"id", "userId", "tokenScope", "tokenScopeWide", "lastUsedAt", "buzzLimit", "clientId", "type", "expiresAt"}

// fillCounts records the Observe / ObserveWrite calls, as "cache/result" -> n.
type fillCounts struct {
	mu sync.Mutex
	n  map[string]int
}

func (c *fillCounts) add(cache, result string, n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.n == nil {
		c.n = map[string]int{}
	}
	c.n[cache+"/"+result] += n
}

func (c *fillCounts) get(k string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.n[k]
}

// newFillFixture is the bearer fixture with the miss fill on over db, its reads and writes counted.
func newFillFixture(t *testing.T, db *testkit.DB) (*resolveFixture, *fillCounts, *fillCounts) {
	t.Helper()
	f := newBearerFixture(t)
	f.session(t, 42, map[string]any{"id": 42, "username": "mod-a", "isModerator": true})
	f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
	miss, writes := &fillCounts{}, &fillCounts{}
	f.r.APIKeys.Primary = db
	f.r.APIKeys.Observe = miss.add
	f.r.APIKeys.ObserveWrite = writes.add
	return f, miss, writes
}

func keyRows(row ...any) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		if row == nil {
			return testkit.NewRows(keyColumns), nil
		}
		return testkit.NewRows(keyColumns, row), nil
	}}}}
}

func principalKey(key string) string { return "ns:packed:caches:api-key-principal:" + nodeHash(key) }

// The miss read is Node's findFirst, pinned literally: the hash, the type allow-list (System, User,
// Access: never a Refresh or Worker token) and the expiry at the request's clock, on the primary.
func TestKeyFillQueryIsNodesFindFirst(t *testing.T) {
	const want = `SELECT "id", "userId", "tokenScope", "tokenScopeWide", "lastUsedAt", "buzzLimit"::text AS "buzzLimit", "clientId", "type"::text AS "type", "expiresAt" FROM "ApiKey" WHERE "key" = $1 AND "type" IN ('System', 'User', 'Access') AND ("expiresAt" >= $2 OR "expiresAt" IS NULL) LIMIT 1`
	if sqlAPIKeyByHash != want {
		t.Fatalf("sqlAPIKeyByHash =\n%s\nwant\n%s", sqlAPIKeyByHash, want)
	}
}

// A cold full-scope personal key: the row is read once (the hash, and now as a JS Date: UTC
// milliseconds), the entry written byte for byte as msgpackr packs `{apiKey: row, keyHash}` with SET NX and an
// absolute expiry 30 s after the lookup began, and the request answered as that user, as a hit would
// be. The next request is a hit: no second read.
func TestKeyFillAnswersAColdKeyAsAHit(t *testing.T) {
	last := time.Date(2026, 11, 30, 11, 50, 0, 250_000_000, time.UTC)
	var args []any
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func(a []any) (*testkit.Rows, error) {
		args = a
		return testkit.NewRows(keyColumns, []any{7, 42, int64(33554431), int64(33554431), last, `{"daily":100}`, nil, "User", nil}), nil
	}}}}
	f, miss, writes := newFillFixture(t, db)
	f.now = time.Date(2026, 11, 30, 13, 0, 0, 123_456_789, time.FixedZone("x", 3600))
	before := time.Now()
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), bearerWant{id: 42, moderator: true, key: true})
	after := time.Now()

	if len(db.Calls) != 1 || len(args) != 2 || args[0] != nodeHash("k-cold") {
		t.Fatalf("reads %d, args %v; want one read of the key's hash", len(db.Calls), args)
	}
	if at, ok := args[1].(time.Time); !ok || !at.Equal(time.Date(2026, 11, 30, 12, 0, 0, 123_000_000, time.UTC)) || at.Location() != time.UTC {
		t.Fatalf("now argument %v, want 2026-11-30T12:00:00.123Z (UTC, milliseconds)", args[1])
	}
	// msgpackr's pack of {apiKey: {id: 7, userId: 42, tokenScope: 33554431, tokenScopeWide: 33554431,
	// lastUsedAt: Date(2026-11-30T11:50:00.250Z), buzzLimit: {daily: 100}, clientId: null, type: 'User',
	// expiresAt: null}, keyHash: <the key's hash>}: every object a map16, a uint32 as 0xce, the Date as
	// timestamp-64, the 128-character hash as str8.
	want := []byte{0xde, 0x00, 0x02, 0xa6, 'a', 'p', 'i', 'K', 'e', 'y', 0xde, 0x00, 0x09,
		0xa2, 'i', 'd', 0x07,
		0xa6, 'u', 's', 'e', 'r', 'I', 'd', 0x2a,
		0xaa, 't', 'o', 'k', 'e', 'n', 'S', 'c', 'o', 'p', 'e', 0xce, 0x01, 0xff, 0xff, 0xff,
		0xae, 't', 'o', 'k', 'e', 'n', 'S', 'c', 'o', 'p', 'e', 'W', 'i', 'd', 'e', 0xce, 0x01, 0xff, 0xff, 0xff,
		0xaa, 'l', 'a', 's', 't', 'U', 's', 'e', 'd', 'A', 't', 0xd7, 0xff, 0x3b, 0x9a, 0xca, 0x00, 0x6b, 0x0d, 0x62, 0xe8,
		0xa9, 'b', 'u', 'z', 'z', 'L', 'i', 'm', 'i', 't', 0xde, 0x00, 0x01, 0xa5, 'd', 'a', 'i', 'l', 'y', 0x64,
		0xa8, 'c', 'l', 'i', 'e', 'n', 't', 'I', 'd', 0xc0,
		0xa4, 't', 'y', 'p', 'e', 0xa4, 'U', 's', 'e', 'r',
		0xa9, 'e', 'x', 'p', 'i', 'r', 'e', 's', 'A', 't', 0xc0,
		0xa7, 'k', 'e', 'y', 'H', 'a', 's', 'h', 0xd9, 0x80,
	}
	want = append(want, nodeHash("k-cold")...)
	got, ok := f.cache.String(principalKey("k-cold"))
	if !ok || !bytes.Equal(got, want) {
		t.Fatalf("entry %x (held %v), want %x", got, ok, want)
	}
	exp := f.cache.ExpiresAt(principalKey("k-cold"))
	if exp.Before(before.Add(30*time.Second)) || exp.After(after.Add(30*time.Second)) {
		t.Fatalf("expiry %v, want 30 s after the lookup began (between %v and %v)", exp, before.Add(30*time.Second), after.Add(30*time.Second))
	}
	if miss.get("api-key-principal/computed") != 1 || writes.get("api-key-principal/written") != 1 {
		t.Fatalf("counted %v / %v, want one computed miss and one write", miss.n, writes.n)
	}

	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), bearerWant{id: 42, moderator: true, key: true})
	if len(db.Calls) != 1 {
		t.Fatalf("reads %d after a second request, want 1 (the filled entry is a hit)", len(db.Calls))
	}
}

// What a filled row decides, against what the app does with the same row (nothing written where the
// app writes nothing):
func TestKeyFillOutcomes(t *testing.T) {
	recent := func(f *resolveFixture) any { return f.now.Add(-10 * time.Minute) }
	for _, c := range []struct {
		name    string
		row     func(f *resolveFixture) []any // nil: no row
		err     error
		want    bearerWant
		written bool
		miss    string // the miss counter's result
	}{
		{"a scoped key: cached, then the hit's scoped-key fallback",
			func(f *resolveFixture) []any {
				return []any{8, 45, ScopeReadOnly, nil, recent(f), nil, nil, "User", nil}
			}, nil, bearerWant{reason: "bearer-scoped-key"}, true, "computed"},
		{"a System key: cached, then a non-personal key's fallback",
			func(f *resolveFixture) []any {
				return []any{9, 45, ScopeFull, ScopeFull, recent(f), nil, nil, "System", nil}
			}, nil, bearerWant{reason: "bearer-scoped-key"}, true, "computed"},
		{"lastUsedAt null: cached (the app writes it before its claim), then the due write's fallback",
			func(*resolveFixture) []any {
				return []any{10, 45, ScopeFull, nil, nil, nil, nil, "User", nil}
			}, nil, bearerWant{reason: "bearer-last-used"}, true, "computed"},
		{"lastUsedAt two hours ago: cached, then the due write's fallback",
			func(f *resolveFixture) []any {
				return []any{11, 45, ScopeFull, nil, f.now.Add(-2 * time.Hour), nil, nil, "User", nil}
			}, nil, bearerWant{reason: "bearer-last-used"}, true, "computed"},
		{"a client-credentials key: cached, then no session (refused before the write)",
			func(*resolveFixture) []any {
				return []any{12, 45, ScopeClientCredentialsOnly, ScopeClientCredentialsOnly, nil, nil, nil, "User", nil}
			}, nil, bearerWant{}, true, "computed"},
		{"no row (unknown, expired, or a Refresh/Worker token): handed back, nothing cached",
			nil, nil, bearerWant{reason: "bearer-key-unknown"}, false, "computed"},
		{"an OAuth access token: the app never caches it",
			func(f *resolveFixture) []any {
				return []any{13, 45, ScopeFull, nil, recent(f), nil, "client-1", "Access", nil}
			}, nil, bearerWant{reason: "bearer-key-uncacheable"}, false, "computed"},
		{"a User key issued to an OAuth client: not cached either",
			func(f *resolveFixture) []any {
				return []any{14, 45, ScopeFull, nil, recent(f), nil, "client-1", "User", nil}
			}, nil, bearerWant{reason: "bearer-key-uncacheable"}, false, "computed"},
		{"the read fails: handed back, nothing cached",
			nil, errors.New("primary down"), bearerWant{reason: "bearer-key-miss-failed"}, false, "error"},
	} {
		t.Run(c.name, func(t *testing.T) {
			var f *resolveFixture
			db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
				if c.err != nil {
					return nil, c.err
				}
				if c.row == nil {
					return testkit.NewRows(keyColumns), nil
				}
				return testkit.NewRows(keyColumns, c.row(f)), nil
			}}}}
			var miss, writes *fillCounts
			f, miss, writes = newFillFixture(t, db)
			checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), c.want)
			if got := f.cache.Has(principalKey("k-cold")); got != c.written {
				t.Fatalf("entry written %v, want %v", got, c.written)
			}
			wantWrites := 0
			if c.written {
				wantWrites = 1
			}
			if miss.get("api-key-principal/"+c.miss) != 1 || writes.get("api-key-principal/written") != wantWrites {
				t.Fatalf("counted %v / %v, want one %s miss and %d writes", miss.n, writes.n, c.miss, wantWrites)
			}
		})
	}
}

// A key expiring before the 30 s TTL is cached until its own expiresAt (Math.min), and still served
// while it is more than BearerClockMargin away.
func TestKeyFillExpiryCapsTheEntry(t *testing.T) {
	var f *resolveFixture
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(keyColumns, []any{7, 45, ScopeFull, nil, f.now.Add(-time.Minute), nil, nil, "User",
			f.now.Add(12 * time.Second).Truncate(time.Millisecond)}), nil
	}}}}
	f, _, _ = newFillFixture(t, db)
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), bearerWant{id: 45, key: true})
	if got, want := f.cache.ExpiresAt(principalKey("k-cold")), f.now.Add(12*time.Second).Truncate(time.Millisecond); !got.Equal(want) {
		t.Fatalf("expiry %v, want the key's expiresAt %v", got, want)
	}
}

// A revocation that lands between the miss and the fill: its tombstone stands, so the SET NX is
// refused (counted nx_lost) and the tombstone is kept; the request is decided from the row it read,
// as the app's is. The next request reads the tombstone (`bearer-key-revoked`).
func TestKeyFillLosesToATombstone(t *testing.T) {
	var f *resolveFixture
	tomb, err := msgpack.Marshal(map[string]any{"revoked": true})
	if err != nil {
		t.Fatal(err)
	}
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		f.cache.SetString(principalKey("k-cold"), tomb)
		return testkit.NewRows(keyColumns, []any{7, 45, ScopeFull, nil, f.now.Add(-time.Minute), nil, nil, "User", nil}), nil
	}}}}
	var writes *fillCounts
	f, _, writes = newFillFixture(t, db)
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), bearerWant{id: 45, key: true})
	if got, _ := f.cache.String(principalKey("k-cold")); !bytes.Equal(got, tomb) {
		t.Fatalf("entry %x, want the tombstone kept", got)
	}
	if writes.get("api-key-principal/nx_lost") != 1 || writes.get("api-key-principal/written") != 0 {
		t.Fatalf("writes %v, want one nx_lost", writes.n)
	}
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), bearerWant{reason: "bearer-key-revoked"})
}

// Concurrent misses of one key share one primary read: every request waiting on the first read gets
// its answer, and any that arrives after it reads the filled entry.
func TestKeyFillSharesOneRead(t *testing.T) {
	var f *resolveFixture
	release := make(chan struct{})
	var reads atomic.Int32
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		reads.Add(1)
		<-release
		return testkit.NewRows(keyColumns, []any{7, 45, ScopeFull, nil, f.now.Add(-time.Minute), nil, nil, "User", nil}), nil
	}}}}
	f, _, _ = newFillFixture(t, db)
	const n = 6
	var wg sync.WaitGroup
	ids := make([]int, n)
	errs := make([]error, n)
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			u, err := f.r.Resolve(t.Context(), request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"))
			errs[i] = err
			if u != nil {
				ids[i] = u.ID
			}
		}()
	}
	for reads.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond)
	close(release)
	wg.Wait()
	for i := range n {
		if errs[i] != nil || ids[i] != 45 {
			t.Fatalf("request %d: user %d, err %v; want 45", i, ids[i], errs[i])
		}
	}
	if got := reads.Load(); got != 1 {
		t.Fatalf("primary reads %d, want 1", got)
	}
}

// The fill cap (DefaultMaxKeyFills, 2, with MaxFills unset): with two fills of other keys running, a
// third cold key reads nothing and hands back `bearer-key-cache-miss`, as with the switch off; once a
// running fill finishes, its slot is free and the same key is read and filled. Fails if the cap is
// not enforced (a third read), is not 2, or a slot is never released.
func TestKeyFillCapHandsBackWithoutAReadWhenFull(t *testing.T) {
	var f *resolveFixture
	release := make(chan struct{})
	held := map[string]bool{nodeHash("k-a"): true, nodeHash("k-b"): true}
	var reads, blocked atomic.Int32
	readOf := sync.Map{}
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func(a []any) (*testkit.Rows, error) {
		reads.Add(1)
		readOf.Store(a[0], true)
		if held[a[0].(string)] {
			blocked.Add(1)
			<-release
		}
		return testkit.NewRows(keyColumns, []any{7, 45, ScopeFull, nil, f.now.Add(-time.Minute), nil, nil, "User", nil}), nil
	}}}}
	f, _, _ = newFillFixture(t, db)
	if f.r.APIKeys.MaxFills != 0 {
		t.Fatalf("fixture MaxFills %d, want unset (the default)", f.r.APIKeys.MaxFills)
	}
	var wg sync.WaitGroup
	ids := make([]int, 2)
	errs := make([]error, 2)
	for i, key := range []string{"k-a", "k-b"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			u, err := f.r.Resolve(t.Context(), request(map[string]string{"Authorization": "Bearer " + key}, "/x"))
			errs[i] = err
			if u != nil {
				ids[i] = u.ID
			}
		}()
	}
	for blocked.Load() < 2 {
		time.Sleep(time.Millisecond)
	}
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-c"}, "/x"), bearerWant{reason: "bearer-key-cache-miss"})
	if _, read := readOf.Load(nodeHash("k-c")); read || reads.Load() != 2 || f.cache.Has(principalKey("k-c")) {
		t.Fatalf("with the cap held: k-c read %v, reads %d, entry %v; want no read and nothing written", read, reads.Load(), f.cache.Has(principalKey("k-c")))
	}
	close(release)
	wg.Wait()
	for i := range 2 {
		if errs[i] != nil || ids[i] != 45 {
			t.Fatalf("held fill %d: user %d, err %v; want 45", i, ids[i], errs[i])
		}
	}
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-c"}, "/x"), bearerWant{id: 45, key: true})
	if reads.Load() != 3 || !f.cache.Has(principalKey("k-c")) {
		t.Fatalf("after the fills finished: reads %d, entry %v; want k-c read and filled", reads.Load(), f.cache.Has(principalKey("k-c")))
	}
}

// Not filled: a cache read that failed (the app then reads without filling, `fill: false`), and a
// shadow or probe sample's key hash on the [id] and images routes (Node already answered that
// request; a sample adds no read and no write). Each keeps `bearer-key-cache-miss` and reads nothing.
func TestKeyFillNotOnReadErrorsOrSamples(t *testing.T) {
	db := keyRows(7, 45, ScopeFull, nil, time.Now(), nil, nil, "User", nil)
	f, _, _ := newFillFixture(t, db)
	f.cache.KeyErr = func(key string) error {
		if key == principalKey("k-broken") {
			return testkit.ErrDown
		}
		return nil
	}
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-broken"}, "/x"), bearerWant{reason: "bearer-key-cache-miss"})

	desc := SampleCredentialKeyPrefix + nodeHash("k-cold")
	req := request(nil, "/api/v1/models/1")
	req = req.WithContext(WithSampleCredential(req.Context(), desc))
	if got := fallback.Reason(f.r.DetailCredential(req.Context(), req)); got != "bearer-key-cache-miss" {
		t.Fatalf("[id] sample: %q, want bearer-key-cache-miss", got)
	}
	req = request(nil, "/api/v1/images")
	req = req.WithContext(WithSampleCredential(req.Context(), desc))
	if _, err := f.r.ImagesCredential(req.Context(), req); fallback.Reason(err) != "bearer-key-cache-miss" {
		t.Fatalf("images sample: %v, want bearer-key-cache-miss", err)
	}
	if len(db.Calls) != 0 || f.cache.Has(principalKey("k-cold")) {
		t.Fatalf("reads %d, entry written %v; want none", len(db.Calls), f.cache.Has(principalKey("k-cold")))
	}
}

// The list route's key class follows the fill: a cold key the primary holds is classed as the hit it
// becomes (here scoped: the signed-out body), and one the primary does not know, or a failed read, is
// still a miss.
func TestKeyFillListCredential(t *testing.T) {
	for _, c := range []struct {
		name   string
		db     *testkit.DB
		class  string
		reason string
	}{
		{"a cold scoped key", keyRows(7, 45, ScopeReadOnly, nil, time.Now().Add(-time.Minute), nil, nil, "User", nil), ListKeyScoped, ""},
		{"no row", keyRows(), ListKeyMiss, "bearer-key-unknown"},
		{"a failed read", &testkit.DB{}, ListKeyMiss, "bearer-key-miss-failed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, _, _ := newFillFixture(t, c.db)
			req := request(map[string]string{"Authorization": "Bearer k-cold"}, "/api/v1/models?limit=2")
			class, err := f.r.ListCredential(req.Context(), req)
			if class != c.class || fallback.Reason(err) != c.reason {
				t.Fatalf("class %q, reason %q (%v); want %q, %q", class, fallback.Reason(err), err, c.class, c.reason)
			}
		})
	}
}

// The public [id] route (the v1-models-id hand-backs this switch is for): a cold personal key is
// filled and the request answered as PublicEndpoint answers any caller.
func TestKeyFillDetailCredential(t *testing.T) {
	f, _, _ := newFillFixture(t, keyRows(7, 45, ScopeReadOnly, nil, time.Now().Add(-time.Minute), nil, nil, "User", nil))
	req := request(map[string]string{"Authorization": "Bearer k-cold"}, "/api/v1/models/1")
	if err := f.r.DetailCredential(req.Context(), req); err != nil {
		t.Fatalf("[id]: %v, want answered", err)
	}
	if !f.cache.Has(principalKey("k-cold")) {
		t.Fatal("entry not written")
	}
}
