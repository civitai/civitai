package v1models

import (
	"context"
	"testing"
)

// FEED_GO_V1_MODELS_ID_ORIGIN_IPV4: a canonical dotted-decimal IPv4 host is normalized as WHATWG
// `new URL()` normalizes it (node 24, 2026-12-01: `${protocol}//${host}`.toLowerCase() for each input
// below); every other numeric host stays unknown, and with the switch off every one does. Red before
// the change: each was originUnknown.
func TestNormalizeOriginIPv4(t *testing.T) {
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
	on := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "civit.ai", IPv4: true}, read, nil)
	for origin, want := range map[string]bool{
		"http://127.0.0.1:5173":    true,
		"http://192.168.1.20:3000": true,
		"http://127.0.0.1:5174":    false,
		"https://app.example.test": true,
	} {
		if got, err := on.Allowed(context.Background(), []string{origin}); err != nil || got != want {
			t.Errorf("on %q: %v %v, want %v", origin, got, err, want)
		}
	}
	off := NewBlockOrigins(BlockOriginsConfig{AppsDomain: "civit.ai"}, read, nil)
	if _, err := off.Allowed(context.Background(), []string{"https://app.example.test"}); err != errOriginList {
		t.Errorf("off: %v, want v1-models-origin-list", err)
	}
}
