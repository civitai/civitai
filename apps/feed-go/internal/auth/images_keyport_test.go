package auth

import (
	"net/http"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The images route's key ports (FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE: ImagesOptions.KeyScope;
// FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY: ImagesOptions.Uncacheable), read against getApiAuthSession on
// src/pages/api/v1/images/index.ts: applySessionScope({anyOf: [MediaRead, AIServicesRead]}) returns
// no session under REST_SCOPE_ENFORCE=enforce and the session as resolved under off and report
// (src/server/auth/session-scope.ts), and credentialViews gives any key but a full-scope personal one
// neither view (src/server/auth/full-user-credential.ts). Each "on" row is red on the pre-change
// code, which handed every one of these keys back (`v1-images-key-scope`, `bearer-key-uncacheable`).

type keyPortWant struct {
	id           int    // 0 = signed out
	reason       string // "" = answered
	shortOfScope bool
	uncacheable  bool
}

func checkKeyPort(t *testing.T, r *Resolver, req *http.Request, opts ImagesOptions, want keyPortWant) {
	t.Helper()
	kv, _, err := r.ImagesCredentialWith(req.Context(), req, opts)
	reason := fallback.Reason(err)
	if err != nil && reason == "" {
		t.Fatalf("non-fallback error %v", err)
	}
	if reason != want.reason {
		t.Fatalf("fallback %q, want %q", reason, want.reason)
	}
	id := 0
	if kv.User != nil {
		id = kv.User.ID
	}
	if id != want.id || kv.Full {
		t.Fatalf("user %d full %v, want %d false (0 = signed out)", id, kv.Full, want.id)
	}
	if err != nil && kv.User != nil {
		t.Fatalf("a fallback carries a viewer: %+v", kv)
	}
	if kv.ShortOfScope != want.shortOfScope || kv.Uncacheable != want.uncacheable {
		t.Fatalf("marks short-of-scope %v uncacheable %v, want %v %v", kv.ShortOfScope, kv.Uncacheable, want.shortOfScope, want.uncacheable)
	}
	// No key here is a full-scope personal key: applySessionScope withholds a moderator's flag from each.
	checkViewerModerator(t, kv.User, false)
}

func TestImagesKeyScopeUnderRestScopeEnforce(t *testing.T) {
	f := newBearerFixture(t)
	f.session(t, 42, map[string]any{"id": 42, "username": "mod-a", "isModerator": true})
	f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
	f.session(t, 46, map[string]any{"id": 46, "username": "banned-d", "bannedAt": time.Date(2024, 1, 2, 0, 0, 0, 0, time.UTC)})
	row := f.apiKeyRow
	scope := func(n int64) func(map[string]any) {
		return func(m map[string]any) { m["tokenScope"], m["tokenScopeWide"] = n, n }
	}
	f.principal(t, "k-user-read", row(45, scope(1)))        // UserRead alone: short of the route's scope
	f.principal(t, "k-user-read-mod", row(42, scope(1)))    // the same, a moderator's
	f.principal(t, "k-user-read-banned", row(46, scope(1))) // the same, a banned user's
	f.principal(t, "k-media-read", row(45, scope(32)))
	f.principal(t, "k-full", row(45, nil))
	B := func(k string) *http.Request {
		return request(map[string]string{"Authorization": "Bearer " + k}, "/api/v1/images")
	}
	for _, c := range []struct {
		name, key, mode string
		want            keyPortWant
	}{
		// Off (the pre-change behaviour, byte for byte).
		{"switch off: handed back", "k-user-read", "", keyPortWant{reason: "v1-images-key-scope", shortOfScope: true}},
		{"switch off, a moderator: handed back", "k-user-read-mod", "", keyPortWant{reason: "v1-images-key-scope", shortOfScope: true}},
		// enforce: no session, whoever the user.
		{"enforce: signed out", "k-user-read", "enforce", keyPortWant{shortOfScope: true}},
		{"enforce, a moderator: signed out", "k-user-read-mod", "enforce", keyPortWant{shortOfScope: true}},
		{"enforce, a banned user: signed out", "k-user-read-banned", "enforce", keyPortWant{shortOfScope: true}},
		// off and report: the session as resolved, its user with neither view.
		{"off: the key's user", "k-user-read", "off", keyPortWant{id: 45, shortOfScope: true}},
		{"report: the key's user", "k-user-read", "report", keyPortWant{id: 45, shortOfScope: true}},
		{"report, a moderator: its user, the moderator flag withheld", "k-user-read-mod", "report", keyPortWant{id: 42, shortOfScope: true}},
		{"off, a moderator: its user, the moderator flag withheld", "k-user-read-mod", "off", keyPortWant{id: 42, shortOfScope: true}},
		{"report, a banned user: signed out", "k-user-read-banned", "report", keyPortWant{shortOfScope: true}},
		// Keys that hold the scope are not this port's, whatever the mode.
		{"enforce, a MediaRead key: its user as before", "k-media-read", "enforce", keyPortWant{id: 45}},
	} {
		t.Run(c.name, func(t *testing.T) {
			checkKeyPort(t, f.r, B(c.key), ImagesOptions{KeyScope: c.mode}, c.want)
		})
	}
	// A full-scope personal key is never short of the scope: Full, unmarked.
	kv, _, err := f.r.ImagesCredentialWith(B("k-full").Context(), B("k-full"), ImagesOptions{KeyScope: "enforce"})
	if err != nil || kv.User == nil || kv.User.ID != 45 || !kv.Full || kv.ShortOfScope {
		t.Fatalf("full key under enforce: %+v %v, want user 45 Full unmarked", kv, err)
	}
}

// FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY: a key whose ApiKey row the app never caches is read from the
// primary (getSessionFromBearerToken's findFirst, on every request) and decided as any key that is not
// a full-scope personal key: its user, neither view, held to the route's scope.
func TestImagesUncacheableKey(t *testing.T) {
	for _, c := range []struct {
		name string
		row  func(f *resolveFixture) []any
		opts ImagesOptions
		want keyPortWant
	}{
		{"an OAuth access token (ReadOnly, holds MediaRead): its user",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", f.now.Add(time.Hour))
			}, ImagesOptions{Uncacheable: true}, keyPortWant{id: 45, uncacheable: true}},
		{"a full-scope User key issued to an OAuth client: its user, never Full",
			func(f *resolveFixture) []any {
				return oauthRow(82, 45, ScopeFull, f.now.Add(-10*time.Minute), "client-1", "User", nil)
			}, ImagesOptions{Uncacheable: true}, keyPortWant{id: 45, uncacheable: true}},
		{"a moderator's OAuth token: its user, the moderator flag withheld",
			func(f *resolveFixture) []any {
				return oauthRow(83, 42, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", nil)
			}, ImagesOptions{Uncacheable: true}, keyPortWant{id: 42, uncacheable: true}},
		{"an OAuth client-credentials token: signed out",
			func(f *resolveFixture) []any {
				return oauthRow(84, 45, ScopeClientCredentialsOnly, nil, "client-1", "Access", nil)
			}, ImagesOptions{Uncacheable: true}, keyPortWant{uncacheable: true}},
		{"an OAuth token short of the scope, KeyScope off: handed back",
			func(f *resolveFixture) []any {
				return oauthRow(85, 45, 1, f.now.Add(-10*time.Minute), "client-1", "Access", nil)
			}, ImagesOptions{Uncacheable: true}, keyPortWant{reason: "v1-images-key-scope", shortOfScope: true, uncacheable: true}},
		{"an OAuth token short of the scope under enforce: signed out",
			func(f *resolveFixture) []any {
				return oauthRow(85, 45, 1, f.now.Add(-10*time.Minute), "client-1", "Access", nil)
			}, ImagesOptions{Uncacheable: true, KeyScope: "enforce"}, keyPortWant{shortOfScope: true, uncacheable: true}},
		{"a due lastUsedAt write (null) without the writer: handed back",
			func(f *resolveFixture) []any {
				return oauthRow(86, 45, ScopeReadOnly, nil, "client-1", "Access", nil)
			}, ImagesOptions{Uncacheable: true}, keyPortWant{reason: "bearer-last-used"}},
		{"option off: today's hand-back",
			func(f *resolveFixture) []any {
				return oauthRow(81, 45, ScopeReadOnly, f.now.Add(-10*time.Minute), "client-1", "Access", f.now.Add(time.Hour))
			}, ImagesOptions{}, keyPortWant{reason: "bearer-key-uncacheable"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var f *resolveFixture
			db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows(keyColumns, c.row(f)), nil
			}}}}
			f, _, _ = newFillFixture(t, db)
			checkKeyPort(t, f.r, restRequest("/api/v1/images", authz("Bearer k-cold")), c.opts, c.want)
			if len(db.Calls) != 1 {
				t.Fatalf("primary reads %d, want 1", len(db.Calls))
			}
			if f.cache.Has(principalKey("k-cold")) {
				t.Fatal("an uncacheable row was cached")
			}
		})
	}
}

// HeaderKeyNone is readRequestBearerToken's `header.split(' ')[1]` coming back empty on a truthy
// header: literal header values.
func TestHeaderKeyNone(t *testing.T) {
	for _, c := range []struct {
		values []string
		want   bool
	}{
		{[]string{"Bearer"}, true},
		{[]string{"Bearer "}, true},
		{[]string{"Token"}, true},
		{[]string{"Bearer  k-full"}, true}, // two spaces: the second part is empty
		{[]string{"Bearer k-full"}, false},
		{[]string{"Bearer\tk-full"}, true}, // a tab is no space: one part
		{[]string{""}, false},              // a falsy header: the `?token=` is read instead
		{nil, false},
		{[]string{"Bearer", "Bearer"}, false}, // several lines: bearer-multiple-headers
	} {
		r := request(nil, "/api/v1/images")
		for _, v := range c.values {
			r.Header.Add("Authorization", v)
		}
		if got := HeaderKeyNone(r); got != c.want {
			t.Errorf("Authorization %q: %v, want %v", c.values, got, c.want)
		}
	}
}
