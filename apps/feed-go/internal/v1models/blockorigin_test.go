package v1models

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// normalizeOrigin against WHATWG `new URL()` as block-scope.middleware.ts's normalizeOrigin reads it:
// every originParsed / originInvalid expectation is that function's output under node (2026-11-29);
// originUnknown is a value Node does normalize (or reject) but this port declines to decide.
func TestNormalizeOrigin(t *testing.T) {
	for _, c := range []struct {
		in   string
		want string
		p    originParse
	}{
		{"https://app.example.com", "https://app.example.com", originParsed},
		{"https://App.Example.COM", "https://app.example.com", originParsed},
		{"HTTPS://app.example.com", "https://app.example.com", originParsed},
		{"https://app.example.com:443", "https://app.example.com", originParsed},
		{"https://app.example.com:0443", "https://app.example.com", originParsed},
		{"http://app.example.com:80", "http://app.example.com", originParsed},
		{"ws://a.example:80", "ws://a.example", originParsed},
		{"wss://a.example:443", "wss://a.example", originParsed},
		{"ftp://a.example:21", "ftp://a.example", originParsed},
		{"https://app.example.com:8443", "https://app.example.com:8443", originParsed},
		{"http://localhost:3000", "http://localhost:3000", originParsed},
		{"https://app.example.com:", "https://app.example.com", originParsed},
		{"https://app.example.com/", "https://app.example.com", originParsed},
		{"https://app.example.com/path?q#f", "https://app.example.com", originParsed},
		{"  https://app.example.com  ", "https://app.example.com", originParsed},
		{"https://1.example", "https://1.example", originParsed},
		{"https://a_b.example", "https://a_b.example", originParsed},
		{"chrome-extension://ABCdef", "chrome-extension://abcdef", originParsed},
		{"foo://a.example:80", "foo://a.example:80", originParsed},
		// new URL throws: normalizeOrigin is null.
		{"null", "", originInvalid},
		{"app.example.com", "", originInvalid},
		{"1https://app.example.com", "", originInvalid},
		{"https://app.example.com:70000", "", originInvalid},
		{"https://app.example.com:0000070000", "", originInvalid},
		// Not decided here.
		{"localhost:3000", "", originUnknown},        // node: "localhost://"
		{"https:app.example.com", "", originUnknown}, // node: "https://app.example.com"
		{"https://user@app.example.com", "", originUnknown},
		{"https://exa%6Dple.com", "", originUnknown}, // node: "https://example.com"
		{"https://app.example.com\\x", "", originUnknown},
		{"https://0x7f.1", "", originUnknown}, // node: "https://127.0.0.1"
		{"https://127.0.0.1:3000", "", originUnknown},
		{"https://example.123", "", originUnknown}, // node: null
		{"https://xn--nxasmq6b.com", "", originUnknown},
		{"https://a.b.", "", originUnknown},
		{"https://app.exa\tmple.com", "", originUnknown},
		{"https://app.éxample.com", "", originUnknown},
		// Any non-ASCII byte is not decided here. node gives "https://xn--ai-sub" and
		// "https://xn--ai-sub.example" for the U+0130 pair (strings.ToLower would read "ai"),
		// "https://kiwi.example" for the Kelvin sign, and null for a leading U+FEFF (which an env
		// entry loses to JS trim first).
		{"https://A\u0130", "", originUnknown},
		{"https://a\u0130.example", "", originUnknown},
		{"https://\u212Aiwi.example", "", originUnknown},
		{"\ufeffhttps://app.example.com", "", originUnknown},
		{"file://host/x", "", originUnknown},
		{"https://", "", originUnknown},
	} {
		got, p := normalizeOrigin(c.in)
		if got != c.want || p != c.p {
			t.Errorf("normalizeOrigin(%q) = %q, %d, want %q, %d", c.in, got, p, c.want, c.p)
		}
	}
}

// originReader is an OauthClient read: entries, or err, and how many reads it served.
type originReader struct {
	mu      sync.Mutex
	entries []string
	err     error
	reads   int
}

func (o *originReader) read(context.Context) ([]string, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.reads++
	return o.entries, o.err
}

func (o *originReader) count() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.reads
}

var testOriginsConfig = BlockOriginsConfig{
	AllowedOrigins: " https://env.example.test/ ,, HTTPS://Second.Example.test",
	AppsDomain:     "apps.example.test",
	PreviewDomain:  " preview.example.test ",
}

// setBlockCors's originAllowed, decided: each case's Node verdict (allowed or not) or its fallback.
func TestBlockOriginsAllowed(t *testing.T) {
	db := &originReader{entries: []string{"https://client.example.test", "https://Client2.example.test:8443/cb", "not a url"}}
	b := NewBlockOrigins(testOriginsConfig, db.read, nil)
	for _, c := range []struct {
		name   string
		values []string
		want   bool
		reason string
	}{
		{"no Origin", nil, false, ""},
		{"empty Origin", []string{""}, false, ""},
		{"an env entry", []string{"https://env.example.test"}, true, ""},
		{"an env entry written differently", []string{"https://second.example.test"}, true, ""},
		{"an OauthClient entry", []string{"https://client.example.test"}, true, ""},
		{"an OauthClient entry with its port", []string{"https://client2.example.test:8443"}, true, ""},
		{"an OauthClient entry without its port", []string{"https://client2.example.test"}, false, ""},
		{"an entry over another scheme", []string{"http://client.example.test"}, false, ""},
		{"an origin on no list", []string{"https://elsewhere.example"}, false, ""},
		{"Origin: null (the route does not opt in to opaque origins)", []string{"null"}, false, ""},
		{"garbage new URL rejects", []string{"block.example"}, false, ""},
		{"a value not normalized here", []string{"https://user@client.example.test"}, false, "v1-models-origin-unparsed"},
		{"two Origin lines", []string{"https://env.example.test", "https://client.example.test"}, false, "v1-models-origin-unparsed"},
		{"a dev-tunnel host", []string{"https://dev-0123456789abcdef.apps.example.test"}, false, "v1-models-origin-session"},
		{"a direct-preview host", []string{"https://s-abc.preview.example.test"}, false, "v1-models-origin-session"},
		// The near misses of the session shapes are decided: not allowed.
		{"a dev-tunnel host over http", []string{"http://dev-0123456789abcdef.apps.example.test"}, false, ""},
		{"a dev-tunnel host with a port", []string{"https://dev-0123456789abcdef.apps.example.test:8443"}, false, ""},
		{"a dev-tunnel label of 15 hex", []string{"https://dev-0123456789abcde.apps.example.test"}, false, ""},
		{"a dev-tunnel label under another domain", []string{"https://dev-0123456789abcdef.other.example.test"}, false, ""},
		{"the preview domain itself", []string{"https://preview.example.test"}, false, ""},
	} {
		got, err := b.Allowed(context.Background(), c.values)
		if got != c.want || fallback.Reason(err) != c.reason || (err != nil) != (c.reason != "") {
			t.Errorf("%s: Allowed(%q) = %v, %v; want %v, reason %q", c.name, c.values, got, err, c.want, c.reason)
		}
	}
	if n := db.count(); n != 1 {
		t.Errorf("OauthClient reads = %d, want 1 (one read per minute)", n)
	}
}

// An unset preview domain ("" or blank) turns the direct-preview shape off: such a host is decided.
func TestBlockOriginsNoPreviewDomain(t *testing.T) {
	b := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "apps.example.test", PreviewDomain: "  "}, (&originReader{}).read, nil)
	got, err := b.Allowed(context.Background(), []string{"https://s-abc.preview.example.test"})
	if got || err != nil {
		t.Fatalf("Allowed = %v, %v; want false, nil", got, err)
	}
}

// The allow-list is read at most once per BlockOriginCacheTTL; a failed read hands every request back
// (`v1-models-origin-list`) for blockOriginRetry, then is read again.
func TestBlockOriginsCache(t *testing.T) {
	now := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	clk := func() time.Time { return now }
	db := &originReader{entries: []string{"https://client.example.test"}}
	b := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "civit.ai"}, db.read, clk)
	allowed := func() (bool, string) {
		ok, err := b.Allowed(context.Background(), []string{"https://client.example.test"})
		return ok, fallback.Reason(err)
	}
	if ok, r := allowed(); !ok || r != "" || db.count() != 1 {
		t.Fatalf("first: %v %q reads=%d", ok, r, db.count())
	}
	// Removed from the database: still allowed until the minute is up, as the app's cache holds it.
	db.mu.Lock()
	db.entries = nil
	db.mu.Unlock()
	now = now.Add(BlockOriginCacheTTL - time.Second)
	if ok, r := allowed(); !ok || r != "" || db.count() != 1 {
		t.Fatalf("within the minute: %v %q reads=%d", ok, r, db.count())
	}
	now = now.Add(time.Second)
	if ok, r := allowed(); ok || r != "" || db.count() != 2 {
		t.Fatalf("after the minute: %v %q reads=%d, want false, read again", ok, r, db.count())
	}
	// A failed read.
	db.mu.Lock()
	db.err = errors.New("replica down")
	db.mu.Unlock()
	now = now.Add(BlockOriginCacheTTL)
	for i := range 2 {
		if ok, r := allowed(); ok || r != "v1-models-origin-list" || db.count() != 3 {
			t.Fatalf("failed read, request %d: %v %q reads=%d, want the list fallback, one read", i, ok, r, db.count())
		}
	}
	db.mu.Lock()
	db.err, db.entries = nil, []string{"https://client.example.test"}
	db.mu.Unlock()
	now = now.Add(blockOriginRetry)
	if ok, r := allowed(); !ok || r != "" || db.count() != 4 {
		t.Fatalf("after the retry: %v %q reads=%d", ok, r, db.count())
	}
	// Without an Origin nothing is read.
	now = now.Add(BlockOriginCacheTTL)
	if _, err := b.Allowed(context.Background(), nil); err != nil || db.count() != 4 {
		t.Fatalf("no Origin: %v reads=%d", err, db.count())
	}
}

// An entry of either source this service may normalize differently from the app makes the list
// unknown: an Origin it cannot rule out is handed back (`v1-models-origin-list`), whatever the origin.
func TestBlockOriginsUnknownEntry(t *testing.T) {
	env := NewBlockOrigins(BlockOriginsConfig{AllowedOrigins: "https://ok.example.test,https://exa%6Dple.com", AppsDomain: "civit.ai"}, (&originReader{}).read, nil)
	if env.EnvUnknown() != 1 {
		t.Errorf("EnvUnknown = %d, want 1", env.EnvUnknown())
	}
	for _, o := range []string{"https://ok.example.test", "https://example.com", "https://elsewhere.example"} {
		if ok, err := env.Allowed(context.Background(), []string{o}); ok || fallback.Reason(err) != "v1-models-origin-list" {
			t.Errorf("env unknown entry, %s: %v %v", o, ok, err)
		}
	}
	db := &originReader{entries: []string{"https://ok.example.test", "https://user@example.com"}}
	b := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "civit.ai"}, db.read, nil)
	if ok, err := b.Allowed(context.Background(), []string{"https://elsewhere.example"}); ok || fallback.Reason(err) != "v1-models-origin-list" {
		t.Errorf("OauthClient unknown entry: %v %v", ok, err)
	}
	// An Origin rejected or empty is decided before the list is read.
	if ok, err := b.Allowed(context.Background(), []string{"null"}); ok || err != nil {
		t.Errorf("null with an unknown list: %v %v", ok, err)
	}
}

// ReadOauthClientOrigins reads one row per allowedOrigins entry.
func TestReadOauthClientOrigins(t *testing.T) {
	db := &testkit.DB{Routes: []testkit.Route{{
		Match: `FROM "OauthClient", unnest("allowedOrigins")`,
		Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"o"}, []any{"https://a.example"}, []any{"https://b.example"}), nil
		},
	}}}
	got, err := ReadOauthClientOrigins(db)(context.Background())
	if err != nil || len(got) != 2 || got[0] != "https://a.example" || got[1] != "https://b.example" {
		t.Fatalf("ReadOauthClientOrigins = %q, %v", got, err)
	}
	if _, err := ReadOauthClientOrigins(&testkit.DB{})(context.Background()); err == nil {
		t.Fatal("a failed query: no error")
	}
}
