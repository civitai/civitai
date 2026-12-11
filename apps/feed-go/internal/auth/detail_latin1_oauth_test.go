package auth

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1 (DetailOptions.Latin1): withBlockScope reads the header as
// latin-1 (one character per byte), JS-trims `slice(7)` (tab, LF, VT, FF, CR, space and NBSP 0xa0 at
// either end; 0x85 is not JS whitespace), and getSessionFromBearerToken hashes what is left as UTF-8.
// So `Bearer k-full<0xa0>` is the key k-full, and `Bearer k-<0xe9>` is the key "k-é" (UTF-8 c3 a9),
// which a principal entry under that hash answers. A control byte left inside is not decided. Off, every
// such bearer is `bearer-malformed` with no read, as before. Red before the change: each was
// `bearer-malformed` whatever the option.
func TestDetailCredentialLatin1(t *testing.T) {
	f, reads := restFixture(t)
	// The key "k-é", stored under the hash of its UTF-8 bytes, as the app stores a key's hash.
	f.principal(t, "k-é", f.apiKeyRow(52, nil))
	for _, c := range []struct {
		name, header string
		on, off      string // reasons ("" = answered as any caller)
		onReads      int32
	}{
		{"a trailing NBSP: the key k-full", "Bearer k-full\xa0", "", "bearer-malformed", 1},
		{"a leading NBSP and tab: the key k-full", "Bearer \xa0\tk-full", "", "bearer-malformed", 1},
		{"a latin-1 byte re-encoded as UTF-8: the key k-é", "Bearer k-\xe9", "", "bearer-malformed", 1},
		{"a latin-1 byte no key holds: the miss", "Bearer k-f\xe9ll", "bearer-key-cache-miss", "bearer-malformed", 1},
		{"0x85 is not JS whitespace: kept, the miss", "Bearer k-full\x85", "bearer-key-cache-miss", "bearer-malformed", 1},
		{"only NBSPs: no bearer, no lookup", "Bearer \xa0\xa0", "", "bearer-malformed", 0},
		{"a control byte inside: not decided", "Bearer k-f\x01\xe9", "bearer-malformed", "bearer-malformed", 0},
		{"DEL inside: not decided", "Bearer k-\x7f\xe9", "bearer-malformed", "bearer-malformed", 0},
		{"a dotted token: the block token", "Bearer a.\xe9.c", "v1-models-block-token", "bearer-malformed", 0},
		{"a colon: a download token, no lookup", "Bearer gh:\xe9", "", "bearer-malformed", 0},
		{"a space inside is still InnerSpace's", "Bearer k \xe9", "bearer-malformed", "bearer-malformed", 0},
		{"plain ASCII (control): unchanged", "Bearer k-full", "", "", 1},
	} {
		for _, opt := range []bool{true, false} {
			reads.Store(0)
			r := restRequest("/api/v1/models/1", authz(c.header))
			want, wantReads := c.off, int32(0)
			if c.off == "" {
				wantReads = c.onReads
			}
			if opt {
				want, wantReads = c.on, c.onReads
			}
			err := f.r.DetailCredentialWith(r.Context(), r, DetailOptions{Latin1: opt})
			if got := fallback.Reason(err); got != want || (err != nil && got == "") {
				t.Errorf("%s (option %v): %v (%q), want %q", c.name, opt, err, got, want)
			}
			if n := reads.Load(); n != wantReads {
				t.Errorf("%s (option %v): principal reads = %d, want %d", c.name, opt, n, wantReads)
			}
		}
	}
	// Both options: a space and a latin-1 byte inside is looked up (the miss).
	reads.Store(0)
	r := restRequest("/api/v1/models/1", authz("Bearer k \xe9"))
	if got := fallback.Reason(f.r.DetailCredentialWith(r.Context(), r, DetailOptions{Latin1: true, InnerSpace: true})); got != "bearer-key-cache-miss" || reads.Load() != 1 {
		t.Errorf("both options: %q with %d reads, want bearer-key-cache-miss with 1", got, reads.Load())
	}
}

// detailOAuthDB is a primary whose ApiKey read returns row (nil: no row) and whose AppBlock read returns
// a row when block is set, or fails with blockErr.
func detailOAuthDB(row []any, block bool, blockErr error) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
			if row == nil {
				return testkit.NewRows(keyColumns), nil
			}
			return testkit.NewRows(keyColumns, row), nil
		}},
		{Match: `FROM "app_blocks"`, Rows: func([]any) (*testkit.Rows, error) {
			if blockErr != nil {
				return nil, blockErr
			}
			if block {
				return testkit.NewRows([]string{"?column?"}, []any{1}), nil
			}
			return testkit.NewRows([]string{"?column?"}), nil
		}},
	}}
}

// FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY (DetailOptions.OAuthKey): a key the app never caches is read
// from the primary as getSessionFromBearerToken reads it, then decided as resolveHubTokenClaims decides
// it. A row with no clientId (subject `apiKey`) is never block claims: nil, with no AppBlock read. A
// clientId with no AppBlock row of any status is never claims either (no approved block, no owned block
// for a dev tunnel, no suspended app): nil. A clientId with an AppBlock row, a dev-tunnel client and a
// failed AppBlock read are handed back, so the app decides them. Expiry and the due lastUsedAt write are
// the cached entry's rules. Off: today's `bearer-key-uncacheable`. Red before the change: every case
// was `bearer-key-uncacheable` (the option did not exist).
func TestDetailCredentialOAuthKey(t *testing.T) {
	fresh := func(f *resolveFixture) any { return f.now.Add(-10 * time.Minute) }
	for _, c := range []struct {
		name     string
		row      func(f *resolveFixture) []any
		block    bool
		blockErr error
		on, off  string
		calls    int    // primary reads with the option on
		clientID string // the AppBlock read's argument ("" = no AppBlock read)
	}{
		{"an OAuth access token, no AppBlock: the anonymous answer",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, fresh(f), "client-1", "Access", nil)
			},
			false, nil, "", "bearer-key-uncacheable", 2, "client-1"},
		{"a full-scope User key issued to a client, no AppBlock",
			func(f *resolveFixture) []any { return oauthRow(82, 45, ScopeFull, fresh(f), "client-2", "User", nil) },
			false, nil, "", "bearer-key-uncacheable", 2, "client-2"},
		{"a client with an AppBlock row: handed back",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, fresh(f), "client-1", "Access", nil)
			},
			true, nil, "v1-models-block-oauth-app", "bearer-key-uncacheable", 2, "client-1"},
		{"the AppBlock read fails: handed back",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, fresh(f), "client-1", "Access", nil)
			},
			false, errors.New("boom"), "v1-models-block-oauth-read", "bearer-key-uncacheable", 2, "client-1"},
		{"a dev-tunnel client: handed back, no AppBlock read",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, fresh(f), "appdev-45-my-app", "Access", nil)
			},
			false, nil, "v1-models-block-oauth-dev", "bearer-key-uncacheable", 1, ""},
		{"an Access token with no client: subject apiKey, no AppBlock read",
			func(f *resolveFixture) []any { return oauthRow(83, 45, ScopeFull, fresh(f), nil, "Access", nil) },
			false, nil, "", "bearer-key-uncacheable", 1, ""},
		{"an empty clientId is falsy: subject apiKey, no AppBlock read",
			func(f *resolveFixture) []any { return oauthRow(84, 45, ScopeReadOnly, fresh(f), "", "Access", nil) },
			true, nil, "", "bearer-key-uncacheable", 1, ""},
		{"a due lastUsedAt write without the writer: handed back first",
			func(f *resolveFixture) []any { return oauthRow(85, 45, ScopeReadOnly, nil, "client-1", "Access", nil) },
			false, nil, "bearer-last-used", "bearer-key-uncacheable", 1, ""},
		{"expiring within the clock margin: handed back first",
			func(f *resolveFixture) []any {
				return oauthRow(86, 45, ScopeReadOnly, fresh(f), "client-1", "Access", f.now.Add(2*time.Second))
			},
			false, nil, "bearer-key-expiry", "bearer-key-uncacheable", 1, ""},
		{"no row: unchanged by the option",
			nil, false, nil, "bearer-key-unknown", "bearer-key-unknown", 1, ""},
	} {
		for _, opt := range []bool{true, false} {
			t.Run(c.name+map[bool]string{true: " / on", false: " / off"}[opt], func(t *testing.T) {
				var f *resolveFixture
				var row []any
				db := detailOAuthDB(nil, c.block, c.blockErr)
				db.Routes[0].Rows = func([]any) (*testkit.Rows, error) {
					if row == nil {
						return testkit.NewRows(keyColumns), nil
					}
					return testkit.NewRows(keyColumns, row), nil
				}
				var blockArgs []any
				inner := db.Routes[1].Rows
				db.Routes[1].Rows = func(args []any) (*testkit.Rows, error) {
					blockArgs = args
					return inner(args)
				}
				f, _, _ = newFillFixture(t, db)
				if c.row != nil {
					row = c.row(f)
				}
				r := restRequest("/api/v1/models/1", authz("Bearer k-cold"))
				err := f.r.DetailCredentialWith(r.Context(), r, DetailOptions{OAuthKey: opt})
				want, calls := c.off, 1
				if opt {
					want, calls = c.on, c.calls
				}
				if got := fallback.Reason(err); got != want || (err != nil && got == "") {
					t.Fatalf("DetailCredentialWith = %v (%q), want %q", err, got, want)
				}
				if len(db.Calls) != calls {
					t.Fatalf("primary reads %d (%v), want %d", len(db.Calls), db.Calls, calls)
				}
				wantBlock := opt && c.clientID != ""
				if wantBlock != (blockArgs != nil) || (wantBlock && (len(blockArgs) != 1 || blockArgs[0] != c.clientID)) {
					t.Fatalf("AppBlock read args %v, want [%q] (read %v)", blockArgs, c.clientID, wantBlock)
				}
				if wantBlock && db.Calls[1] != `SELECT 1 FROM "app_blocks" WHERE "app_id" = $1 LIMIT 1` {
					t.Fatalf("AppBlock read %q", db.Calls[1])
				}
				// An OAuth key is never cached, whatever the answer.
				if f.cache.Has(principalKey("k-cold")) {
					t.Fatal("an uncacheable row was written to the principal cache")
				}
			})
		}
	}
}

// Without a primary (no FEED_GO_BEARER_KEY_MISS_FILL) the option reads nothing: the miss, as before.
func TestDetailCredentialOAuthKeyNeedsTheFill(t *testing.T) {
	f, _ := restFixture(t)
	r := restRequest("/api/v1/models/1", authz("Bearer k-cold"))
	if got := fallback.Reason(f.r.DetailCredentialWith(context.Background(), r, DetailOptions{OAuthKey: true})); got != "bearer-key-cache-miss" {
		t.Fatalf("no primary: %q, want bearer-key-cache-miss", got)
	}
	// A cached entry the app would never write (a clientId) is still `bearer-key-uncacheable`.
	r = restRequest("/api/v1/models/1", authz("Bearer k-oauth"))
	if got := fallback.Reason(f.r.DetailCredentialWith(context.Background(), r, DetailOptions{OAuthKey: true})); got != "bearer-key-uncacheable" {
		t.Fatalf("a cached OAuth entry: %q, want bearer-key-uncacheable", got)
	}
}
