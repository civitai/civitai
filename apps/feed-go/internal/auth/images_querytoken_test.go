package auth

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN (ImagesOptions.QueryToken): a `?token=` with no Authorization
// header on `GET /api/v1/images`, read as readRequestBearerToken reads it (the first `token` value,
// unless it is a webhook token, which this service does not hold). Every value below is a fake.

// checkImagesWith is checkImages for ImagesCredentialWith, with the class too.
func checkImagesWith(t *testing.T, r *Resolver, opts ImagesOptions, target string, headers [][2]string, want imagesWant, class string) {
	t.Helper()
	req := restRequest(target, headers...)
	kv, gotClass, err := r.ImagesCredentialWith(req.Context(), req, opts)
	reason := fallback.Reason(err)
	if err != nil && reason == "" {
		t.Fatalf("non-fallback error %v", err)
	}
	if reason != want.reason {
		t.Fatalf("fallback %q (%v), want %q", reason, err, want.reason)
	}
	if gotClass != class {
		t.Fatalf("class %q, want %q", gotClass, class)
	}
	id := 0
	if kv.User != nil {
		id = kv.User.ID
		if !kv.User.APIKey {
			t.Fatalf("user %d not marked as an API key's", id)
		}
	}
	if id != want.id || kv.Full != want.full {
		t.Fatalf("user %d full %v, want %d %v (0 = signed out)", id, kv.Full, want.id, want.full)
	}
	if err != nil && (kv.User != nil || kv.Full) {
		t.Fatalf("a fallback carries a viewer: %+v", kv)
	}
	checkViewerModerator(t, kv.User, want.mod)
	// What is logged of a fallback is its error text: never a key, or a key's hash.
	if err != nil {
		for _, key := range []string{"k-full", "k-read", "k-unknown", "github:x", "orch-service-token", nodeHash("k-full"), nodeHash("k-unknown")} {
			if strings.Contains(err.Error(), key) {
				t.Fatalf("the fallback text %q carries %q", err.Error(), key)
			}
		}
	}
}

// With the switch on, a `?token=` principal-cache hit is decided exactly as the same key in the
// Authorization header (TestImagesCredentialAsNodeReadsIt's rows), classed by the key; a miss, which
// may be a webhook token, hands back `v1-images-query-token-miss`; a provider or service token is
// signed out with no lookup; every shape this service cannot read as Node does hands back under its
// own reason. Each row pins the viewer, the reason, the class and the principal reads (0 = decided
// without a lookup). Every literal is the expected contract, not a value read off the code.
func TestImagesQueryTokenSwitchOn(t *testing.T) {
	f, reads := restFixture(t)
	on := ImagesOptions{QueryToken: true}
	const images = "/api/v1/images?limit=2"
	cookie := [2]string{"Cookie", "__Secure-civ-token=t"}
	cases := []struct {
		name    string
		target  string
		headers [][2]string
		want    imagesWant
		class   string
		reads   int32
	}{
		// Hits: the header key's answer.
		{"a full-scope personal key: its user, the session's views", images + "&token=k-full", nil, imagesWant{id: 51, full: true}, "full", 1},
		{"escaped: URLSearchParams decodes it", images + "&token=k%2Dfull", nil, imagesWant{id: 51, full: true}, "full", 1},
		{"an escaped key name", images + "&tok%65n=k-full", nil, imagesWant{id: 51, full: true}, "full", 1},
		{"a ReadOnly key: its user, neither view", images + "&token=k-read", nil, imagesWant{id: 52}, "scoped", 1},
		{"a MediaRead key: its user, neither view", images + "&token=k-images", nil, imagesWant{id: 53}, "scoped", 1},
		{"a full-scope System key: not a personal key", images + "&token=k-system", nil, imagesWant{id: 55}, "scoped", 1},
		{"a moderator's ReadOnly key: its user, the moderator flag withheld", images + "&token=k-mod", nil, imagesWant{id: 54}, "scoped", 1},
		{"a banned user's full key: signed out", images + "&token=k-banned", nil, imagesWant{}, "full", 1},
		{"a client-credentials key: signed out", images + "&token=k-cc", nil, imagesWant{}, "scoped", 1},
		{"a key and a session cookie: the bearer wins, the cookie is not read", images + "&token=k-full", [][2]string{cookie}, imagesWant{id: 51, full: true}, "full", 1},
		{"an empty Authorization line is no header to Node", images + "&token=k-full", [][2]string{authz("")}, imagesWant{id: 51, full: true}, "full", 1},
		// Refused by readPrincipal: the header path's reasons.
		{"a lastUsedAt write due", images + "&token=k-due", nil, imagesWant{reason: "bearer-last-used"}, "other", 1},
		{"an OAuth client's entry", images + "&token=k-oauth", nil, imagesWant{reason: "bearer-key-uncacheable"}, "other", 1},
		// A miss: possibly the webhook token.
		{"unknown (or a webhook token)", images + "&token=k-unknown", nil, imagesWant{reason: "v1-images-query-token-miss"}, "miss", 1},
		// No lookup, no session.
		{"a provider token", images + "&token=github%3Ax", nil, imagesWant{}, "signed-out", 0},
		{"the orchestrator service token", images + "&token=orch-service-token", nil, imagesWant{}, "signed-out", 0},
		// Not read here.
		{"two values", images + "&token=k-full&token=k-read", nil, imagesWant{reason: "v1-images-query-token-multiple"}, "other", 0},
		{"the same value twice", images + "&token=k-full&token=k-full", nil, imagesWant{reason: "v1-images-query-token-multiple"}, "other", 0},
		{"an empty value, then a key", images + "&token=&token=k-full", nil, imagesWant{reason: "v1-images-query-token-multiple"}, "other", 0},
		{"an invalid escape (kept by URLSearchParams, dropped by Go)", images + "&token=k-f%zzull", nil, imagesWant{reason: "v1-images-query-token-escape"}, "other", 0},
		{"a truncated escape at the end", images + "&token=k-full%2", nil, imagesWant{reason: "v1-images-query-token-escape"}, "other", 0},
		{"a semicolon (Go drops the pair)", images + "&token=k-full;x", nil, imagesWant{reason: "v1-images-query-token-escape"}, "other", 0},
		{"a space, as +", images + "&token=k+full", nil, imagesWant{reason: "v1-images-query-token-malformed"}, "other", 0},
		{"a latin-1 byte, escaped", images + "&token=k%E9full", nil, imagesWant{reason: "v1-images-query-token-malformed"}, "other", 0},
		{"a tab, escaped", images + "&token=k%09full", nil, imagesWant{reason: "v1-images-query-token-malformed"}, "other", 0},
		// The header is read first, as with the switch off: no query-token class.
		{"a header key wins over the query", images + "&token=k-full", [][2]string{authz("Bearer k-read")}, imagesWant{id: 52}, "", 1},
		{"a header with no token part: the query is not read", images + "&token=k-full", [][2]string{authz("Bearer")}, imagesWant{reason: "v1-images-key-none"}, "", 0},
		{"two Authorization lines", images + "&token=k-full", [][2]string{authz("Bearer k-read"), authz("Bearer k-full")}, imagesWant{reason: "bearer-multiple-headers"}, "", 0},
		{"no credential at all", images, nil, imagesWant{reason: "v1-images-key-none"}, "", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reads.Store(0)
			checkImagesWith(t, f.r, on, tc.target, tc.headers, tc.want, tc.class)
			if n := reads.Load(); n != tc.reads {
				t.Fatalf("principal reads = %d, want %d", n, tc.reads)
			}
		})
	}

	// No NEXTAUTH_SECRET: bearer-unconfigured, nothing read.
	unset, unsetReads := restFixture(t)
	unset.r.APIKeys.Secret = " "
	checkImagesWith(t, unset.r, on, images+"&token=k-full", nil, imagesWant{reason: "bearer-unconfigured"}, "other")
	if n := unsetReads.Load(); n != 0 {
		t.Fatalf("no secret: principal reads = %d, want 0", n)
	}
}

// A raw `#` left in the query (a client that sends one unescaped): Go keeps it in RawQuery, Node's URL
// parser ends the query there, so the two read different `token` values (here "k-full#:" vs "k-full").
// Handed back `v1-images-query-token-escape` with no principal read, never answered signed out on the
// strength of the `:` Go sees. Audit round 1 B1.
func TestImagesQueryTokenRawHashIsHandedBack(t *testing.T) {
	f, reads := restFixture(t)
	req := restRequest("/api/v1/images?limit=2&token=k-full")
	req.URL.RawQuery += "#:"
	kv, class, err := f.r.ImagesCredentialWith(req.Context(), req, ImagesOptions{QueryToken: true})
	if got := fallback.Reason(err); got != "v1-images-query-token-escape" || class != ImagesQueryTokenOther || kv.User != nil {
		t.Fatalf("raw #: reason %q class %q user %v, want v1-images-query-token-escape, %q, none", got, class, kv.User, ImagesQueryTokenOther)
	}
	if n := reads.Load(); n != 0 {
		t.Fatalf("raw #: principal reads = %d, want 0", n)
	}
}

// With the switch off (the default, and ImagesCredential), every `?token=` with no Authorization header
// is still `bearer-query-token` with no principal read, the cached full key included: byte-identical
// to the code before the switch. An invariant guard on the off arm.
func TestImagesQueryTokenSwitchOff(t *testing.T) {
	f, reads := restFixture(t)
	const images = "/api/v1/images?limit=2"
	for _, target := range []string{
		images + "&token=k-full",
		images + "&token=k-unknown",
		images + "&token=github%3Ax",
		images + "&token=k-full&token=k-read",
		images + "&token=k+full",
	} {
		reads.Store(0)
		checkImagesWith(t, f.r, ImagesOptions{}, target, nil, imagesWant{reason: "bearer-query-token"}, "")
		checkImages(t, f.r, restRequest(target), imagesWant{reason: "bearer-query-token"})
		if n := reads.Load(); n != 0 {
			t.Fatalf("%s: principal reads = %d, want 0", target, n)
		}
	}
}

// A `?token=` miss is filled from the primary exactly as the same key in the Authorization header is
// (FEED_GO_BEARER_KEY_MISS_FILL), then answered as that key: one primary read, the entry written, and
// the next request a hit with no further read. A value with no ApiKey row (a webhook token among them)
// reads the primary once, writes nothing, and is handed back `v1-images-query-token-miss`.
func TestImagesQueryTokenMissIsFilledAsTheHeader(t *testing.T) {
	db := keyRows(7, 45, ScopeFull, nil, time.Now().Add(-time.Minute), nil, nil, "User", nil)
	f, _, _ := newFillFixture(t, db)
	on := ImagesOptions{QueryToken: true}
	checkImagesWith(t, f.r, on, "/api/v1/images?token=k-cold", nil, imagesWant{id: 45, full: true}, "full")
	if len(db.Calls) != 1 || !f.cache.Has(principalKey("k-cold")) {
		t.Fatalf("?token= miss: primary reads %d, entry written %v; want 1 and the entry", len(db.Calls), f.cache.Has(principalKey("k-cold")))
	}
	checkImagesWith(t, f.r, on, "/api/v1/images?token=k-cold", nil, imagesWant{id: 45, full: true}, "full")
	if len(db.Calls) != 1 {
		t.Fatalf("?token= after the fill: primary reads %d, want still 1 (a hit)", len(db.Calls))
	}

	none := keyRows()
	g, _, _ := newFillFixture(t, none)
	checkImagesWith(t, g.r, on, "/api/v1/images?token=k-webhookish", nil, imagesWant{reason: "v1-images-query-token-miss"}, "miss")
	if len(none.Calls) != 1 || g.cache.Has(principalKey("k-webhookish")) {
		t.Fatalf("?token= with no row: primary reads %d, entry written %v; want 1 and none", len(none.Calls), g.cache.Has(principalKey("k-webhookish")))
	}
}

// A `?token=` hit with a lastUsedAt write due makes the write, as the same key in the header does
// (FEED_GO_BEARER_LAST_USED_WRITE): getSessionFromBearerToken writes it for any API key, and a hit
// proves the value is one.
func TestImagesQueryTokenWritesLastUsedAsTheHeader(t *testing.T) {
	w := &fakeWriter{}
	f, counts, mu := newLastUsedFixture(t, w)
	f.principal(t, "k-due", f.apiKeyRow(45, func(row map[string]any) { row["lastUsedAt"] = f.now.Add(-2 * time.Hour) }))
	checkImagesWith(t, f.r, ImagesOptions{QueryToken: true}, "/api/v1/images?token=k-due", nil, imagesWant{id: 45, full: true}, "full")
	f.r.APIKeys.WaitLastUsed()
	if w.n() != 1 {
		t.Fatalf("writes %d, want 1", w.n())
	}
	mu.Lock()
	defer mu.Unlock()
	if counts[LastUsedWritten] != 1 || len(counts) != 1 {
		t.Fatalf("counted %v, want one written", counts)
	}
}

// The classes are a literal contract: the counter's label values.
func TestImagesQueryTokenClasses(t *testing.T) {
	if want := []string{"full", "scoped", "miss", "signed-out", "other"}; !slices.Equal(ImagesQueryTokenClasses, want) {
		t.Fatalf("ImagesQueryTokenClasses = %v, want %v", ImagesQueryTokenClasses, want)
	}
}
