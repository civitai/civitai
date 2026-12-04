package auth

import (
	"net/http"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// UnknownKey (FEED_GO_V1_ANSWER_UNKNOWN_KEY's predicate) is true exactly for a miss the primary read
// found no row for, on every v1 credential reader, and the fallback each reader returns keeps its
// reason: a caller that never asks UnknownKey hands the request back exactly as before. A cold key the
// primary holds, a failed read and a miss that was never read (no primary) are never unknown.
func TestUnknownKeyMarksOnlyTheNoRowFill(t *testing.T) {
	readers := []struct {
		name   string
		target string
		header bool
		read   func(f *resolveFixture, r *http.Request) error
	}{
		{"[id] header", "/api/v1/models/1", true, func(f *resolveFixture, r *http.Request) error {
			return f.r.DetailCredential(r.Context(), r)
		}},
		{"list header", "/api/v1/models?limit=2", true, func(f *resolveFixture, r *http.Request) error {
			_, err := f.r.ListCredential(r.Context(), r)
			return err
		}},
		{"list ?token=", "/api/v1/models?limit=2&token=k-cold", false, func(f *resolveFixture, r *http.Request) error {
			_, err := f.r.ListCredential(r.Context(), r)
			return err
		}},
		{"images header", "/api/v1/images?limit=2", true, func(f *resolveFixture, r *http.Request) error {
			_, _, err := f.r.ImagesCredentialWith(r.Context(), r, ImagesOptions{})
			return err
		}},
		{"images ?token=", "/api/v1/images?limit=2&token=k-cold", false, func(f *resolveFixture, r *http.Request) error {
			_, _, err := f.r.ImagesCredentialWith(r.Context(), r, ImagesOptions{QueryToken: true})
			return err
		}},
	}
	for _, c := range []struct {
		name    string
		db      *testkit.DB
		unknown bool
		reasons map[string]string // reader -> the fallback reason it returns (absent: not pinned here)
	}{
		{"no row", keyRows(), true, map[string]string{ //nolint:gosec // G101: fallback reason labels, not credentials
			"[id] header": "bearer-key-unknown", "list header": "bearer-key-unknown", "list ?token=": "bearer-key-unknown",
			"images header": "bearer-key-unknown", "images ?token=": "v1-images-query-token-miss",
		}},
		{"a failed read", &testkit.DB{}, false, map[string]string{ //nolint:gosec // G101: fallback reason labels, not credentials
			"[id] header": "bearer-key-miss-failed", "list header": "bearer-key-miss-failed", "list ?token=": "bearer-key-miss-failed",
			"images header": "bearer-key-miss-failed", "images ?token=": "v1-images-query-token-miss",
		}},
		{"never read (no primary)", nil, false, map[string]string{ //nolint:gosec // G101: fallback reason labels, not credentials
			"[id] header": "bearer-key-cache-miss", "list header": "bearer-key-cache-miss", "list ?token=": "bearer-key-cache-miss",
			"images header": "bearer-key-cache-miss", "images ?token=": "v1-images-query-token-miss",
		}},
		{"a cold scoped key the primary holds", keyRows(7, 45, ScopeReadOnly, nil, time.Now().Add(-time.Minute), nil, nil, "User", nil), false, map[string]string{
			"[id] header": "", "list header": "", "list ?token=": "",
		}},
	} {
		for _, rd := range readers {
			t.Run(c.name+"/"+rd.name, func(t *testing.T) {
				f := newBearerFixture(t)
				f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
				if c.db != nil {
					f.r.APIKeys.Primary = c.db
				}
				headers := map[string]string{}
				if rd.header {
					headers["Authorization"] = "Bearer k-cold"
				}
				err := rd.read(f, request(headers, rd.target))
				if got := UnknownKey(err); got != c.unknown {
					t.Fatalf("UnknownKey = %v (%v), want %v", got, err, c.unknown)
				}
				if want, pinned := c.reasons[rd.name]; pinned && fallback.Reason(err) != want {
					t.Fatalf("reason %q (%v), want %q", fallback.Reason(err), err, want)
				}
			})
		}
	}
	if UnknownKey(nil) || UnknownKey(fallback.New("bearer-key-unknown")) {
		t.Fatal("UnknownKey holds for nil or an unmarked fallback that merely spells the reason")
	}
}
