package auth

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// FEED_GO_INFINITE_SERVE_BEARER_LATIN1 (ResolveOptions.Latin1): the tRPC session read takes the second
// space-separated part of the Authorization header (readRequestBearerToken), and getSessionFromBearerToken
// hashes `key.trim()`: the header's latin-1 characters, JS-trimmed, as UTF-8. So `k-full<0xa0>` is the key
// k-full (its user, a full-scope personal key), and `k-<0xe9>` the key "k-é" (UTF-8 c3 a9). A key still
// holding such a byte is no issued key: the miss. A control byte is not decided. Off, each is
// `bearer-malformed` with no read, as before. Red before the change: `bearer-malformed` with the option on.
func TestResolveLatin1(t *testing.T) {
	f, reads := restFixture(t)
	f.principal(t, "k-é", f.apiKeyRow(52, nil))
	for _, c := range []struct {
		name, header string
		onUser       int    // the user the key resolves to (0: none)
		on, off      string // reasons ("" = resolved)
		onReads      int32
	}{
		{"a trailing NBSP: the key k-full", "Bearer k-full\xa0", 51, "", "bearer-malformed", 1},
		{"a latin-1 byte re-encoded as UTF-8: the key k-é", "Bearer k-\xe9", 52, "", "bearer-malformed", 1},
		{"a latin-1 byte no key holds: the miss", "Bearer k-f\xe9ll", 0, "bearer-key-cache-miss", "bearer-malformed", 1},
		{"0x85 is not JS whitespace: the miss", "Bearer k-full\x85", 0, "bearer-key-cache-miss", "bearer-malformed", 1},
		{"a control byte inside: not decided", "Bearer k-\x01\xe9", 0, "bearer-malformed", "bearer-malformed", 0},
		{"a colon: a download token, no session, no lookup", "Bearer gh:\xe9", 0, "", "bearer-malformed", 0},
		{"plain ASCII (control): unchanged", "Bearer k-full", 51, "", "", 1},
	} {
		for _, opt := range []bool{true, false} {
			reads.Store(0)
			r := restRequest("/api/trpc/image.getInfinite", authz(c.header))
			u, err := f.r.ResolveWith(r.Context(), r, ResolveOptions{Latin1: opt})
			want, wantReads, wantUser := c.off, int32(0), 0
			if c.off == "" {
				wantReads, wantUser = c.onReads, c.onUser
			}
			if opt {
				want, wantReads, wantUser = c.on, c.onReads, c.onUser
			}
			if got := fallback.Reason(err); got != want || (err != nil && got == "") {
				t.Errorf("%s (option %v): %v (%q), want %q", c.name, opt, err, got, want)
			}
			if got := 0; u != nil {
				got = u.ID
				if got != wantUser {
					t.Errorf("%s (option %v): user %d, want %d", c.name, opt, got, wantUser)
				}
			} else if wantUser != 0 && err == nil {
				t.Errorf("%s (option %v): no user, want %d", c.name, opt, wantUser)
			}
			if n := reads.Load(); n != wantReads {
				t.Errorf("%s (option %v): principal reads = %d, want %d", c.name, opt, n, wantReads)
			}
		}
	}
}
