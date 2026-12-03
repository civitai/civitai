package profanity

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The mask golden, testdata/golden/profanity-mask/cases.json, is written by
// testdata/golden/gen-profanity-mask.mjs from the app's real maskProfanityOutsideMarkup and
// SimpleProfanityFilter.clean, and src/server/__tests__/feed-go-profanity-mask.test.ts recomputes
// every output. Its outputs are Node's, never this package's.

const maskGolden = "../../testdata/golden/profanity-mask/cases.json"

type maskConfig struct {
	Blocked []string `json:"blocked"`
	Allowed []string `json:"allowed"`
}

type maskGoldenFile struct {
	Configs map[string]maskConfig `json:"configs"`
	Corpus  struct {
		File  string `json:"file"`
		Count int    `json:"count"`
	} `json:"corpus"`
	Clean map[string]map[string]string `json:"clean"`
	HTML  []map[string]json.RawMessage `json:"html"`
}

func loadMaskGolden(t *testing.T) (*Data, *maskGoldenFile, map[string]*Filter) {
	t.Helper()
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(maskGolden)
	if err != nil {
		t.Fatal(err)
	}
	var g maskGoldenFile
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Configs) != 4 || len(g.HTML) < 40 || len(g.Clean["shipped"]) < 1000 || len(g.Clean["managedShipped"]) < 1000 {
		t.Fatalf("golden holds %d configs, %d html cases, %d/%d changed clean outputs: not the mask golden",
			len(g.Configs), len(g.HTML), len(g.Clean["shipped"]), len(g.Clean["managedShipped"]))
	}
	filters := map[string]*Filter{}
	for name, c := range g.Configs {
		f, err := Build(d, c.Blocked, c.Allowed)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		filters[name] = f
	}
	return d, &g, filters
}

// Every comment-shaped html case answers maskHtml's output under every list configuration, or, only
// where the golden says so (non-ASCII text under an allow entry outside ASCII), is handed back.
func TestMaskHTMLGolden(t *testing.T) {
	_, g, filters := loadMaskGolden(t)
	masked, handedBack := 0, 0
	for i, c := range g.HTML {
		var input string
		var unicodeAllowBack bool
		if err := json.Unmarshal(c["input"], &input); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(c["goHandsBackUnicodeAllow"], &unicodeAllowBack); err != nil {
			t.Fatal(err)
		}
		for name, f := range filters {
			var want *string
			if err := json.Unmarshal(c[name], &want); err != nil {
				t.Fatalf("case %d %s: %v", i, name, err)
			}
			got, err := f.MaskHTML(input)
			if name == "unicodeAllow" && unicodeAllowBack {
				if !errors.Is(err, errListUnicode) {
					t.Errorf("case %d %s %q: err %v, want the list-unicode hand-back", i, name, input, err)
				}
				handedBack++
				continue
			}
			if err != nil {
				t.Errorf("case %d %s %q: %v", i, name, input, err)
				continue
			}
			switch {
			case want == nil && got != nil:
				t.Errorf("case %d %s %q: masked to %q, Node leaves it (null)", i, name, input, *got)
			case want != nil && got == nil:
				t.Errorf("case %d %s %q: left (null), Node masks to %q", i, name, input, *want)
			case want != nil && *got != *want:
				t.Errorf("case %d %s %q:\n got %q\nwant %q", i, name, input, *got, *want)
			case want != nil:
				masked++
			}
		}
	}
	// Positive controls: the golden masks, and hands back, something.
	if masked < 50 || handedBack < 10 {
		t.Fatalf("%d masked and %d handed-back answers checked: the golden no longer exercises both", masked, handedBack)
	}
}

// Clean answers SimpleProfanityFilter.clean on every input of the Unicode corpus under the shipped and
// the managed lists. An input the corpus file stores with a lone surrogate (which encoding/json reads
// as U+FFFD) is not the text Node cleaned and is skipped; a stored text never holds one.
func TestCleanCorpusGolden(t *testing.T) {
	_, g, filters := loadMaskGolden(t)
	raw, err := os.ReadFile("../../testdata/golden/" + g.Corpus.File)
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Corpus struct {
			Inputs []string `json:"inputs"`
		} `json:"corpus"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	inputs := corpus.Corpus.Inputs
	if len(inputs) != g.Corpus.Count {
		t.Fatalf("corpus holds %d inputs, the mask golden was written over %d", len(inputs), g.Corpus.Count)
	}
	for _, name := range []string{"shipped", "managedShipped"} {
		f := filters[name]
		changed := g.Clean[name]
		skipped, cleaned := 0, 0
		for i, in := range inputs {
			if strings.ContainsRune(in, '\ufffd') {
				skipped++
				continue
			}
			want, ok := changed[strconv.Itoa(i)]
			if !ok {
				want = in
			} else {
				cleaned++
			}
			got, err := f.Clean(in)
			if err != nil {
				t.Errorf("%s %d %q: %v", name, i, in, err)
				continue
			}
			if got != want {
				t.Errorf("%s %d %q:\n got %q\nwant %q", name, i, in, got, want)
			}
		}
		if skipped > len(inputs)/100 || cleaned < 1000 {
			t.Fatalf("%s: %d skipped, %d masked inputs checked", name, skipped, cleaned)
		}
	}
}

// The overlap rule, pinned on its own: TextCensor censors an overlapping match from the previous end
// on but with its own full matchLength, so the text grows. Node's answer, read off the golden by hand.
func TestCleanOverlapLengthens(t *testing.T) {
	_, _, filters := loadMaskGolden(t)
	got, err := filters["shipped"].Clean("pornography and porn")
	if err != nil {
		t.Fatal(err)
	}
	if want := "******************** and ****"; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// Clean's refusals: no Unicode tables, invalid UTF-8, and non-ASCII text under a non-ASCII allow entry
// (ASCII text under the same list is answered).
func TestCleanRefusals(t *testing.T) {
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	f, err := Build(d, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Clean("fu\xffck"); !errors.Is(err, errTextInvalid) {
		t.Errorf("invalid UTF-8: %v", err)
	}
	if MaskReason(errTextInvalid) != ReasonTextInvalid || MaskReason(errListUnicode) != ReasonListUnicode || MaskReason(ErrUnproven) != ReasonText {
		t.Error("MaskReason labels")
	}
	bare := *f
	bare.uni = nil
	if _, err := bare.Clean("fuck"); !errors.Is(err, ErrUnproven) {
		t.Errorf("no tables: %v", err)
	}
	u, err := Build(d, nil, append(append([]string{}, d.WhitelistWords...), "café"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := u.Clean("café fuck"); !errors.Is(err, errListUnicode) {
		t.Errorf("non-ASCII text, non-ASCII allow entry: %v", err)
	}
	if got, err := u.Clean("fuck"); err != nil || got != "****" {
		t.Errorf("ASCII text, non-ASCII allow entry: %q %v", got, err)
	}
	if got, err := f.MaskHTML(""); got != nil || err != nil {
		t.Errorf("empty html: %v %v", got, err)
	}
}

// Masking: on builds the rows' filter; off is reported off (Node computes no mask); an unknown flag,
// a missing row and no tables are unproven.
func TestMasking(t *testing.T) {
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	rows := fakeCache{
		KeyPrefix + TypeBenign:  `{"type":"ProfanityBenignWord","data":[]}`,
		KeyPrefix + TypeBlocked: `{"type":"ProfanityWord","data":[]}`,
	}
	now := func() time.Time { return time.Unix(1_700_000_000, 0) }
	c := &Checker{Data: d, Redis: rows, Flag: fakeFlag{on: true}, Now: now}
	f, off, reason := c.Masking(context.Background())
	if f == nil || off || reason != "" {
		t.Fatalf("on: %v %v %q", f, off, reason)
	}
	if got, err := f.Clean("fuck"); err != nil || got != "****" {
		t.Fatalf("on, no rows (the shipped lists): %q %v", got, err)
	}
	if f, off, reason := (&Checker{Data: d, Redis: rows, Flag: fakeFlag{off: true}, Now: now}).Masking(context.Background()); f != nil || !off || reason != "" {
		t.Errorf("off: %v %v %q", f, off, reason)
	}
	if f, off, reason := (&Checker{Data: d, Redis: rows, Flag: fakeFlag{}, Now: now}).Masking(context.Background()); f != nil || off || reason != ReasonFlag {
		t.Errorf("unknown flag: %v %v %q", f, off, reason)
	}
	if f, off, reason := (&Checker{Data: d, Redis: fakeCache{}, Flag: fakeFlag{on: true}, Now: now}).Masking(context.Background()); f != nil || off || reason != ReasonListMiss {
		t.Errorf("missing rows: %v %v %q", f, off, reason)
	}
	var nilChecker *Checker
	if _, _, reason := nilChecker.Masking(context.Background()); reason != ReasonUnconfigured {
		t.Errorf("nil checker: %q", reason)
	}
}
