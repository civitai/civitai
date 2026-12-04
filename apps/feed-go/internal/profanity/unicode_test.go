package profanity

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// The Unicode golden, testdata/golden/profanity-unicode/cases.json, is written by
// testdata/golden/gen-profanity-unicode.mjs from the app's real SimpleProfanityFilter, and
// src/server/__tests__/feed-go-site-search-profanity.test.ts holds every verdict in it to the real
// filter and the real profaneSearchCheck. Its verdicts are Node's, never this package's.

const unicodeGolden = "../../testdata/golden/profanity-unicode/cases.json"

type unicodeGoldenFile struct {
	Checks []fixtureCase `json:"checks"`
	Corpus struct {
		Inputs   []string          `json:"inputs"`
		Verdicts map[string]string `json:"verdicts"`
	} `json:"corpus"`
}

func loadUnicodeGolden(t *testing.T) (*Data, *unicodeGoldenFile) {
	t.Helper()
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(unicodeGolden)
	if err != nil {
		t.Fatal(err)
	}
	var g unicodeGoldenFile
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Checks) < 30 || len(g.Corpus.Inputs) < 10000 {
		t.Fatalf("golden holds %d checks and %d corpus inputs: not the Unicode golden", len(g.Checks), len(g.Corpus.Inputs))
	}
	return d, &g
}

// The tables unicode.json carries, spot-checked against values read off the Node engine by hand (an
// invariant guard on the file and its reader: the Node test holds the whole file to the engine).
func TestUnicodeTables(t *testing.T) {
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	u := d.uni
	if u == nil {
		t.Fatal("no unicode tables")
	}
	for in, want := range map[rune]rune{
		'ｐ': 'p', '𝐩': 'p', 'ⓟ': 'p', 'р': 'p', // full-width, mathematical bold, circled, Cyrillic
		'ö': 'o', 'ø': 'o', 'é': 'e', 'ü': 'u', 'К': 'k', 'İ': 'i', 'ı': 'l', 'ς': 'c', '\u212a': 'k',
	} {
		if got, ok := u.black[in]; !ok || got != want {
			t.Errorf("blacklist %U: %q %v, want %q", in, got, ok, want)
		}
	}
	for _, in := range []rune{'Σ', '😀', '·', '\u0301', '猫'} {
		if got, ok := u.black[in]; ok {
			t.Errorf("blacklist %U: %q, want itself", in, got)
		}
	}
	if len(u.white) != 0 {
		t.Errorf("whitelist chain changes %d code points past ASCII, want none", len(u.white))
	}
	for _, r := range []rune{'\u00a0', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff'} {
		if !u.isSpace(r) {
			t.Errorf("%U: not a space", r)
		}
	}
	for _, r := range []rune{'\u0085', '\u180e', '\u200b', '\u200d', 'x', '\u00ad'} {
		if u.isSpace(r) {
			t.Errorf("%U: a space", r)
		}
	}
	if got := u.trim("\u3000\ufeff a b\u00a0\u2028"); got != "a b" {
		t.Errorf("trim: %q", got)
	}
	if l, ok := u.lowerToASCII("fu\u212aU"); !ok || l != "fuku" {
		t.Errorf("lowerToASCII Kelvin: %q %v", l, ok)
	}
	for _, s := range []string{"İ", "Σ", "é", "ﬁ"} {
		if l, ok := u.lowerToASCII("a" + s); ok {
			t.Errorf("lowerToASCII %q: %q, want not ASCII", s, l)
		}
	}
}

// TestUnicodeCorpusParity: on every non-ASCII spelling in the golden (confusables, full-width and
// astral letters, combining marks, emoji, zero-width and Unicode spaces, Turkish, Greek and Kelvin
// case forms, mixed scripts), ProfaneUnicode answers exactly the real filter's verdict under the same
// three list configurations as the ASCII corpus.
func TestUnicodeCorpusParity(t *testing.T) {
	d, g := loadUnicodeGolden(t)
	usable, enforced := d.rules.managed(d.BlockedWords)
	if !enforced {
		t.Fatal("the shipped list is below the managed floor")
	}
	configs := map[string]struct{ blocked, allowed []string }{
		"shipped":        {nil, nil},
		"emptyAllow":     {nil, []string{}},
		"managedShipped": {usable, nil},
	}
	if len(g.Corpus.Verdicts) != len(configs) {
		t.Fatalf("golden has %d corpus configurations, want %d", len(g.Corpus.Verdicts), len(configs))
	}
	inputs := g.Corpus.Inputs
	for _, in := range inputs {
		if isASCII(in) {
			t.Fatalf("corpus input %q is ASCII: not what this corpus is for", in)
		}
	}
	for name, cfg := range configs {
		want := g.Corpus.Verdicts[name]
		if len(want) != len(inputs) {
			t.Fatalf("%s: %d verdicts for %d inputs", name, len(want), len(inputs))
		}
		f, err := Build(d, cfg.blocked, cfg.allowed)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		profane, missed, extra := 0, 0, 0
		for i, in := range inputs {
			got, err := f.ProfaneUnicode(in)
			if err != nil {
				t.Fatalf("%s: input %d (%q): %v", name, i, in, err)
			}
			nodeProfane := want[i] == '1'
			if nodeProfane {
				profane++
			}
			if got == nodeProfane {
				continue
			}
			if nodeProfane {
				missed++
				t.Errorf("%s: input %d (%q): Go clean, Node profane", name, i, in)
			} else {
				extra++
				t.Errorf("%s: input %d (%q): Go profane, Node clean", name, i, in)
			}
			if missed+extra > 40 {
				t.Fatalf("%s: stopping after %d mismatches", name, missed+extra)
			}
		}
		// The positive control: a corpus where Node finds nothing could not catch a Go filter that
		// finds nothing either, nor one where it finds everything.
		if profane < len(inputs)/10 || profane > len(inputs)*9/10 {
			t.Errorf("%s: Node profane on %d of %d: the golden cannot tell a filter from a constant", name, profane, len(inputs))
		}
		t.Logf("%s: %d inputs, Node profane on %d; Go missed %d, refused %d more", name, len(inputs), profane, missed, extra)
	}
}

// TestUnicodeEngineOnASCII runs the code-point matcher itself (not ProfaneUnicode's ASCII dispatch)
// over the ASCII corpus: on ASCII text it must be the ASCII matcher, so it answers Node's recorded
// verdict on every input too.
func TestUnicodeEngineOnASCII(t *testing.T) {
	d, fx := loadFixture(t)
	inputs := corpus(t, d)
	if len(inputs) != fx.Corpus.Count {
		t.Fatalf("corpus: %d inputs, fixture %d", len(inputs), fx.Corpus.Count)
	}
	f, err := Build(d, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := fx.Corpus.Verdicts["shipped"]
	bad := 0
	for i, in := range inputs {
		if got := f.profaneUnicode(in); got != (want[i] == '1') {
			bad++
			t.Errorf("input %d (%q): code-point matcher %v, Node %c", i, in, got, want[i])
			if bad > 20 {
				t.FailNow()
			}
		}
	}
}

// checkerFor is a Checker over a case's flag and cached rows.
func checkerFor(t *testing.T, d *Data, c fixtureCase, unicode bool) *Checker {
	t.Helper()
	cache := fakeCache{}
	for typ, r := range c.Rows {
		cache["ns:"+KeyPrefix+typ] = rowValue(t, typ, r)
	}
	var flag fakeFlag
	switch c.Flag {
	case "on":
		flag.on = true
	case "off":
		flag.off = true
	case "unknown":
	default:
		t.Fatalf("flag %q", c.Flag)
	}
	return &Checker{Data: d, Redis: cache, Prefix: "ns:", Flag: flag, Unicode: unicode}
}

func verdictName(r Result) string {
	if r.Verdict == Unproven {
		return "handback"
	}
	return string(r.Verdict)
}

// TestUnicodeCheckParity runs Check over each whole request of the golden, switch off and on. The
// safety invariant first: Go never answers clean where Node refuses. Then Go's own answer: off, every
// request with a query past ASCII is handed back, as before; on, Node's verdict wherever the port
// claims one, and a hand-back where it cannot prove it.
func TestUnicodeCheckParity(t *testing.T) {
	d, g := loadUnicodeGolden(t)
	counts := map[string]int{}
	for _, c := range g.Checks {
		t.Run(c.Name, func(t *testing.T) {
			if c.Node == nil || c.GoUnicode == nil {
				t.Fatal("no Node verdict, or no goUnicode")
			}
			for _, on := range []bool{false, true} {
				res := checkerFor(t, d, c, on).Check(context.Background(), c.Queries)
				got, want := verdictName(res), c.Go
				if on {
					want = *c.GoUnicode
					counts[got]++
				}
				if *c.Node == "profane" && res.Verdict == Clean {
					t.Fatalf("SAFETY (unicode %v): Node refuses %q and Go calls it clean", on, c.Queries)
				}
				if got != want {
					t.Errorf("unicode %v: Go %s (%s), want %s (Node %s)", on, got, res.Reason, want, *c.Node)
				}
			}
		})
	}
	for _, v := range []string{"clean", "profane", "handback"} {
		if counts[v] < 3 {
			t.Errorf("switch on, only %d checks answer %s: the golden does not exercise it", counts[v], v)
		}
	}
}

// What the golden cannot carry: bytes that are not UTF-8, a long query, and each reason by name.
func TestUnicodeCheckReasons(t *testing.T) {
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]fixtureRow{TypeBenign: {Data: []string{}}}
	nonASCIIAllow := map[string]fixtureRow{TypeBenign: {ID: new(int), Data: []string{"café"}}}
	for _, c := range []struct {
		name    string
		rows    map[string]fixtureRow
		queries []string
		unicode bool
		want    Result
	}{
		{"off: non-ASCII is text", rows, []string{"café"}, false, Result{Unproven, ReasonText}},
		{"off: a Unicode space alone is still text", rows, []string{"\u3000"}, false, Result{Unproven, ReasonText}},
		{"on: invalid UTF-8", rows, []string{"p\xffrn"}, true, Result{Unproven, ReasonTextInvalid}},
		{"on: a truncated sequence", rows, []string{"caf\xc3"}, true, Result{Unproven, ReasonTextInvalid}},
		{"on: U+FFFD", rows, []string{"cat", "\ufffd"}, true, Result{Unproven, ReasonTextInvalid}},
		{"on: a long non-ASCII query", rows, []string{strings.Repeat("é", MaxQueryBytes/2+1)}, true, Result{Unproven, ReasonTextLength}},
		{"on: an allow entry outside ASCII, non-ASCII text", nonASCIIAllow, []string{"naïve"}, true, Result{Unproven, ReasonListUnicode}},
		{"on: an allow entry outside ASCII, ASCII text", nonASCIIAllow, []string{"cat"}, true, Result{Verdict: Clean}},
		{"on: Unicode spaces only, nothing read", map[string]fixtureRow{}, []string{"\u3000\u00a0", "\ufeff"}, true, Result{Verdict: Clean}},
		{"on: clean", rows, []string{"日本 cat"}, true, Result{Verdict: Clean}},
	} {
		got := checkerFor(t, d, fixtureCase{Flag: "off", Rows: c.rows}, c.unicode).Check(context.Background(), c.queries)
		if got != c.want {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
	// No data, or a nil checker: the switch reads nothing it does not have.
	if got := (&Checker{Unicode: true}).Check(context.Background(), []string{"café"}); got != (Result{Unproven, ReasonText}) {
		t.Errorf("no data: %+v", got)
	}
}

// parseUnicode refuses a unicode.json it cannot read as the generator writes it: each table broken
// on its own, the rest kept as shipped, and each refusal the broken check's own (by its message).
func TestParseUnicodeRefuses(t *testing.T) {
	var base map[string]json.RawMessage
	if err := json.Unmarshal(unicodeJSON, &base); err != nil {
		t.Fatal(err)
	}
	if _, err := parseUnicode(unicodeJSON); err != nil {
		t.Fatalf("the shipped file: %v", err)
	}
	// withPair is the shipped map with one more pair first, so the table stays long enough.
	withPair := func(key, pair string) string {
		return "[" + pair + "," + strings.TrimPrefix(string(base[key]), "[")
	}
	for name, c := range map[string]struct{ key, value, want string }{
		"blacklist ASCII source":   {"blacklist", withPair("blacklist", `[97,98]`), "blacklist: 97 -> 98"},
		"blacklist past MaxRune":   {"blacklist", withPair("blacklist", `[1114112,97]`), "blacklist: 1114112 -> 97"},
		"blacklist surrogate":      {"blacklist", withPair("blacklist", `[55296,97]`), "blacklist: 55296 -> 97"},
		"blacklist to itself":      {"blacklist", withPair("blacklist", `[233,233]`), "blacklist: 233 -> 233"},
		"blacklist twice":          {"blacklist", withPair("blacklist", `[65360,112]`), "blacklist: 65360 twice"},
		"blacklist too short":      {"blacklist", `[[233,101]]`, "a blacklist map of 1 code points"},
		"whitelist negative":       {"whitelist", `[[233,-1]]`, "whitelist: 233 -> -1"},
		"space outside the BMP":    {"space", `[9,10,11,12,13,32,65536]`, "space 65536 outside the BMP"},
		"space without ASCII tab":  {"space", `[10,11,12,13,32,160]`, "want"},
		"space with nothing past":  {"space", `[9,10,11,12,13,32]`, "and 0 more"},
		"lowerAscii from ASCII":    {"lowerAscii", `[[75,"k"]]`, "lowerAscii 75"},
		"lowerAscii to non-ASCII":  {"lowerAscii", `[[8490,"\u00e9"]]`, "lowerAscii 8490"},
		"lowerAscii empty":         {"lowerAscii", `[[8490,""]]`, "lowerAscii 8490"},
		"lowerAscii code not int":  {"lowerAscii", `[["k","k"]]`, "lowerAscii: json"},
		"lowerAscii lower not str": {"lowerAscii", `[[8490,1]]`, "lowerAscii: json"},
		"not JSON":                 {"", "", "profanity unicode: unexpected end"},
	} {
		raw := []byte(`{`)
		if c.key != "" {
			m := map[string]json.RawMessage{}
			for k, v := range base {
				m[k] = v
			}
			m[c.key] = json.RawMessage(c.value)
			var err error
			if raw, err = json.Marshal(m); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
		}
		_, err := parseUnicode(raw)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v, want an error containing %q", name, err, c.want)
		}
	}
}
