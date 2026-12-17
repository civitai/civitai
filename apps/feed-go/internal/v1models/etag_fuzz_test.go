package v1models

import (
	"math"
	"net/http"
	"testing"
)

// The `etag` check's LSN reading and the conditional headers as Node hands them to fresh, over any
// input: nothing panics, and each obeys the properties its JS original has. lsnGTE(x, x) holds exactly
// when both of x's parts parse (NaN compares false); of two fully parsed LSNs one is at or past the
// other; a single line of each conditional header reaches fresh unchanged, so NodeConditionalHeaders
// only ever changes what Node itself would (several lines).
func FuzzReplicationAndConditional(f *testing.F) {
	f.Add("0/5", "-1/0", `W/"x"`, `"a"`, "no-cache")
	f.Add("0x0/+Azz", " 1/0", "", `W/"x"`, "\xa0no-cache")
	f.Add("5", "FFFFFFFFFFFFFFFFFFFF/1", "\xc3\xa9", "*", "max-age=0")
	f.Fuzz(func(t *testing.T, x, y, inm1, inm2, cc string) {
		ax, bx := lsnParts(x)
		ay, by := lsnParts(y)
		parsed := func(a, b float64) bool { return !math.IsNaN(a) && !math.IsNaN(b) }
		if got := lsnGTE(x, x); got != parsed(ax, bx) {
			t.Fatalf("lsnGTE(%q, %q) = %v, parts %v %v", x, x, got, ax, bx)
		}
		if parsed(ax, bx) && parsed(ay, by) && !lsnGTE(x, y) && !lsnGTE(y, x) {
			t.Fatalf("neither %q nor %q is at or past the other", x, y)
		}

		single := http.Header{}
		single.Set("If-None-Match", inm1)
		single.Set("Cache-Control", cc)
		node := NodeConditionalHeaders(single)
		if node.Get("If-None-Match") != inm1 || node.Get("Cache-Control") != cc || len(node) != 2 {
			t.Fatalf("one line each changed: %q", node)
		}
		h := http.Header{"If-None-Match": {inm1, inm2}, "If-Modified-Since": {inm2, inm1}, "Cache-Control": {cc, cc}}
		node = NodeConditionalHeaders(h)
		if node.Get("If-None-Match") != inm1+", "+inm2 || node.Get("If-Modified-Since") != inm2 {
			t.Fatalf("two lines: %q", node)
		}
		_ = Fresh(node, `W/"x"`)
	})
}
