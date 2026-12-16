package v1models

import (
	"context"
	"errors"
	"testing"
)

// FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS: a canonical dotted-decimal IPv4 host is normalized as WHATWG
// `new URL()` normalizes it (node 24, 2026-12-01: `${protocol}//${host}`.toLowerCase() for each input
// below); every other numeric host stays unknown, and with the switch off every one does. Red before
// the change: each was originUnknown.
func TestNormalizeOriginHosts(t *testing.T) {
	for in, want := range map[string]string{
		"http://127.0.0.1:5173":     "http://127.0.0.1:5173",
		"https://127.0.0.1":         "https://127.0.0.1",
		"http://127.0.0.1:80":       "http://127.0.0.1",
		"https://10.0.0.5:443":      "https://10.0.0.5",
		"http://192.168.1.20:3000/": "http://192.168.1.20:3000",
		"http://8.8.8.8":            "http://8.8.8.8",
		"HTTP://127.0.0.1:08080":    "http://127.0.0.1:8080",
	} {
		if got, p := normalizeOriginWith(in, true); p != originParsed || got != want {
			t.Errorf("on %q: %q %v, want %q", in, got, p, want)
		}
		if _, p := normalizeOriginWith(in, false); p != originUnknown {
			t.Errorf("off %q: %v, want unknown", in, p)
		}
	}
	// WHATWG rewrites these (127.0.0.1, 192.168.0.1, 127.0.0.1) or refuses one (256): not decided here.
	for _, in := range []string{"http://127.0.0.01", "http://192.168.1", "http://0x7f.0.0.1", "http://256.1.1.1", "http://1.2.3.4.5"} {
		if _, p := normalizeOriginWith(in, true); p != originUnknown {
			t.Errorf("on %q: %v, want unknown", in, p)
		}
	}
}

// An allow-list holding IPv4 entries is known with the switch on: an IPv4 Origin on it is allowed, one
// off it is not; off, the list stays unknown (`v1-models-origin-list`).
func TestBlockOriginsIPv4List(t *testing.T) {
	read := func(context.Context) ([]string, error) {
		return []string{"http://127.0.0.1:5173", "https://app.example.test", "http://192.168.1.20:3000"}, nil
	}
	on := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "civit.ai", Hosts: true, AllowedOrigins: "http://10.1.2.3:8080, https://env.example.test"}, read, nil)
	if n := on.EnvUnknown(); n != 0 {
		t.Errorf("BLOCK_ALLOWED_ORIGINS with an IPv4 entry: %d unknown, want 0", n)
	}
	if n := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "civit.ai", AllowedOrigins: "http://10.1.2.3:8080"}, read, nil).EnvUnknown(); n != 1 {
		t.Errorf("off, BLOCK_ALLOWED_ORIGINS with an IPv4 entry: %d unknown, want 1", n)
	}
	for origin, want := range map[string]bool{
		"http://127.0.0.1:5173":    true,
		"http://192.168.1.20:3000": true,
		"http://127.0.0.1:5174":    false,
		"https://app.example.test": true,
		"http://10.1.2.3:8080":     true,
	} {
		if got, err := on.Allowed(context.Background(), []string{origin}); err != nil || got != want {
			t.Errorf("on %q: %v %v, want %v", origin, got, err, want)
		}
	}
	off := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "civit.ai"}, read, nil)
	if _, err := off.Allowed(context.Background(), []string{"https://app.example.test"}); !errors.Is(err, errOriginList) {
		t.Errorf("off: %v, want v1-models-origin-list", err)
	}
}

// The allow-list warning counts unknown entries by the check that left each unknown (a fixed word).
func TestNormalizeOriginWhy(t *testing.T) {
	for in, want := range map[string]string{
		"http://127.0.0.1:5173":      "ipv4",
		"http://192.168.1":           "numeric-host",
		"http://app.0xbeef":          "numeric-host",
		"http://a\tb.example.test":   "tab-newline",
		"https://\u00e9xample.test":  "non-ascii",
		"https://xn--xmple-rqa.test": "xn--",
		"https://bad~host.test":      "shape",
		"file:///tmp/x":              "shape",
	} {
		if _, p, why := normalizeOriginWhy(in, false); p != originUnknown || why != want {
			t.Errorf("%q: %v %q, want unknown %q", in, p, why, want)
		}
	}
	if _, p, why := normalizeOriginWhy("http://127.0.0.1:5173", true); p != originParsed || why != "" {
		t.Errorf("ipv4 on: %v %q, want parsed", p, why)
	}
}

// FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS also decides a `,` in a special scheme's host (two origins pasted
// into one entry) as WHATWG does: node 24, 2026-12-01, `${protocol}//${host}`.toLowerCase() of `new URL()`
// for each, or a throw (invalid: Node's normalizeOrigin null, the entry skipped). Off, each is unknown.
func TestNormalizeOriginCommaHost(t *testing.T) {
	for in, want := range map[string]string{
		"https://a.example.com,https://b.example.com": "https://a.example.com,https",
		"https://a.example.com,b.example.com":         "https://a.example.com,b.example.com",
		"https://A,B.com":                             "https://a,b.com",
	} {
		if got, p := normalizeOriginWith(in, true); p != originParsed || got != want {
			t.Errorf("on %q: %q %v, want %q", in, got, p, want)
		}
		if _, p := normalizeOriginWith(in, false); p != originUnknown {
			t.Errorf("off %q: %v, want unknown", in, p)
		}
	}
	for _, in := range []string{"http://localhost:3000,http://localhost:5173", "http://127.0.0.1:3000,https://x.com"} {
		if _, p := normalizeOriginWith(in, true); p != originInvalid {
			t.Errorf("on %q: %v, want invalid (new URL throws)", in, p)
		}
	}
	// Userinfo (node: `http://user:pass@host.com` and `http://a.com:8080@b.com` are their host's origin):
	// the `:` is not a port, so not refused here; the value stays unknown.
	for _, in := range []string{"http://user:pass@host.com", "http://a.com:8080@b.com", "https://a.com:@b.com"} {
		if _, p := normalizeOriginWith(in, true); p != originUnknown {
			t.Errorf("userinfo %q: %v, want unknown", in, p)
		}
	}
	// A comma in a non-special scheme's (opaque) host is not decided here.
	if _, p := normalizeOriginWith("foo://a,b", true); p != originUnknown {
		t.Errorf("opaque comma host: %v, want unknown", p)
	}
}
