package feed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ParseSearchReplacing reads escaped bytes that are not UTF-8 as URLSearchParams reads them: each
// maximal invalid subpart is one U+FFFD and the byte that cut it short is read again. Every expected
// value is Node's own (node 24, `new URLSearchParams(raw)`, 2026-12-02), written out code point by
// code point. ParseSearchLenient still refuses each (`v1-query-encoding`). Red before the change:
// the bytes came back undecoded.
func TestParseSearchReplacing(t *testing.T) {
	const r = "\uFFFD"
	for _, c := range []struct{ raw, key, val string }{
		{"q=%E2%82", "q", r},                     // a three-byte sequence cut short by the end
		{"q=%F0%9F%98", "q", r},                  // a four-byte one, likewise: one U+FFFD, not three
		{"q=%C0%AF", "q", r + r},                 // C0 never starts a sequence; AF is a lone continuation
		{"q=%ED%A0%80", "q", r + r + r},          // a surrogate: ED allows only 80..9F next
		{"q=%F4%90%80%80", "q", r + r + r + r},   // past U+10FFFF: F4 allows only 80..8F next
		{"q=%E0%80%AF", "q", r + r + r},          // overlong: E0 allows only A0..BF next
		{"q=%F0%80%80", "q", r + r + r},          // overlong: F0 allows only 90..BF next
		{"q=%80", "q", r},                        // a lone continuation byte
		{"q=a%FFb", "q", "a" + r + "b"},          // FF never starts a sequence
		{"q=%E2%82%E2%82%AC", "q", r + "\u20ac"}, // the cut-short byte starts the next sequence
		{"q=%E2%82%41", "q", r + "A"},            // an escaped ASCII byte cuts it short
		{"q=%E2%82%", "q", r + "%"},              // a kept `%` cuts it short (the lenient read)
		{"q=%E2+x", "q", r + " x"},               // so does a `+` read as a space
		{"q=%F0%9F%98%80%F0", "q", "\U0001F600" + r},
		{"q=%CE%A3%CE", "q", "\u03a3" + r},
		{"q=%b8%a3%b4%ac", "q", r + r + r + r}, // GB2312 bytes, as production requests carry them
		{"%E2%82=1", r, "1"},                   // a key is decoded the same way
	} {
		got, err := ParseSearchReplacing(c.raw)
		if err != nil || len(got) != 1 || got[0].Key != c.key || len(got[0].Values) != 1 || got[0].Values[0] != c.val {
			t.Errorf("%s: %+q %v, want %+q=%+q", c.raw, got, err, c.key, c.val)
		}
		if _, err := ParseSearchLenient(c.raw); fallback.Reason(err) != "v1-query-encoding" {
			t.Errorf("lenient %s: %v, want v1-query-encoding", c.raw, err)
		}
	}
}

// What ParseSearchReplacing does not change: a raw byte outside ASCII (no escape) still falls back,
// whether or not the pair also holds an escape; valid UTF-8 and a kept `%` read as before.
func TestParseSearchReplacingKeeps(t *testing.T) {
	for _, raw := range []string{"q=\xff", "q=\xff%E2%82", "q=\xc3\xa9%E2%82"} {
		if _, err := ParseSearchReplacing(raw); fallback.Reason(err) != "v1-query-encoding" {
			t.Errorf("%q: %v, want v1-query-encoding", raw, err)
		}
	}
	for raw, want := range map[string]string{"q=%C3%A9": "\u00e9", "q=a%%2041": "a% 41", "q=%EF%BF%BD": "\uFFFD"} {
		got, err := ParseSearchReplacing(raw)
		if err != nil || len(got) != 1 || got[0].Values[0] != want {
			t.Errorf("%s: %+q %v, want %+q", raw, got, err, want)
		}
	}
}

// The decoded value round-trips into nextPage as the app writes it: civitai.com (2026-12-02) answered
// `/api/v1/models?limit=1&zz=%E2%82x%F0%9F%98%ED%A0%80` with a nextPage query of exactly this string
// (before its cursor).
func TestParseSearchReplacingNextPage(t *testing.T) {
	params, err := ParseSearchReplacing("limit=1&zz=%E2%82x%F0%9F%98%ED%A0%80")
	if err != nil {
		t.Fatal(err)
	}
	const want = "limit=1&zz=%EF%BF%BDx%EF%BF%BD%EF%BF%BD%EF%BF%BD%EF%BF%BD"
	if got := QSStringify(params); got != want {
		t.Errorf("QSStringify = %q, want %q", got, want)
	}
}
