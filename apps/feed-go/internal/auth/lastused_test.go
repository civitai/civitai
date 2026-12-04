package auth

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_BEARER_LAST_USED_WRITE (APIKeys.LastUsed): a key whose cached lastUsedAt is null or over an
// hour old is answered, and the write getSessionFromBearerToken makes is made here: the hour's claim
// (SET NX EX 3600 of `caches:api-key-last-used:<id>`), then the row update, fire and forget, the claim
// released when the update fails. Every answered case below was `bearer-last-used` before the switch.

// fakeWriter is an Execer recording each statement; tag is the update's command tag ("UPDATE 1"), err
// its failure, and hold, when set, keeps each call until it is closed.
type fakeWriter struct {
	mu    sync.Mutex
	calls [][]any // the SQL, then the arguments
	tag   string
	err   error
	hold  chan struct{}
}

func (w *fakeWriter) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if w.hold != nil {
		<-w.hold
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.calls = append(w.calls, append([]any{sql}, args...))
	if w.err != nil {
		return pgconn.CommandTag{}, w.err
	}
	tag := w.tag
	if tag == "" {
		tag = "UPDATE 1"
	}
	return pgconn.NewCommandTag(tag), nil
}

func (w *fakeWriter) n() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.calls)
}

// newLastUsedFixture is the bearer fixture with the write on through w, counted in counts.
func newLastUsedFixture(t *testing.T, w *fakeWriter) (*resolveFixture, map[string]int, *sync.Mutex) {
	t.Helper()
	f := newBearerFixture(t)
	f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
	counts, mu := map[string]int{}, &sync.Mutex{}
	f.r.APIKeys.LastUsed = w
	f.r.APIKeys.OnLastUsed = func(r string) {
		mu.Lock()
		defer mu.Unlock()
		counts[r]++
	}
	return f, counts, mu
}

const claimKey = "ns:caches:api-key-last-used:7"

// The write is the app's update, pinned literally.
func TestLastUsedWriteIsNodesUpdate(t *testing.T) {
	if want := `UPDATE "ApiKey" SET "lastUsedAt" = $1 WHERE "id" = $2`; sqlTouchLastUsed != want {
		t.Fatalf("sqlTouchLastUsed = %q, want %q", sqlTouchLastUsed, want)
	}
}

// A due write: answered as the user; the hour claimed (`1`, one hour) and the row updated to now as a
// JS Date (UTC milliseconds), once. Null, absent and over-an-hour-old lastUsedAt are all due.
func TestLastUsedWriteAnswersADueKey(t *testing.T) {
	for _, c := range []struct {
		name string
		mut  func(f *resolveFixture, row map[string]any)
	}{
		{"two hours ago", func(f *resolveFixture, row map[string]any) { row["lastUsedAt"] = f.now.Add(-2 * time.Hour) }},
		{"one hour and a millisecond ago", func(f *resolveFixture, row map[string]any) {
			row["lastUsedAt"] = f.now.Add(-time.Hour - time.Millisecond)
		}},
		{"null", func(_ *resolveFixture, row map[string]any) { row["lastUsedAt"] = nil }},
		{"absent", func(_ *resolveFixture, row map[string]any) { delete(row, "lastUsedAt") }},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := &fakeWriter{}
			f, counts, mu := newLastUsedFixture(t, w)
			f.now = time.Date(2026, 11, 30, 13, 0, 0, 987_654_321, time.FixedZone("x", 3600))
			f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { c.mut(f, row) }))
			checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-due"}, "/x"), bearerWant{id: 45, key: true})
			f.r.APIKeys.WaitLastUsed()
			if v, ok := f.cache.String(claimKey); !ok || string(v) != "1" || f.cache.Expiry(claimKey) != time.Hour {
				t.Fatalf("claim %q (held %v, expiry %v), want `1` for an hour", v, ok, f.cache.Expiry(claimKey))
			}
			if w.n() != 1 {
				t.Fatalf("writes %d, want 1", w.n())
			}
			at, ok := w.calls[0][1].(time.Time)
			if !ok || !at.Equal(time.Date(2026, 11, 30, 12, 0, 0, 987_000_000, time.UTC)) || at.Location() != time.UTC || w.calls[0][2] != 7 {
				t.Fatalf("write args %v, want [2026-11-30T12:00:00.987Z 7]", w.calls[0][1:])
			}
			mu.Lock()
			defer mu.Unlock()
			if counts[LastUsedWritten] != 1 || len(counts) != 1 {
				t.Fatalf("counted %v, want one written", counts)
			}
		})
	}
}

// Within the hour there is nothing to write, including the last 5 s before it, which fell back while
// this service could not write (its clock might disagree with the app's pod about which side of the
// hour it is; with the write, either side gives the same answer).
func TestLastUsedWithinTheHourWritesNothing(t *testing.T) {
	for _, ago := range []time.Duration{time.Minute, time.Hour - 3*time.Second, time.Hour} {
		w := &fakeWriter{}
		f, counts, _ := newLastUsedFixture(t, w)
		f.principal(t, "k-recent", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = f.now.Add(-ago) }))
		checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-recent"}, "/x"), bearerWant{id: 45, key: true})
		f.r.APIKeys.WaitLastUsed()
		if w.n() != 0 || f.cache.Has(claimKey) || len(counts) != 0 {
			t.Fatalf("%v ago: writes %d, claim %v, counted %v; want none", ago, w.n(), f.cache.Has(claimKey), counts)
		}
	}
}

// The hour already claimed (by the app or another pod): answered, nothing written, as in the app.
func TestLastUsedClaimHeldElsewhere(t *testing.T) {
	w := &fakeWriter{}
	f, counts, _ := newLastUsedFixture(t, w)
	f.cache.SetString(claimKey, []byte("1"))
	f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = nil }))
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-due"}, "/x"), bearerWant{id: 45, key: true})
	f.r.APIKeys.WaitLastUsed()
	if w.n() != 0 || counts[LastUsedNXLost] != 1 {
		t.Fatalf("writes %d, counted %v; want none and one nx_lost", w.n(), counts)
	}
}

// A failed update, or one that matched no row (Prisma's P2025): still answered (the app's write is
// fire and forget), counted failed, and the claim released so the next request retries.
func TestLastUsedFailedWriteReleasesTheClaim(t *testing.T) {
	for name, w := range map[string]*fakeWriter{
		"an error":  {err: errors.New("primary down")},
		"no row":    {tag: "UPDATE 0"},
		"read-only": {err: errors.New("cannot execute UPDATE in a read-only transaction")},
	} {
		t.Run(name, func(t *testing.T) {
			f, counts, mu := newLastUsedFixture(t, w)
			f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = nil }))
			checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-due"}, "/x"), bearerWant{id: 45, key: true})
			f.r.APIKeys.WaitLastUsed()
			mu.Lock()
			defer mu.Unlock()
			if w.n() != 1 || f.cache.Has(claimKey) || counts[LastUsedFailed] != 1 {
				t.Fatalf("writes %d, claim held %v, counted %v; want one write, the claim released, one failed", w.n(), f.cache.Has(claimKey), counts)
			}
		})
	}
}

// The claim's Redis write failing is claimLastUsedWrite's `catch { return true }`: the row is written.
func TestLastUsedClaimErrorStillWrites(t *testing.T) {
	w := &fakeWriter{}
	f, counts, mu := newLastUsedFixture(t, w)
	f.cache.KeyErr = func(key string) error {
		if key == claimKey {
			return testkit.ErrDown
		}
		return nil
	}
	f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = nil }))
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-due"}, "/x"), bearerWant{id: 45, key: true})
	f.r.APIKeys.WaitLastUsed()
	mu.Lock()
	defer mu.Unlock()
	if w.n() != 1 || counts[LastUsedWritten] != 1 {
		t.Fatalf("writes %d, counted %v; want one written", w.n(), counts)
	}
}

// Fire and forget: the request is answered while the update is still running.
func TestLastUsedDoesNotWaitForTheWrite(t *testing.T) {
	w := &fakeWriter{hold: make(chan struct{})}
	f, _, _ := newLastUsedFixture(t, w)
	f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = nil }))
	type answer struct {
		u   *SessionUser
		err error
	}
	done := make(chan answer, 1)
	go func() {
		u, err := f.r.Resolve(t.Context(), request(map[string]string{"Authorization": "Bearer k-due"}, "/x"))
		done <- answer{u, err}
	}()
	select {
	case a := <-done:
		if a.err != nil || a.u == nil || a.u.ID != 45 {
			close(w.hold)
			t.Fatalf("answer %+v, %v; want user 45", a.u, a.err)
		}
	case <-time.After(5 * time.Second):
		close(w.hold)
		t.Fatal("the request waited for the lastUsedAt write")
	}
	close(w.hold)
	f.r.APIKeys.WaitLastUsed()
	if w.n() != 1 {
		t.Fatalf("writes %d, want 1", w.n())
	}
}

// Still handed back with the write on: a process already running MaxLastUsedInFlight writes (nothing
// claimed: the app writes), a shadow or probe sample (Node already wrote for that request), a
// lastUsedAt that is neither a Date nor null, and an entry whose id is not read.
func TestLastUsedStillHandedBack(t *testing.T) {
	w := &fakeWriter{}
	f, counts, _ := newLastUsedFixture(t, w)
	f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = nil }))
	f.principal(t, "k-string", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = "2026-11-30T00:00:00Z" }))
	f.principal(t, "k-no-id", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = nil; delete(row, "id") }))

	f.r.APIKeys.lastUsedInFlight.Store(MaxLastUsedInFlight)
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-due"}, "/x"), bearerWant{reason: "bearer-last-used-busy"})
	if f.cache.Has(claimKey) || counts[LastUsedBusy] != 1 || f.r.APIKeys.lastUsedInFlight.Load() != MaxLastUsedInFlight {
		t.Fatalf("busy: claim %v, counted %v, in flight %d", f.cache.Has(claimKey), counts, f.r.APIKeys.lastUsedInFlight.Load())
	}
	f.r.APIKeys.lastUsedInFlight.Store(0)

	desc := SampleCredentialKeyPrefix + nodeHash("k-due")
	req := request(nil, "/api/v1/models/1")
	req = req.WithContext(WithSampleCredential(req.Context(), desc))
	if got := fallback.Reason(f.r.DetailCredential(req.Context(), req)); got != "bearer-last-used" {
		t.Fatalf("[id] sample: %q, want bearer-last-used", got)
	}
	req = request(nil, "/api/v1/images")
	req = req.WithContext(WithSampleCredential(req.Context(), desc))
	if _, err := f.r.ImagesCredential(req.Context(), req); fallback.Reason(err) != "bearer-last-used" {
		t.Fatalf("images sample: %v, want bearer-last-used", err)
	}

	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-string"}, "/x"), bearerWant{reason: "bearer-last-used"})
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-no-id"}, "/x"), bearerWant{reason: "bearer-key-cache-shape"})
	f.r.APIKeys.WaitLastUsed()
	if w.n() != 0 || f.cache.Has(claimKey) {
		t.Fatalf("writes %d, claim %v; want none", w.n(), f.cache.Has(claimKey))
	}
}

// The public [id] route (the v1-models-id hand-backs this switch is for) answers a due key and writes.
func TestLastUsedDetailCredential(t *testing.T) {
	w := &fakeWriter{}
	f, _, _ := newLastUsedFixture(t, w)
	f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = nil }))
	req := request(map[string]string{"Authorization": "Bearer k-due"}, "/api/v1/models/1")
	if err := f.r.DetailCredential(req.Context(), req); err != nil {
		t.Fatalf("[id]: %v, want answered", err)
	}
	f.r.APIKeys.WaitLastUsed()
	if w.n() != 1 {
		t.Fatalf("writes %d, want 1", w.n())
	}
}

// Both switches (FEED_GO_BEARER_KEY_MISS_FILL and FEED_GO_BEARER_LAST_USED_WRITE): a cold key whose
// row's lastUsedAt is due is read from the primary once, filled once, and decided as a hit, so the
// app's write after cacheApiKey is made too: one claim, one UPDATE of that key's id, and the request
// answered as the user. Fails if the filled path skips the lastUsedAt decision (the merged code's
// decidePrincipal without ctx, or the fill bypassing it), which hands back `bearer-last-used` or
// answers with no write.
func TestKeyFillThenLastUsedWrite(t *testing.T) {
	var f *resolveFixture
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(keyColumns, []any{7, 45, ScopeFull, nil, f.now.Add(-2 * time.Hour), nil, nil, "User", nil}), nil
	}}}}
	var miss, writes *fillCounts
	f, miss, writes = newFillFixture(t, db)
	w := &fakeWriter{}
	counts, mu := map[string]int{}, &sync.Mutex{}
	f.r.APIKeys.LastUsed = w
	f.r.APIKeys.OnLastUsed = func(r string) {
		mu.Lock()
		defer mu.Unlock()
		counts[r]++
	}
	f.now = time.Date(2026, 11, 30, 13, 0, 0, 456_789_000, time.UTC)
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cold"}, "/x"), bearerWant{id: 45, key: true})
	f.r.APIKeys.WaitLastUsed()
	if len(db.Calls) != 1 || miss.get("api-key-principal/computed") != 1 {
		t.Fatalf("primary reads %d, counted %v; want one computed read", len(db.Calls), miss.n)
	}
	if !f.cache.Has(principalKey("k-cold")) || writes.get("api-key-principal/written") != 1 {
		t.Fatalf("entry %v, fills %v; want one written", f.cache.Has(principalKey("k-cold")), writes.n)
	}
	if v, ok := f.cache.String(claimKey); !ok || string(v) != "1" {
		t.Fatalf("claim %q (held %v), want `1`", v, ok)
	}
	if w.n() != 1 || w.calls[0][0] != sqlTouchLastUsed || w.calls[0][2] != 7 {
		t.Fatalf("updates %v, want one UPDATE of key 7", w.calls)
	}
	if at, ok := w.calls[0][1].(time.Time); !ok || !at.Equal(time.Date(2026, 11, 30, 13, 0, 0, 456_000_000, time.UTC)) {
		t.Fatalf("lastUsedAt %v, want 2026-11-30T13:00:00.456Z", w.calls[0][1])
	}
	mu.Lock()
	defer mu.Unlock()
	if counts[LastUsedWritten] != 1 || len(counts) != 1 {
		t.Fatalf("counted %v, want one written", counts)
	}
}
