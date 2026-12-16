package auth

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_SEARCH_SERVE_OAUTH_KEY (ResolveOptions.Uncacheable): getSessionFromBearerToken reads a key the
// principal cache never holds (an OAuth client's key, an `Access` token) from the primary on every
// request and stands it for its user (src/server/auth/bearer-token.ts); such a key is never
// isFullScopeUserKey (full-user-credential.ts), so Resolve hands it back as `bearer-scoped-key` carrying
// the key, marked Uncacheable, for the site-search route to decide under REST_SCOPE_ENFORCE. The user is
// the session user as the app reads it, a moderator's flag included (the route withholds it). A key
// that stands for no session (a client-credentials token) is signed out; a cacheable key is unchanged
// by the option; nothing is cached for an uncacheable row. Option off: today's
// `bearer-key-uncacheable`.
func TestResolveWithUncacheableKey(t *testing.T) {
	for _, c := range []struct {
		name      string
		row       func(f *resolveFixture) []any
		opts      ResolveOptions
		reason    string // the error's reason; "" = no error
		user      int    // the user returned (no error) or carried (bearer-scoped-key); 0 = none
		scope     int64  // the carried key's scope
		moderator bool   // the carried user's isModerator, as the session holds it
		written   bool   // the principal-cache entry written
	}{
		{"an OAuth access token (ReadOnly): its user, carried as an uncacheable key",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", f.now.Add(time.Hour))
			}, ResolveOptions{Uncacheable: true}, "bearer-scoped-key", 45, ScopeReadOnly, false, false},
		{"a moderator's full-scope User key issued to an OAuth client: carried, the flag as the session holds it",
			func(f *resolveFixture) []any {
				return oauthRow(82, 42, ScopeFull, f.now.Add(-10*time.Minute), "client-1", "User", nil)
			}, ResolveOptions{Uncacheable: true}, "bearer-scoped-key", 42, ScopeFull, true, false},
		{"a full-scope Access token with no client: no User key, carried",
			func(f *resolveFixture) []any {
				return oauthRow(83, 45, ScopeFull, f.now.Add(-10*time.Minute), nil, "Access", nil)
			}, ResolveOptions{Uncacheable: true}, "bearer-scoped-key", 45, ScopeFull, false, false},
		{"an OAuth client-credentials token: no session",
			func(f *resolveFixture) []any {
				return oauthRow(84, 45, ScopeClientCredentialsOnly, nil, "client-1", "Access", nil)
			}, ResolveOptions{Uncacheable: true}, "", 0, 0, false, false},
		{"a due lastUsedAt write (null) without the writer: handed back",
			func(f *resolveFixture) []any {
				return oauthRow(85, 45, ScopeReadOnly, nil, "client-1", "Access", nil)
			}, ResolveOptions{Uncacheable: true}, "bearer-last-used", 0, 0, false, false},
		{"a cacheable full key: unchanged by the option, its user",
			func(f *resolveFixture) []any {
				return oauthRow(88, 45, ScopeFull, f.now.Add(-10*time.Minute), nil, "User", nil)
			}, ResolveOptions{Uncacheable: true}, "", 45, 0, false, true},
		{"option off: an OAuth access token is today's hand-back",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", f.now.Add(time.Hour))
			}, ResolveOptions{}, "bearer-key-uncacheable", 0, 0, false, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			var f *resolveFixture
			db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows(keyColumns, c.row(f)), nil
			}}}}
			f, _, _ = newFillFixture(t, db)
			r := restRequest("/api/search/indexes/models_v9/search", authz("Bearer k-cold"))
			u, err := f.r.ResolveWith(r.Context(), r, c.opts)
			if got := fallback.Reason(err); got != c.reason || (err != nil && got == "") {
				t.Fatalf("ResolveWith = %v (%q), want %q", err, got, c.reason)
			}
			if len(db.Calls) != 1 {
				t.Fatalf("primary reads %d, want 1", len(db.Calls))
			}
			if got := f.cache.Has(principalKey("k-cold")); got != c.written {
				t.Fatalf("entry written %v, want %v", got, c.written)
			}
			k, carried := ScopedKeyOf(err)
			switch {
			case c.reason == "bearer-scoped-key":
				if u != nil || !carried || k.User == nil {
					t.Fatalf("user %v carried %v, want none returned and the key carried", u, carried)
				}
				if k.User.ID != c.user || k.Scope != c.scope || !k.Uncacheable || !k.User.APIKey || k.User.IsModerator != c.moderator {
					t.Fatalf("carried user %d scope %d uncacheable %v apiKey %v moderator %v, want %d %d true true %v",
						k.User.ID, k.Scope, k.Uncacheable, k.User.APIKey, k.User.IsModerator, c.user, c.scope, c.moderator)
				}
			case c.user != 0:
				if u == nil || u.ID != c.user || carried {
					t.Fatalf("user %v carried %v, want user %d", u, carried, c.user)
				}
			default:
				if u != nil || carried {
					t.Fatalf("user %v carried %v, want none", u, carried)
				}
			}
		})
	}
}

// A cached scoped key is no uncacheable one: the option leaves its hand-back's key unmarked, so the
// site-search route keeps handing it back.
func TestResolveWithUncacheableLeavesCachedScopedKeysUnmarked(t *testing.T) {
	f, _, _ := newFillFixture(t, keyRows(oauthRow(89, 45, ScopeReadOnly, time.Now().Add(-10*time.Minute), nil, "User", nil)...))
	r := restRequest("/api/search/indexes/models_v9/search", authz("Bearer k-cold"))
	_, err := f.r.ResolveWith(r.Context(), r, ResolveOptions{Uncacheable: true})
	k, ok := ScopedKeyOf(err)
	if fallback.Reason(err) != "bearer-scoped-key" || !ok || k.Uncacheable || k.User == nil || k.User.ID != 45 {
		t.Fatalf("ResolveWith = %v (key %+v, %v), want bearer-scoped-key for user 45, not marked uncacheable", err, k, ok)
	}
}
