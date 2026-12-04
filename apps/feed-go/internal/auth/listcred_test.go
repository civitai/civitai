package auth

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ListHeaderBearer is readRequestBearerToken's header arm (src/server/auth/request-bearer-token.ts):
// `if (req.headers.authorization) return req.headers.authorization.split(' ')[1]`, which resolveSession
// takes as the bearer (and then never reads a cookie) exactly when it is a non-empty string. The empty
// header falls through to the `?token=`, which may be the webhook token (no bearer: the cookies are
// read), so it is false whatever the query holds.
func TestListHeaderBearer(t *testing.T) {
	cases := []struct {
		name   string
		target string
		lines  []string
		want   bool
	}{
		{"Bearer and a key", "/api/v1/models", []string{"Bearer k-read"}, true},
		{"another scheme and a token part", "/api/v1/models", []string{"Basic eDp5"}, true},
		{"a lowercase scheme", "/api/v1/models", []string{"bearer k-read"}, true},
		{"a token part, then more parts", "/api/v1/models", []string{"Bearer k-read extra"}, true},
		{"a header token beside a ?token=", "/api/v1/models?token=other", []string{"Bearer k-read"}, true},
		{"a malformed token part is still a token", "/api/v1/models", []string{"Bearer k-r\xe9ad"}, true},
		{"no header", "/api/v1/models", nil, false},
		{"no header, a ?token=", "/api/v1/models?token=k-read", nil, false},
		{"an empty header, a ?token=", "/api/v1/models?token=k-read", []string{""}, false},
		{"the scheme alone", "/api/v1/models", []string{"Bearer"}, false},
		{"the scheme and a space", "/api/v1/models", []string{"Bearer "}, false},
		{"two spaces before the key", "/api/v1/models", []string{"Bearer  k-read"}, false},
		{"a tab, not a space", "/api/v1/models", []string{"Bearer\tk-read"}, false},
		{"two header lines", "/api/v1/models", []string{"Bearer k-read", "Bearer k-full"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := restRequest(tc.target)
			for _, v := range tc.lines {
				req.Header.Add("Authorization", v)
			}
			if got := ListHeaderBearer(req); got != tc.want {
				t.Fatalf("ListHeaderBearer = %v, want %v", got, tc.want)
			}
		})
	}
}

// ListCredential is MixedAuthEndpoint's reading of a `GET /api/v1/models` credential
// (readRequestBearerToken, then getSessionFromBearerToken) followed by searchViewer: nil (the
// signed-out body) for every key the principal cache holds with no write due that is not a full-scope
// personal key; every other shape hands back with its own reason. Each case pins the class, the
// reason and the number of principal-cache reads (0 = decided without a lookup, as Node decides it).
func TestListCredential(t *testing.T) {
	f, reads := restFixture(t)
	f.principal(t, "k-system-user", f.apiKeyRow(-1, func(row map[string]any) {
		row["tokenScope"], row["tokenScopeWide"] = ScopeReadOnly, ScopeReadOnly
	}))
	f.principal(t, "k-revoked", map[string]any{"revoked": true})
	f.principal(t, "k-runner", f.apiKeyRow(58, func(row map[string]any) {
		row["tokenScope"], row["tokenScopeWide"] = ScopeRunnerOnly|ScopeReadOnly, ScopeRunnerOnly|ScopeReadOnly
	}))
	f.principal(t, "k-delegate", f.apiKeyRow(59, func(row map[string]any) {
		row["tokenScope"], row["tokenScopeWide"] = ScopeDelegateOnly|1, ScopeDelegateOnly|1
	}))
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name    string
		target  string
		headers [][2]string
		class   string
		reason  string // "" = the signed-out body
		reads   int32
	}{
		// The header, read as `header.split(' ')[1]`.
		{"a ReadOnly key", list, [][2]string{authz("Bearer k-read")}, ListKeyScoped, "", 1},
		{"a key short of MODEL_VIEW_SCOPE (MediaRead only)", list, [][2]string{authz("Bearer k-images")}, ListKeyScoped, "", 1},
		{"a moderator's ReadOnly key: decided from the key alone (the user is not read)", list, [][2]string{authz("Bearer k-mod")}, ListKeyScoped, "", 1},
		{"a full-scope System key: not isFullScopeUserKey", list, [][2]string{authz("Bearer k-system")}, ListKeyScoped, "", 1},
		{"a client-credentials key: no session", list, [][2]string{authz("Bearer k-cc")}, ListKeyScoped, "", 1},
		{"a runner key: no session", list, [][2]string{authz("Bearer k-runner")}, ListKeyScoped, "", 1},
		{"a delegate key: no session", list, [][2]string{authz("Bearer k-delegate")}, ListKeyScoped, "", 1},
		{"any scheme: the second part is the token", list, [][2]string{authz("Token k-read")}, ListKeyScoped, "", 1},
		{"a full-scope personal key: searched as its user", list, [][2]string{authz("Bearer k-full")}, ListKeyFull, "v1-models-key-full", 1},
		{"a banned user's full key: handed back as full", list, [][2]string{authz("Bearer k-banned")}, ListKeyFull, "v1-models-key-full", 1},
		{"an unknown key: Node reads the primary", list, [][2]string{authz("Bearer k-unknown")}, ListKeyMiss, "bearer-key-cache-miss", 1},
		{"a Basic value is a token too, and unknown", list, [][2]string{authz("Basic eDp5")}, ListKeyMiss, "bearer-key-cache-miss", 1},
		{"a block JWT shape: an unknown key on the list", list, [][2]string{authz("Bearer a.b.c")}, ListKeyMiss, "bearer-key-cache-miss", 1},
		{"a lastUsedAt write due", list, [][2]string{authz("Bearer k-due")}, ListKeyOther, "bearer-last-used", 1},
		{"a revocation tombstone", list, [][2]string{authz("Bearer k-revoked")}, ListKeyOther, "bearer-key-revoked", 1},
		{"an OAuth client's entry", list, [][2]string{authz("Bearer k-oauth")}, ListKeyOther, "bearer-key-uncacheable", 1},
		{"the system user's key (id -1, the one user withholdsModerator keeps moderator rights for): the moderator guard", list, [][2]string{authz("Bearer k-system-user")}, ListKeyOther, "bearer-key-cache-shape", 1},
		{"a provider token", list, [][2]string{authz("Bearer github:x")}, ListKeyOther, "v1-models-key-provider", 0},
		{"the orchestrator service token", list, [][2]string{authz("Bearer orch-service-token")}, ListKeyOther, "v1-models-key-service", 0},
		{"the scheme alone: no token", list, [][2]string{authz("Bearer")}, ListKeyOther, "v1-models-key-none", 0},
		{"two spaces: an empty second part", list, [][2]string{authz("Bearer  k-read")}, ListKeyOther, "v1-models-key-none", 0},
		{"a header without a token: the query is not read", list + "&token=k-read", [][2]string{authz("Bearer")}, ListKeyOther, "v1-models-key-none", 0},
		{"the header wins over the query", list + "&token=k-full", [][2]string{authz("Bearer k-read")}, ListKeyScoped, "", 1},
		{"two Authorization lines", list, [][2]string{authz("Bearer k-read"), authz("Basic x")}, ListKeyOther, "bearer-multiple-headers", 0},
		{"a latin-1 byte", list, [][2]string{authz("Bearer k-r\xe9ad")}, ListKeyOther, "bearer-malformed", 0},
		{"a tab inside the token", list, [][2]string{authz("Bearer k-re\tad")}, ListKeyOther, "bearer-malformed", 0},
		// The query, read as URLSearchParams.get('token'): the first value, decoded.
		{"?token= a ReadOnly key", list + "&token=k-read", nil, ListKeyScoped, "", 1},
		{"?token= escaped", list + "&token=k%2Dread", nil, ListKeyScoped, "", 1},
		{"?token= the first of two", list + "&token=k-read&token=k-full", nil, ListKeyScoped, "", 1},
		{"?token= a full key", list + "&token=k-full", nil, ListKeyFull, "v1-models-key-full", 1},
		{"?token= unknown (or the webhook token)", list + "&token=k-unknown", nil, ListKeyMiss, "bearer-key-cache-miss", 1},
		{"?token= an empty first value", list + "&token=&token=k-read", nil, ListKeyOther, "v1-models-key-none", 0},
		{"?token= a provider token", list + "&token=github%3Ax", nil, ListKeyOther, "v1-models-key-provider", 0},
		{"?token= with a space", list + "&token=k+read", nil, ListKeyOther, "bearer-malformed", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reads.Store(0)
			r := restRequest(tc.target, tc.headers...)
			class, err := f.r.ListCredential(r.Context(), r)
			got := fallback.Reason(err)
			if got != tc.reason || (err != nil && got == "") {
				t.Fatalf("ListCredential = %v (%q), want %q", err, got, tc.reason)
			}
			if class != tc.class {
				t.Fatalf("class %q, want %q", class, tc.class)
			}
			if n := reads.Load(); n != tc.reads {
				t.Fatalf("principal reads = %d, want %d", n, tc.reads)
			}
			// What is logged of a fallback is its error text: never a key, or a key's hash.
			if err != nil {
				for _, key := range []string{"k-read", "k-full", "k-unknown", "k-due", "github:x", "orch-service-token", "eDp5", nodeHash("k-full"), nodeHash("k-unknown")} {
					if strings.Contains(err.Error(), key) {
						t.Fatalf("the fallback text %q carries %q", err.Error(), key)
					}
				}
			}
		})
	}

	// An empty Authorization line is no header to Node (`req.headers.authorization` is falsy): the
	// query token is read.
	r := restRequest(list + "&token=k-read")
	r.Header["Authorization"] = []string{""}
	if class, err := f.r.ListCredential(r.Context(), r); err != nil || class != ListKeyScoped {
		t.Fatalf("empty header, ?token=k-read: %q %v, want scoped, nil", class, err)
	}

	// Keys off, a redacted sample, no secret: the old fallback, nothing read.
	reads.Store(0)
	off, _ := restFixture(t)
	off.r.APIKeys = nil
	req := restRequest(list, authz("Bearer k-read"))
	if class, err := off.r.ListCredential(req.Context(), req); fallback.Reason(err) != "bearer-token" || class != ListKeyOther {
		t.Fatalf("keys off: %q %v, want other, bearer-token", class, err)
	}
	if class, err := (*Resolver)(nil).ListCredential(req.Context(), req); fallback.Reason(err) != "bearer-token" || class != ListKeyOther {
		t.Fatalf("no resolver: %q %v, want other, bearer-token", class, err)
	}
	ctx := WithRedactedCredentials(context.Background())
	if _, err := f.r.ListCredential(ctx, req.WithContext(ctx)); fallback.Reason(err) != "bearer-token" {
		t.Fatalf("a redacted sample: %v, want bearer-token", err)
	}
	unset, _ := restFixture(t)
	unset.r.APIKeys.Secret = " "
	if _, err := unset.r.ListCredential(req.Context(), req); fallback.Reason(err) != "bearer-unconfigured" {
		t.Fatalf("no secret: %v, want bearer-unconfigured", err)
	}
	if n := reads.Load(); n != 0 {
		t.Fatalf("principal reads = %d, want 0", n)
	}
}

// The classes and the own-list keys are literal contracts: the counter's label values, and the
// query keys searchViewer reads the key's user for (`hidden`, `followed`, `favorites`).
func TestListCredentialContracts(t *testing.T) {
	if want := []string{"full", "scoped", "miss", "other", "full-viewer", "full-no-session", "uncacheable"}; !slices.Equal(ListKeyClasses, want) {
		t.Fatalf("ListKeyClasses = %v, want %v", ListKeyClasses, want)
	}
	if want := []string{"favorites", "hidden", "followed"}; !slices.Equal(ListOwnListKeys, want) {
		t.Fatalf("ListOwnListKeys = %v, want %v", ListOwnListKeys, want)
	}
}

// ListCredentialViewer (FEED_GO_V1_MODELS_SERVE_SIGNED_IN) reads a full-scope personal key's user as
// getBearerTokenUser does instead of handing the key back: a user (full-viewer, the user; the route
// decides on a moderator), a key standing for no session (full-no-session: a banned user's), a user not
// read here (full, its own reason). The principal is read exactly once per request either way. The
// first row is red on origin/main by construction (the method does not exist there); on the old
// reading every full-key row was `v1-models-key-full`.
func TestListCredentialViewer(t *testing.T) {
	f, reads := restFixture(t)
	f.principal(t, "k-full-mod", f.apiKeyRow(54, nil))       // user 54 is a moderator
	f.principal(t, "k-full-nosession", f.apiKeyRow(70, nil)) // no session entry for user 70
	f.session(t, 71, map[string]any{"id": 71, "username": "prefs-h", "filePreferences": map[string]any{"format": "PickleTensor", "fp": "fp32"}})
	f.principal(t, "k-full-prefs", f.apiKeyRow(71, nil))
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name     string
		target   string
		headers  [][2]string
		class    string
		reason   string // "" = no fallback
		userID   int    // 0 = no user
		username string
		mod      bool
	}{
		{"a full-scope personal key: its user", list, [][2]string{authz("Bearer k-full")}, ListKeyFullViewer, "", 51, "full-a", false},
		{"?token= a full key: its user", list + "&token=k-full", nil, ListKeyFullViewer, "", 51, "full-a", false},
		{"a moderator's full key: the user, moderator kept (the route hands it back)", list, [][2]string{authz("Bearer k-full-mod")}, ListKeyFullViewer, "", 54, "mod-d", true},
		{"a banned user's full key: no session, answered signed out", list, [][2]string{authz("Bearer k-banned")}, ListKeyFullNoSession, "", 0, "", false},
		{"a full key whose user the session cache does not hold", list, [][2]string{authz("Bearer k-full-nosession")}, ListKeyFull, "session-cache-miss", 0, "", false},
		{"a ReadOnly key: unchanged", list, [][2]string{authz("Bearer k-read")}, ListKeyScoped, "", 0, "", false},
		{"a moderator's ReadOnly key: unchanged, the user not read", list, [][2]string{authz("Bearer k-mod")}, ListKeyScoped, "", 0, "", false},
		{"a full-scope System key: unchanged", list, [][2]string{authz("Bearer k-system")}, ListKeyScoped, "", 0, "", false},
		{"a full key with a lastUsedAt write due: unchanged", list, [][2]string{authz("Bearer k-due")}, ListKeyOther, "bearer-last-used", 0, "", false},
		{"an unknown key: unchanged", list, [][2]string{authz("Bearer k-unknown")}, ListKeyMiss, "bearer-key-cache-miss", 0, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reads.Store(0)
			r := restRequest(tc.target, tc.headers...)
			class, u, err := f.r.ListCredentialViewer(r.Context(), r)
			if got := fallback.Reason(err); got != tc.reason || (err != nil && got == "") {
				t.Fatalf("ListCredentialViewer = %v (%q), want %q", err, got, tc.reason)
			}
			if class != tc.class {
				t.Fatalf("class %q, want %q", class, tc.class)
			}
			if n := reads.Load(); n != 1 {
				t.Fatalf("principal reads = %d, want exactly 1", n)
			}
			switch {
			case tc.userID == 0 && u != nil:
				t.Fatalf("user %d, want none", u.ID)
			case tc.userID != 0 && (u == nil || u.ID != tc.userID || u.Username != tc.username || u.IsModerator != tc.mod || !u.APIKey):
				t.Fatalf("user %+v, want id %d %q moderator=%v from the key", u, tc.userID, tc.username, tc.mod)
			}
		})
	}

	// The key's user carries its session entry's file preferences, as the session cookie's user does.
	r := restRequest(list, authz("Bearer k-full-prefs"))
	_, u, err := f.r.ListCredentialViewer(r.Context(), r)
	if err != nil || u == nil {
		t.Fatalf("k-full-prefs: %v %v, want the user", u, err)
	}
	prefs, present := u.FilePreferences()
	m, isMap := prefs.(map[string]any)
	if !present || !isMap || m["format"] != "PickleTensor" || m["fp"] != "fp32" || len(m) != 2 {
		t.Fatalf("FilePreferences() = %v %v, want the entry's {format: PickleTensor, fp: fp32}", prefs, present)
	}
	r = restRequest(list, authz("Bearer k-full"))
	if _, u, _ := f.r.ListCredentialViewer(r.Context(), r); u == nil {
		t.Fatal("k-full: no user")
	} else if v, present := u.FilePreferences(); present || v != nil {
		t.Fatalf("an entry without filePreferences: %v %v, want absent", v, present)
	}
}

// Every key ListCredential decides without reading a user is decided identically by
// ListCredentialViewer, with the same principal reads (so the same lastUsedAt behaviour: the read is
// the one place it is decided). Only a full-scope personal key differs. A seam guard over the two
// entry points sharing listPrincipal.
func TestListCredentialViewerMatchesListCredential(t *testing.T) {
	f, reads := restFixture(t)
	const list = "/api/v1/models?limit=2"
	for _, tc := range []struct {
		target  string
		headers [][2]string
	}{
		{list, [][2]string{authz("Bearer k-read")}},
		{list, [][2]string{authz("Bearer k-images")}},
		{list, [][2]string{authz("Bearer k-mod")}},
		{list, [][2]string{authz("Bearer k-system")}},
		{list, [][2]string{authz("Bearer k-cc")}},
		{list, [][2]string{authz("Bearer k-due")}},
		{list, [][2]string{authz("Bearer k-unknown")}},
		{list, [][2]string{authz("Bearer k-oauth")}},
		{list, [][2]string{authz("Bearer github:x")}},
		{list, [][2]string{authz("Bearer orch-service-token")}},
		{list, [][2]string{authz("Bearer")}},
		{list, [][2]string{authz("Bearer k-read"), authz("Basic x")}},
		{list + "&token=k-read", nil},
		{list + "&token=&token=k-read", nil},
	} {
		reads.Store(0)
		r := restRequest(tc.target, tc.headers...)
		oldClass, oldErr := f.r.ListCredential(r.Context(), r)
		oldReads := reads.Load()
		reads.Store(0)
		newClass, u, newErr := f.r.ListCredentialViewer(r.Context(), r)
		if newClass != oldClass || fallback.Reason(newErr) != fallback.Reason(oldErr) || (newErr == nil) != (oldErr == nil) || u != nil || reads.Load() != oldReads {
			t.Errorf("%s %v: viewer %q %v user=%v reads=%d, ListCredential %q %v reads=%d", tc.target, tc.headers, newClass, newErr, u, reads.Load(), oldClass, oldErr, oldReads)
		}
	}
}
