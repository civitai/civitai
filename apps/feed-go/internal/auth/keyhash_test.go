package auth

import (
	"bytes"
	"encoding/hex"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// A principal-cache entry names the key it was written for (PrincipalKeyHashField). An entry naming
// another key is never used; one naming no key is used and counted unless RequireKeyHash is set.

// keyHashCounts records OnKeyHash calls by result.
type keyHashCounts struct {
	mu sync.Mutex
	n  map[string]int
}

func (c *keyHashCounts) add(result string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.n == nil {
		c.n = map[string]int{}
	}
	c.n[result]++
}

func (c *keyHashCounts) snapshot() map[string]int {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]int{}
	for k, v := range c.n {
		out[k] = v
	}
	return out
}

func newKeyHashFixture(t *testing.T) (*resolveFixture, *keyHashCounts) {
	t.Helper()
	f := newBearerFixture(t)
	f.session(t, 42, map[string]any{"id": 42, "username": "mod-a", "isModerator": true})
	c := &keyHashCounts{}
	f.r.APIKeys.OnKeyHash = c.add
	return f, c
}

// withKeyHashField sets the entry's keyHash to v.
func withKeyHashField(entry map[string]any, v any) map[string]any {
	entry[PrincipalKeyHashField] = v
	return entry
}

func wantCounts(t *testing.T, c *keyHashCounts, want map[string]int) {
	t.Helper()
	got := c.snapshot()
	if len(got) != len(want) {
		t.Fatalf("counted %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("counted %v, want %v", got, want)
		}
	}
}

// An entry naming another key is handed back with its own reason and counted, whatever the switch;
// the entry is left as it was (not refilled or overwritten), and the primary is not read.
func TestKeyHashOtherKeyRefused(t *testing.T) {
	for _, require := range []bool{false, true} {
		f, c := newKeyHashFixture(t)
		db := keyRows(7, 42, int64(33554431), int64(33554431), f.now, nil, nil, "User", nil)
		f.r.APIKeys.Primary = db
		f.r.APIKeys.RequireKeyHash = require
		f.principal(t, "k-mine", withKeyHashField(f.apiKeyRow(42, nil), nodeHash("k-other")))
		before, _ := f.cache.String(principalKey("k-mine"))
		checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-mine"}, "/x"), bearerWant{reason: "bearer-key-hash-mismatch"})
		wantCounts(t, c, map[string]int{KeyHashMismatch: 1})
		if after, _ := f.cache.String(principalKey("k-mine")); !bytes.Equal(before, after) {
			t.Fatalf("require %v: entry changed to %x", require, after)
		}
		if len(db.Calls) != 0 {
			t.Fatalf("require %v: %d primary reads, want 0", require, len(db.Calls))
		}
	}
}

// Anything but a string in the field is not the key's hash: refused as another key's.
func TestKeyHashNotAStringRefused(t *testing.T) {
	for _, v := range []any{"", strings.ToUpper(nodeHash("k-mine")), 7, true, map[string]any{}} {
		f, c := newKeyHashFixture(t)
		f.principal(t, "k-mine", withKeyHashField(f.apiKeyRow(42, nil), v))
		checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-mine"}, "/x"), bearerWant{reason: "bearer-key-hash-mismatch"})
		wantCounts(t, c, map[string]int{KeyHashMismatch: 1})
	}
}

// An entry naming no key (absent, or null) is used as before and counted with the switch off, and
// handed back with its own reason with it on.
func TestKeyHashMissing(t *testing.T) {
	for name, entry := range map[string]func(f *resolveFixture) map[string]any{
		"absent": func(f *resolveFixture) map[string]any { return f.apiKeyRow(42, nil) },
		"null":   func(f *resolveFixture) map[string]any { return withKeyHashField(f.apiKeyRow(42, nil), nil) },
	} {
		t.Run(name, func(t *testing.T) {
			f, c := newKeyHashFixture(t)
			f.principal(t, "k-mine", entry(f))
			req := request(map[string]string{"Authorization": "Bearer k-mine"}, "/x")
			checkResolve(t, f.r, req, bearerWant{id: 42, moderator: true, key: true})
			wantCounts(t, c, map[string]int{KeyHashMissingAccepted: 1})

			f.r.APIKeys.RequireKeyHash = true
			checkResolve(t, f.r, req, bearerWant{reason: "bearer-key-hash-missing"})
			wantCounts(t, c, map[string]int{KeyHashMissingAccepted: 1, KeyHashMissingRefused: 1})
		})
	}
}

// An entry naming its own key is used, with the switch on or off, and not counted.
func TestKeyHashMatchAccepted(t *testing.T) {
	for _, require := range []bool{false, true} {
		f, c := newKeyHashFixture(t)
		f.r.APIKeys.RequireKeyHash = require
		f.principal(t, "k-mine", withKeyHashField(f.apiKeyRow(42, nil), nodeHash("k-mine")))
		checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-mine"}, "/x"), bearerWant{id: 42, moderator: true, key: true})
		wantCounts(t, c, map[string]int{})
	}
}

// A tombstone is decided before the hash: it stays `bearer-key-revoked` whatever the field holds,
// and the hash check counts nothing.
func TestKeyHashTombstoneFirst(t *testing.T) {
	for _, v := range []any{nil, nodeHash("k-other"), nodeHash("k-mine")} {
		for _, entry := range []map[string]any{{"revoked": true}, {"apiKey": nil}} {
			f, c := newKeyHashFixture(t)
			f.r.APIKeys.RequireKeyHash = true
			if v != nil {
				entry[PrincipalKeyHashField] = v
			}
			f.principal(t, "k-mine", entry)
			checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-mine"}, "/x"), bearerWant{reason: "bearer-key-revoked"})
			wantCounts(t, c, map[string]int{})
		}
	}
}

// A cold key's filled entry names the key, and goes through the same check: with the switch on it is
// answered (it names its own key), and the entry written carries that key's hash.
func TestKeyHashFilledEntryCarriesTheHash(t *testing.T) {
	db := keyRows(7, 42, int64(33554431), int64(33554431), time.Now().Add(-time.Minute), nil, nil, "User", nil)
	f, _, _ := newFillFixture(t, db)
	c := &keyHashCounts{}
	f.r.APIKeys.OnKeyHash = c.add
	f.r.APIKeys.RequireKeyHash = true
	f.now = time.Now()
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), bearerWant{id: 42, moderator: true, key: true})
	b, ok := f.cache.String(principalKey("k-cold"))
	if !ok {
		t.Fatal("no entry written")
	}
	v, err := hydrate.Unpack(b)
	if err != nil {
		t.Fatal(err)
	}
	if got := v.(map[string]any)[PrincipalKeyHashField]; got != nodeHash("k-cold") {
		t.Fatalf("written keyHash %#v, want the key's hash", got)
	}
	wantCounts(t, c, map[string]int{})
}

// The filled entry is decided by the check, not trusted: a fill whose packed entry named another key
// would be refused. Driven through decidePrincipal with the entry fillPrincipal packs.
func TestKeyHashFilledEntryIsChecked(t *testing.T) {
	f, c := newKeyHashFixture(t)
	last := f.now.Add(-time.Minute)
	row := &apiKeyRow{id: 7, userID: 42, tokenScope: ScopeFull, lastUsedAt: &last, typ: apiKeyTypeUser}
	b, err := row.entry(nodeHash("k-other"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.r.APIKeys.decidePrincipal(t.Context(), b, nodeHash("k-mine"), f.now, false); err == nil || !strings.Contains(err.Error(), "bearer-key-hash-mismatch") {
		t.Fatalf("decided %v, want bearer-key-hash-mismatch", err)
	}
	wantCounts(t, c, map[string]int{KeyHashMismatch: 1})
}

// principal-entry-keyhash.hex is msgpackr's `pack` (msgpackr 1.11.5, the app's encoder) of the entry
// in principal-entry.hex with the key's hash beside it:
//
//	{ apiKey: { ...as principal-entry.hex... },
//	  keyHash: createHash('sha512').update('k-node' + 'test-secret').digest('hex') }
//
// The same bytes are read here as the app wrote them: the key named is answered, any other refused.
func TestPrincipalEntryWithKeyHashFromNodeEncoder(t *testing.T) {
	b := readHexFixture(t, "testdata/principal-entry-keyhash.hex")
	f, c := newKeyHashFixture(t)
	f.r.APIKeys.RequireKeyHash = true
	f.now = time.Date(2026, 11, 20, 12, 30, 0, 0, time.UTC)
	f.cache.SetString(principalKey("k-node"), b)
	f.cache.SetString(principalKey("k-else"), b)
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-node"}, "/x"), bearerWant{id: 42, moderator: true, key: true})
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-else"}, "/x"), bearerWant{reason: "bearer-key-hash-mismatch"})
	wantCounts(t, c, map[string]int{KeyHashMismatch: 1})
}

// principal-entry-go.hex is this service's entry for a fixed row and the hash of `k-go`, kept for the
// app's own test to read: it must unpack it as `{ apiKey, keyHash }`. If the encoding changes on
// purpose, regenerate the file from the failure's bytes and change the app's test with it.
func TestPrincipalEntryGoFixture(t *testing.T) {
	last := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	exp := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	wide := ScopeFull
	row := &apiKeyRow{id: 7, userID: 42, tokenScope: ScopeFull, tokenScopeWide: &wide, lastUsedAt: &last, typ: apiKeyTypeUser, expiresAt: &exp}
	got, err := row.entry(nodeHash("k-go"))
	if err != nil {
		t.Fatal(err)
	}
	if want := readHexFixture(t, "testdata/principal-entry-go.hex"); !bytes.Equal(got, want) {
		t.Fatalf("entry\n%x\nwant (testdata/principal-entry-go.hex)\n%x", got, want)
	}
	var decoded map[string]any
	if err := msgpack.Unmarshal(got, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded[PrincipalKeyHashField] != nodeHash("k-go") {
		t.Fatalf("keyHash %#v, want the hash of k-go", decoded[PrincipalKeyHashField])
	}
}

func readHexFixture(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path) //nolint:gosec // G304: a fixed testdata path
	if err != nil {
		t.Fatal(err)
	}
	b, err := hex.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}
