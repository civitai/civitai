package auth

import (
	"testing"
	"time"
)

// Deleted is JS truthiness of the cached user's deletedAt (protectedProcedure's requireSignedIn): a
// date or a non-empty string is deleted; absent, null, "" and 0 are not; a value of another kind is
// not known. A user built without an entry is not deleted.
func TestSessionUserDeleted(t *testing.T) {
	for _, c := range []struct {
		name           string
		entry          map[string]any
		deleted, known bool
	}{
		{"absent", map[string]any{}, false, true},
		{"null", map[string]any{"deletedAt": nil}, false, true},
		{"a date", map[string]any{"deletedAt": time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)}, true, true},
		{"an ISO string", map[string]any{"deletedAt": "2026-12-01T00:00:00.000Z"}, true, true},
		{"empty string", map[string]any{"deletedAt": ""}, false, true},
		{"zero", map[string]any{"deletedAt": int64(0)}, false, true},
		{"another kind", map[string]any{"deletedAt": struct{}{}}, false, false},
	} {
		u, err := SessionUserFrom(9, c.entry)
		if err != nil {
			t.Fatal(err)
		}
		if d, k := u.Deleted(); d != c.deleted || k != c.known {
			t.Errorf("%s: Deleted() = %v, %v; want %v, %v", c.name, d, k, c.deleted, c.known)
		}
	}
	var none *SessionUser
	if d, k := none.Deleted(); d || !k {
		t.Errorf("nil user: %v, %v; want false, true", d, k)
	}
	if d, k := (&SessionUser{ID: 1}).Deleted(); d || !k {
		t.Errorf("no entry: %v, %v; want false, true", d, k)
	}
}
