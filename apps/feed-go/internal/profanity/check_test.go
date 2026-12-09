package profanity

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// parseRow reads a BlocklistDTO as the list service does (`data ?? []`; a row is one with an `id`),
// and refuses any value whose reading is not that plain shape.
func TestParseRow(t *testing.T) {
	for _, c := range []struct {
		raw   string
		want  []string // nil: no moderator row
		shape bool     // errShape
	}{
		{raw: `{"id":1,"type":"ProfanityWord","data":["a","b"]}`, want: []string{"a", "b"}},
		{raw: `{"id":0,"data":[]}`, want: []string{}},
		{raw: `{"id":1}`, want: []string{}},
		{raw: `{"id":1,"data":null}`, want: []string{}},
		{raw: `{"type":"ProfanityWord","data":["a"]}`},
		{raw: `{"id":null,"data":["a"]}`},
		{raw: `{"id":1,"data":["a",1]}`, shape: true},
		{raw: `{"id":1,"data":"a"}`, shape: true},
		{raw: `{"id":1,"data":[null]}`, shape: true},
		{raw: `["a"]`, shape: true},
		{raw: `null`, shape: true},
		{raw: `{"id":1,"data":[]} x`, shape: true},
		{raw: `{"id":1,"data":[],"data":["a"]}`, want: []string{"a"}}, // last wins, as in JSON.parse
		{raw: `{"id":1,`, shape: true},
	} {
		got, err := parseRow(c.raw)
		if c.shape {
			if !errors.Is(err, errShape) {
				t.Errorf("%s: %v %v, want errShape", c.raw, got, err)
			}
			continue
		}
		if err != nil || (got == nil) != (c.want == nil) || !slices.Equal(got, c.want) {
			t.Errorf("%s: %q %v, want %q", c.raw, got, err, c.want)
		}
	}
}

type countingCache struct {
	rows  map[string]string
	err   error
	reads int
}

func (c *countingCache) Get(_ context.Context, key string) *redis.StringCmd {
	c.reads++
	if c.err != nil {
		return redis.NewStringResult("", c.err)
	}
	if v, ok := c.rows[key]; ok {
		return redis.NewStringResult(v, nil)
	}
	return redis.NewStringResult("", redis.Nil)
}

// One read of the rows serves ShareInterval, as Node shares one; a flip of the flag reads the rows
// that state names; a failed read is Unproven, never the shipped list.
func TestCheckerReads(t *testing.T) {
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_000_000, 0)
	cache := &countingCache{rows: map[string]string{KeyPrefix + TypeBenign: `{"data":[]}`}}
	flag := &fakeFlag{off: true}
	ck := &Checker{Data: d, Redis: cache, Flag: flag, Now: func() time.Time { return now }}
	check := func(q string) Result { return ck.Check(context.Background(), []string{q}) }

	if r := check("cat"); r.Verdict != Clean || cache.reads != 1 {
		t.Fatalf("first: %+v after %d reads", r, cache.reads)
	}
	if r := check("ass"); r.Verdict != Profane || cache.reads != 1 {
		t.Fatalf("shared: %+v after %d reads, want no second read", r, cache.reads)
	}
	now = now.Add(ShareInterval)
	if r := check("cat"); r.Verdict != Clean || cache.reads != 2 {
		t.Fatalf("after the share: %+v after %d reads", r, cache.reads)
	}
	// Flag on: both rows; the ProfanityWord key is absent, which Node would read from the database.
	*flag = fakeFlag{on: true}
	if r := check("cat"); r.Verdict != Unproven || r.Reason != ReasonListMiss {
		t.Fatalf("flag on, no ProfanityWord key: %+v", r)
	}
	*flag = fakeFlag{}
	if r := check("cat"); r.Verdict != Unproven || r.Reason != ReasonFlag {
		t.Fatalf("flag unknown: %+v", r)
	}
	*flag = fakeFlag{off: true}
	now = now.Add(ShareInterval)
	cache.err = errors.New("cache down")
	if r := check("cat"); r.Verdict != Unproven || r.Reason != ReasonListRead {
		t.Fatalf("cache down: %+v", r)
	}
	cache.err = nil
	cache.rows[KeyPrefix+TypeBenign] = ""
	now = now.Add(ShareInterval)
	if r := check("cat"); r.Verdict != Unproven || r.Reason != ReasonListMiss {
		t.Fatalf("empty value (falsy to Node): %+v", r)
	}
	// No text: clean, and nothing read.
	reads := cache.reads
	if r := ck.Check(context.Background(), []string{"", " \t\v\f\r\n"}); r.Verdict != Clean || cache.reads != reads {
		t.Fatalf("no text: %+v after %d more reads", r, cache.reads-reads)
	}
	var nilChecker *Checker
	if r := nilChecker.Check(context.Background(), []string{"cat"}); r.Verdict != Unproven || r.Reason != ReasonUnconfigured {
		t.Fatalf("nil checker: %+v", r)
	}
}

// The parser refuses what obscenity's refuses, and the compiled regexp is compilePatternToRegExp's.
func TestPatterns(t *testing.T) {
	for raw, want := range map[string]string{
		"porn":       "(?s)porn",
		"|ass":       `(?s)\bass`,
		"oanal|":     `(?s)oanal\b`,
		"|prick[s]|": `(?s)\bprick(?:s)?\b`,
		"f[?]ck":     `(?s)f(?:.)?ck`,
		"[or]gasm":   `(?s)(?:or)?gasm`,
		"who're":     `(?s)who're`,
		`a\?b`:       `(?s)a\?b`,
		"a-b c":      `(?s)a-b c`,
	} {
		pt, err := parsePattern(raw)
		if err != nil {
			t.Errorf("%s: %v", raw, err)
			continue
		}
		re, err := compilePattern(pt)
		if err != nil || re.String() != want {
			t.Errorf("%s: %v %v, want %s", raw, re, err, want)
		}
	}
	for _, raw := range []string{"", "|", "||", "[a]", "a|b", "[|a]", "[[a]]", "a]", "[a", `a\`, `a\b`, "[a][b]", "café"} {
		pt, err := parsePattern(raw)
		if err == nil {
			_, err = compilePattern(pt)
		}
		if err == nil {
			t.Errorf("%q: accepted", raw)
		}
	}
}

// TestListVersionVectors runs the vectors profanityListVersion (src/server/services/profanity-list.service.ts)
// also runs, so a stamp reads alike in Node and here.
func TestListVersionVectors(t *testing.T) {
	raw, err := os.ReadFile("../modelface/title-held-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Vectors []struct {
			Blocked []string  `json:"blocked"`
			Allowed *[]string `json:"allowed"`
			Version string    `json:"version"`
		} `json:"listVersionVectors"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Vectors) < 3 {
		t.Fatalf("shared table has %d vectors", len(table.Vectors))
	}
	for i, v := range table.Vectors {
		var allowed []string
		if v.Allowed != nil {
			allowed = *v.Allowed
			if allowed == nil {
				allowed = []string{}
			}
		}
		if got := ListVersion(v.Blocked, allowed); got != v.Version {
			t.Errorf("vector %d: got %s, want %s", i, got, v.Version)
		}
	}
}

// ListVersion is the managed lists' version, and "" whenever they are not what Node enforces.
func TestCheckerListVersion(t *testing.T) {
	d, err := Shipped()
	if err != nil {
		t.Fatal(err)
	}
	// Letters only, so every entry stays distinct once cleaned.
	letters := func(i int) string {
		out := ""
		for n := i + 1; n > 0; n = (n - 1) / 26 {
			out = string(rune('a'+(n-1)%26)) + out
		}
		return out
	}
	words := func(n int) string {
		var b strings.Builder
		b.WriteString(`{"id":1,"data":[`)
		for i := 0; i < n; i++ {
			if i > 0 {
				b.WriteString(",")
			}
			fmt.Fprintf(&b, `"zqvox%s"`, letters(i))
		}
		b.WriteString(`]}`)
		return b.String()
	}
	now := time.Unix(2_000_000, 0)
	cache := &countingCache{rows: map[string]string{
		KeyPrefix + TypeBenign:  `{"data":[]}`,
		KeyPrefix + TypeBlocked: words(5000),
	}}
	flag := &fakeFlag{on: true}
	ck := &Checker{Data: d, Redis: cache, Flag: flag, Now: func() time.Time { return now }}
	ctx := context.Background()

	first := ck.ListVersion(ctx)
	if len(first) != 16 {
		t.Fatalf("a managed list has a version, got %q", first)
	}
	cache.rows[KeyPrefix+TypeBlocked] = words(5001)
	if got := ck.ListVersion(ctx); got != first {
		t.Fatalf("a read is shared for ShareInterval, got %q want %q", got, first)
	}
	now = now.Add(ShareInterval)
	if got := ck.ListVersion(ctx); got == first || len(got) != 16 {
		t.Fatalf("an edited list has a new version, got %q after %q", got, first)
	}
	cache.rows[KeyPrefix+TypeBlocked] = words(1)
	now = now.Add(ShareInterval)
	if got := ck.ListVersion(ctx); got != "" {
		t.Fatalf("a list below the floor is not the managed list, got %q", got)
	}
	cache.rows[KeyPrefix+TypeBlocked] = words(5000)
	now = now.Add(ShareInterval)
	*flag = fakeFlag{off: true}
	if got := ck.ListVersion(ctx); got != "" {
		t.Fatalf("flag off, got %q", got)
	}
	*flag = fakeFlag{}
	if got := ck.ListVersion(ctx); got != "" {
		t.Fatalf("flag unknown, got %q", got)
	}
	var nilChecker *Checker
	if got := nilChecker.ListVersion(ctx); got != "" {
		t.Fatalf("nil checker, got %q", got)
	}
}
