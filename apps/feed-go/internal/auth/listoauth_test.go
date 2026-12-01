package auth

import (
	"slices"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_V1_MODELS_SERVE_OAUTH_KEY (ListOptions.Uncacheable): a key whose ApiKey row exists but which
// the app never caches (isCacheableApiKey false: an OAuth client's key, an `Access` token) is read from
// the primary, as getSessionFromBearerToken reads it on every request, cached nowhere, and decided as
// the list decides a scoped key: Node's searchViewer gives a non-full credential no viewer, so the body
// is the signed-out one (class uncacheable, nil). Expiry, the due lastUsedAt write and the system user
// are decided exactly as for a cached entry. Option off: today's `bearer-key-uncacheable`.

// oauthRow is an ApiKey row as sqlAPIKeyByHash returns it (keyColumns' order).
func oauthRow(id, userID int, scope int64, lastUsed, clientID any, typ string, expires any) []any {
	return []any{id, userID, scope, nil, lastUsed, nil, clientID, typ, expires}
}

func TestListCredentialUncacheableKey(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	for _, c := range []struct {
		name     string
		row      func(f *resolveFixture) []any // nil: no row
		opts     ListOptions
		class    string
		reason   string // "" = the signed-out body
		computed int    // primary reads counted computed
	}{
		{"an OAuth access token (ReadOnly): signed out",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", f.now.Add(time.Hour))
			}, ListOptions{Uncacheable: true}, ListKeyUncacheable, "", 1},
		{"a full-scope User key issued to an OAuth client: never the user (an oauth subject)",
			func(f *resolveFixture) []any {
				return oauthRow(82, 42, ScopeFull, f.now.Add(-10*time.Minute), "client-1", "User", nil)
			}, ListOptions{Uncacheable: true}, ListKeyUncacheable, "", 1},
		{"the same with FEED_GO_V1_MODELS_SERVE_SIGNED_IN: still signed out, no user read",
			func(f *resolveFixture) []any {
				return oauthRow(82, 42, ScopeFull, f.now.Add(-10*time.Minute), "client-1", "User", nil)
			}, ListOptions{Uncacheable: true, SignedIn: true}, ListKeyUncacheable, "", 1},
		{"a full-scope Access token with no client: no User key, signed out",
			func(f *resolveFixture) []any {
				return oauthRow(83, 42, ScopeFull, f.now.Add(-10*time.Minute), nil, "Access", nil)
			}, ListOptions{Uncacheable: true}, ListKeyUncacheable, "", 1},
		{"an OAuth client-credentials token: no session, signed out",
			func(f *resolveFixture) []any {
				return oauthRow(84, 45, ScopeClientCredentialsOnly, nil, "client-1", "Access", nil)
			}, ListOptions{Uncacheable: true}, ListKeyUncacheable, "", 1},
		{"a due lastUsedAt write (null) without the writer: handed back",
			func(f *resolveFixture) []any {
				return oauthRow(85, 45, ScopeReadOnly, nil, "client-1", "Access", nil)
			}, ListOptions{Uncacheable: true}, ListKeyOther, "bearer-last-used", 1},
		{"expiring within the clock margin: handed back",
			func(f *resolveFixture) []any {
				return oauthRow(86, 45, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", f.now.Add(2*time.Second))
			}, ListOptions{Uncacheable: true}, ListKeyOther, "bearer-key-expiry", 1},
		{"the system user's OAuth key (id -1): the moderator guard",
			func(f *resolveFixture) []any {
				return oauthRow(87, -1, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", nil)
			}, ListOptions{Uncacheable: true}, ListKeyOther, "bearer-key-cache-shape", 1},
		{"no row: unchanged",
			nil, ListOptions{Uncacheable: true}, ListKeyMiss, "bearer-key-unknown", 1},
		{"a cacheable full key: unchanged by the option",
			func(f *resolveFixture) []any {
				return oauthRow(88, 45, ScopeFull, f.now.Add(-10*time.Minute), nil, "User", nil)
			}, ListOptions{Uncacheable: true}, ListKeyFull, "v1-models-key-full", 1},
		{"option off: an OAuth access token is today's hand-back",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", f.now.Add(time.Hour))
			}, ListOptions{}, ListKeyOther, "bearer-key-uncacheable", 1},
		{"option off, signed-in on: today's hand-back",
			func(f *resolveFixture) []any {
				return oauthRow(82, 42, ScopeFull, f.now.Add(-10*time.Minute), "client-1", "User", nil)
			}, ListOptions{SignedIn: true}, ListKeyOther, "bearer-key-uncacheable", 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			var f *resolveFixture
			db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
				if c.row == nil {
					return testkit.NewRows(keyColumns), nil
				}
				return testkit.NewRows(keyColumns, c.row(f)), nil
			}}}}
			var miss, writes *fillCounts
			f, miss, writes = newFillFixture(t, db)
			r := restRequest(list, authz("Bearer k-cold"))
			class, u, err := f.r.ListCredentialWith(r.Context(), r, c.opts)
			if got := fallback.Reason(err); got != c.reason || (err != nil && got == "") {
				t.Fatalf("ListCredentialWith = %v (%q), want %q", err, got, c.reason)
			}
			if class != c.class {
				t.Fatalf("class %q, want %q", class, c.class)
			}
			if u != nil {
				t.Fatalf("user %d, want none", u.ID)
			}
			if len(db.Calls) != 1 || miss.get("api-key-principal/computed") != c.computed {
				t.Fatalf("primary reads %d (computed %d), want 1 (%d)", len(db.Calls), miss.get("api-key-principal/computed"), c.computed)
			}
			// cacheApiKey writes only a cacheable row: an OAuth key is never written, either way.
			wantWritten := c.class == ListKeyFull
			if got := f.cache.Has(principalKey("k-cold")); got != wantWritten {
				t.Fatalf("entry written %v, want %v", got, wantWritten)
			}
			if !wantWritten && writes.get("api-key-principal/written") != 0 {
				t.Fatalf("writes %v, want none", writes.n)
			}
		})
	}
}

// With FEED_GO_BEARER_LAST_USED_WRITE an OAuth key whose lastUsedAt is due is answered and its write
// made, exactly as getSessionFromBearerToken makes it (claimLastUsedWrite on the row's id, then the
// update): the claim key and the statement are literal.
func TestListCredentialUncacheableKeyMakesTheDueWrite(t *testing.T) {
	w := &fakeWriter{}
	f, counts, mu := newLastUsedFixture(t, w)
	f.now = time.Date(2026, 11, 30, 13, 0, 0, 456_789_000, time.UTC)
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(keyColumns, []any{7, 45, ScopeReadOnly, nil, nil, nil, "client-1", "Access", nil}), nil
	}}}}
	f.r.APIKeys.Primary = db
	r := restRequest("/api/v1/models?limit=2", authz("Bearer k-cold"))
	class, _, err := f.r.ListCredentialWith(r.Context(), r, ListOptions{Uncacheable: true})
	if err != nil || class != ListKeyUncacheable {
		t.Fatalf("ListCredentialWith = %q %v, want uncacheable, nil", class, err)
	}
	f.r.APIKeys.WaitLastUsed()
	if !f.cache.Has(claimKey) {
		t.Fatalf("claim %q not taken", claimKey)
	}
	if w.n() != 1 || w.calls[0][0] != `UPDATE "ApiKey" SET "lastUsedAt" = $1 WHERE "id" = $2` || w.calls[0][2] != 7 {
		t.Fatalf("writes %v, want one update of id 7", w.calls)
	}
	mu.Lock()
	defer mu.Unlock()
	if counts[LastUsedWritten] != 1 {
		t.Fatalf("counts %v, want one written", counts)
	}
	if f.cache.Has(principalKey("k-cold")) {
		t.Fatal("the OAuth key's row was cached")
	}
}

// The option is the public list's alone: the same OAuth key read with it on is still
// `bearer-key-uncacheable` on every other reader of the principal (the tRPC resolver, `[id]`'s
// withBlockScope reading, whose OAuth token is a block claim, and the images route), and nothing a list
// read did is left for them to find (no entry written). A seam guard over readPrincipal's callers.
func TestUncacheableKeyStaysHandedBackOffTheList(t *testing.T) {
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		return testkit.NewRows(keyColumns, []any{81, 45, ScopeFull, nil, time.Now().Add(-10 * time.Minute), nil, "client-1", "User", nil}), nil
	}}}}
	f, _, _ := newFillFixture(t, db)
	list := restRequest("/api/v1/models?limit=2", authz("Bearer k-cold"))
	if class, _, err := f.r.ListCredentialWith(list.Context(), list, ListOptions{Uncacheable: true, SignedIn: true}); err != nil || class != ListKeyUncacheable {
		t.Fatalf("the list: %q %v, want uncacheable, nil", class, err)
	}
	reasons := map[string]string{}
	req := request(map[string]string{"Authorization": "Bearer k-cold"}, "/x")
	_, err := f.r.Resolve(req.Context(), req)
	reasons["resolve"] = fallback.Reason(err)
	detail := restRequest("/api/v1/models/1", authz("Bearer k-cold"))
	reasons["detail"] = fallback.Reason(f.r.DetailCredential(detail.Context(), detail))
	images := restRequest("/api/v1/images", authz("Bearer k-cold"))
	_, err = f.r.ImagesCredential(images.Context(), images)
	reasons["images"] = fallback.Reason(err)
	for _, k := range []string{"resolve", "detail", "images"} {
		if reasons[k] != "bearer-key-uncacheable" {
			t.Errorf("%s: %q, want bearer-key-uncacheable", k, reasons[k])
		}
	}
	if len(db.Calls) != 4 {
		t.Fatalf("primary reads %d, want 4 (one per request: nothing cached)", len(db.Calls))
	}
}

// The class is a literal label value, seeded last.
func TestListKeyUncacheableClass(t *testing.T) {
	if ListKeyUncacheable != "uncacheable" || ListKeyClasses[len(ListKeyClasses)-1] != "uncacheable" || !slices.Contains(ListKeyClasses, "uncacheable") {
		t.Fatalf("ListKeyUncacheable = %q, classes %v", ListKeyUncacheable, ListKeyClasses)
	}
}
