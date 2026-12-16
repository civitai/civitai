package feed

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// JSLower against String.prototype.toLowerCase, literal (node 24, 2026-12-01): `'X'.toLowerCase()` for
// each input. Red before the change: no such function.
func TestJSLower(t *testing.T) {
	for in, want := range map[string]string{
		"Character":     "character",
		"yixuan 儀玄":     "yixuan 儀玄",
		"ÉCOLE":         "école",
		"İstanbul":      "i̇stanbul",
		"Kelvin":        "kelvin",
		"ǅungla":        "ǆungla",
		"ΑΘΗΝΑ":         "αθηνα",
		"ＦＵＬＬ":          "ｆｕｌｌ",
		"Ⰰ glagolitic":  "ⰰ glagolitic",
		"MiXeD 123 _-!": "mixed 123 _-!",
		"İI":            "i̇i",
		"Ω ohm Ω":       "ω ohm ω",
		"emoji 🙂 KEEP":  "emoji 🙂 keep",
	} {
		got, ok, sigma := JSLower(in)
		if !ok || sigma || got != want {
			t.Errorf("JSLower(%q) = %q ok=%v sigma=%v, want %q", in, got, ok, sigma, want)
		}
	}
	// U+03A3 is lowercased by its neighbours (ς at a word's end): reported, never compared.
	if _, ok, sigma := JSLower("ΣΟΦΟΣ"); !ok || !sigma {
		t.Errorf("ΣΟΦΟΣ: ok=%v sigma=%v, want ok and sigma", ok, sigma)
	}
	// A code point Go's tables do not assign is not decided (JS may know its case).
	if _, ok, _ := JSLower("x\U000E0080y"); ok {
		t.Error("an unassigned code point was decided")
	}
}

// BlockedNameMatch is isBlockedTagName over the cached list with JS's lowercasing: a non-ASCII name
// matches as JS matches it, a list holding a sigma name decides every tag without a sigma, and a list
// holding a name JSLower cannot decide decides nothing.
func TestBlockedNameMatch(t *testing.T) {
	for _, c := range []struct {
		list             string
		tag              string
		blocked, decided bool
	}{
		{`[{"id":1,"name":"Blocked Thing"},{"id":2,"name":"ÉCOLE"}]`, "blocked THING", true, true},
		{`[{"id":1,"name":"Blocked Thing"},{"id":2,"name":"ÉCOLE"}]`, "école", true, true},
		{`[{"id":1,"name":"Blocked Thing"},{"id":2,"name":"ÉCOLE"}]`, "ecole", false, true},
		{`[{"id":1,"name":"İstanbul"}]`, "istanbul", false, true},
		{`[{"id":1,"name":"İstanbul"}]`, "İSTANBUL", true, true},
		{`[{"id":1,"name":"ΣΟΦΟΣ"}]`, "character", false, true},
		{`[{"id":1,"name":"ΣΟΦΟΣ"}]`, "σοφος", false, false},
		// A sigma tag against a list no name of which lowercases to a sigma: decided, not blocked.
		{`[{"id":1,"name":"plain"}]`, "ΣΟΦΟΣ", false, true},
		// Lowercase sigmas on both sides are exact.
		{`[{"id":1,"name":"σοφος"}]`, "σοφος", true, true},
		{`[{"id":1,"name":"σοφος"}]`, "ΣΟΦΟΣ", false, false},
		{"[{\"id\":1,\"name\":\"x\U000E0080y\"}]", "character", false, false},
	} {
		r := testkit.NewRedis()
		r.SetString(BlockedTagsKey, []byte(c.list))
		b := &BlockedTags{Cache: r, TTL: -1}
		blocked, decided, err := b.BlockedNameMatch(context.Background(), c.tag)
		if err != nil || blocked != c.blocked || decided != c.decided {
			t.Errorf("%s / %q: blocked=%v decided=%v err=%v, want %v %v", c.list, c.tag, blocked, decided, err, c.blocked, c.decided)
		}
	}
}
