package feed

import (
	"math"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// v1SpellingPortsOn is v1InputPortsOn with FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION and
// _ANSWER_INPUT_SPELLING on.
var v1SpellingPortsOn = func() V1Ports {
	p := v1InputPortsOn
	p.AnswerInputFraction, p.AnswerInputSpelling = true, true
	return p
}()

// The `/api/v1/images` 400 to the queries FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION and
// _ANSWER_INPUT_SPELLING answer, each body literal as the app's own stack wrote it (the worktree's
// imagesEndpointSchema.safeParse of the req.query each query parses to, zod 4.6.7,
// JSON.stringify({ error }), 2026-12-01), with the ports the answer is counted on. Off (the base
// switches still on), each is handed back with the reason it had before. Red before the change: every
// one was its fallback with the switches on too.
func TestV1SpellingAnswersAsTheAppWritesThem(t *testing.T) {
	for _, c := range []struct {
		name, query, offReason, ports, body string
	}{
		{"browsingLevel 1.5: its .int() issue alone", "browsingLevel=1.5", "v1-input-number", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"browsingLevel -1.5: still the .int() issue alone, no range issue", "browsingLevel=-1.5", "v1-input-number", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"browsingLevel 2147483647.5: the .int() issue, not the maximum's", "browsingLevel=2147483647.5", "v1-input-number", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"limit 200.5: numericString has no .int(), so the maximum's issue", "limit=200.5", "v1-input-number", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 200,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too big: expected number to be <=200\"\n  }\n]"}}`},
		{"limit -0.5: the minimum's issue", "limit=-0.5", "v1-input-number", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too small: expected number to be >=0\"\n  }\n]"}}`},
		{"ids 1.5: ids.int at its index", "ids=1.5", "v1-input-ids", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"ids\",\n      0\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"ids: a fraction of each sign and a leading dot, at their indices", "ids=1,0.5,-1.5,.5", "v1-input-ids", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"ids\",\n      1\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  },\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"ids\",\n      2\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  },\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"ids\",\n      3\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"ids -0.0 is -0: the positive check's issue", "ids=-0.0", "v1-input-ids", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": false,\n    \"path\": [\n      \"ids\",\n      0\n    ],\n    \"message\": \"Too small: expected number to be >0\"\n  }\n]"}}`},
		{"repeated ids: a NaN element and a fraction", "ids=a&ids=2.5", "v1-input-ids", "input-ids,input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"ids\",\n      0\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  },\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"ids\",\n      1\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"limit Infinity", "limit=Infinity", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  }\n]"}}`},
		{"limit -Infinity names its sign", "limit=-Infinity", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"-Infinity\",\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Invalid input: expected number, received -Infinity\"\n  }\n]"}}`},
		{"limit +Infinity reads as Infinity", "limit=%2BInfinity", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  }\n]"}}`},
		{"limit 1e3: the maximum's issue", "limit=1e3", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 200,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too big: expected number to be <=200\"\n  }\n]"}}`},
		{"limit 1E3: the same", "limit=1E3", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 200,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too big: expected number to be <=200\"\n  }\n]"}}`},
		{"limit 1e400 overflows to Infinity", "limit=1e400", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  }\n]"}}`},
		{"limit -1e2: the minimum's issue", "limit=-1e2", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too small: expected number to be >=0\"\n  }\n]"}}`},
		{"limit 0xFF reads 255", "limit=0xFF", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 200,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too big: expected number to be <=200\"\n  }\n]"}}`},
		{"limit .5e3 with white space around it", "limit=%20.5e3%09", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 200,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too big: expected number to be <=200\"\n  }\n]"}}`},
		{"page Infinity: numericString's non-finite issue", "page=Infinity", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"page\"\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  }\n]"}}`},
		{"postId -1e400 overflows to -Infinity", "postId=-1e400", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"-Infinity\",\n    \"path\": [\n      \"postId\"\n    ],\n    \"message\": \"Invalid input: expected number, received -Infinity\"\n  }\n]"}}`},
		{"browsingLevel Infinity", "browsingLevel=Infinity", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  }\n]"}}`},
		{"browsingLevel 1e10: the maximum's issue", "browsingLevel=1e10", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 2147483647,\n    \"inclusive\": true,\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Too big: expected number to be <=2147483647\"\n  }\n]"}}`},
		{"browsingLevel -.5e1 is -5: the minimum's issue", "browsingLevel=-.5e1", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": true,\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Too small: expected number to be >=0\"\n  }\n]"}}`},
		{"browsingLevel 1.5e0: an exponent reading a fraction is the .int() issue", "browsingLevel=1.5e0", "v1-input-number", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"ids: Infinity, -Infinity, an underflow to 0 and 0x0, at their indices", "ids=Infinity,-Infinity,1e-400,0x0", "v1-input-ids", "input-spelling",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"ids\",\n      0\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  },\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"-Infinity\",\n    \"path\": [\n      \"ids\",\n      1\n    ],\n    \"message\": \"Invalid input: expected number, received -Infinity\"\n  },\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": false,\n    \"path\": [\n      \"ids\",\n      2\n    ],\n    \"message\": \"Too small: expected number to be >0\"\n  },\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": false,\n    \"path\": [\n      \"ids\",\n      3\n    ],\n    \"message\": \"Too small: expected number to be >0\"\n  }\n]"}}`},
		{"every new kind with the old, in the schema's key order", "limit=Infinity&page=x&ids=1.5,1e400&browsingLevel=1.5&period=x", "v1-input-number", "input-spelling,input-number,input-period,input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  },\n  {\n    \"message\": \"'x' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"page\"\n    ]\n  },\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"ids\",\n      0\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  },\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"ids\",\n      1\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  },\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"Day\",\n      \"Week\",\n      \"Month\",\n      \"Year\",\n      \"AllTime\"\n    ],\n    \"path\": [\n      \"period\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"Day\\\"|\\\"Week\\\"|\\\"Month\\\"|\\\"Year\\\"|\\\"AllTime\\\"\"\n  },\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
		{"an accepted fraction adds no issue", "limit=2.5&period=x", "v1-input-number", "input-period",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"Day\",\n      \"Week\",\n      \"Month\",\n      \"Year\",\n      \"AllTime\"\n    ],\n    \"path\": [\n      \"period\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"Day\\\"|\\\"Week\\\"|\\\"Month\\\"|\\\"Year\\\"|\\\"AllTime\\\"\"\n  }\n]"}}`},
		{"an accepted exponent adds no issue", "page=1e2&type=q", "v1-input-number", "input-type",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"image\",\n      \"video\",\n      \"audio\"\n    ],\n    \"path\": [\n      \"type\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"image\\\"|\\\"video\\\"|\\\"audio\\\"\"\n  }\n]"}}`},
		{"an accepted id spelling adds no issue to its neighbours'", "ids=1e2,0.5,1.0", "v1-input-ids", "input-fraction",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"ids\",\n      1\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, err := ParseV1With(c.query, v1SpellingPortsOn)
			a, ok := nodeanswer.From(err)
			if !ok || a.Kind != nodeanswer.V1ImagesInputInvalid || a.Status != 400 || a.CacheControl != "" || string(a.Body) != c.body {
				t.Fatalf("on: %+v (%v)\n got body %s\nwant body %s", a, err, a.Body, c.body)
			}
			if got := strings.Join(a.Ports, ","); got != c.ports {
				t.Errorf("on: ports %q, want %q", got, c.ports)
			}
			// The answer stands for its first issue's fallback: an accepted value is no issue, so the
			// next key's.
			onReason := map[string]string{"limit=2.5&period=x": "v1-input-period", "page=1e2&type=q": "v1-input-type"}[c.query]
			if onReason == "" {
				onReason = c.offReason
			}
			if fallback.Reason(err) != onReason {
				t.Errorf("on: the answer stands for %q, want the first issue's %q", fallback.Reason(err), onReason)
			}
			_, err = ParseV1With(c.query, v1InputPortsOn)
			if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != c.offReason {
				t.Fatalf("off: %v (answered %v), want the plain %s", err, answered, c.offReason)
			}
		})
	}
}

// What the widenings leave handed back, with both on: a value the schema takes (no issue: the
// spelling's own reason, the first such value's), an integer past 2^53-1 (`.int()`'s safe-integer
// issue comes with the range's: not modelled), a non-ASCII byte, and `tags` (not widened).
func TestV1SpellingLeaves(t *testing.T) {
	for query, reason := range map[string]string{
		"limit=2.5":                        "v1-input-fraction-other", // numericString has no .int()
		"page=1.5":                         "v1-input-fraction-other",
		"page=1e2":                         "v1-input-spelling-other",
		"limit=0x10":                       "v1-input-spelling-other",
		"ids=1.0":                          "v1-input-fraction-other",
		"ids=1e2":                          "v1-input-spelling-other",
		"limit=1.5&page=1e2":               "v1-input-fraction-other",
		"browsingLevel=1e16":               "v1-input-number",
		"browsingLevel=0x20000000000000":   "v1-input-number",
		"ids=1e16":                         "v1-input-ids",
		"ids=-1e16":                        "v1-input-ids",
		"page=1.5%C3%A9":                   "v1-input-number",
		"page=%C2%A01.5":                   "v1-input-number",
		"tags=1.5":                         "v1-tags",
		"tags=Infinity":                    "v1-tags",
		"limit=12345678901234567&period=x": "v1-input-number", // a digit run past 15 digits: not read here
	} {
		_, err := ParseV1With(query, v1SpellingPortsOn)
		if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != reason {
			t.Errorf("%s: %v (answered %v), want the plain %s", query, err, answered, reason)
		}
	}
}

// Each widening decides only its own spelling, and only for the keys of a base switch that is on.
func TestV1SpellingSwitchesAreApart(t *testing.T) {
	onlyFraction, onlySpelling := v1InputPortsOn, v1InputPortsOn
	onlyFraction.AnswerInputFraction = true
	onlySpelling.AnswerInputSpelling = true
	noNumber, noIDs := v1SpellingPortsOn, v1SpellingPortsOn
	noNumber.AnswerInputNumber = false
	noIDs.AnswerInputIDs = false
	for _, c := range []struct {
		name   string
		ports  V1Ports
		query  string
		answer bool
		reason string
	}{
		{"fraction alone answers a fraction", onlyFraction, "browsingLevel=1.5", true, "v1-input-number"},
		{"fraction alone leaves an exponent", onlyFraction, "limit=1e3", false, "v1-input-number"},
		{"fraction alone leaves Infinity", onlyFraction, "page=Infinity&period=x", false, "v1-input-number"},
		{"fraction alone leaves an ids exponent", onlyFraction, "ids=1e400", false, "v1-input-ids"},
		{"spelling alone answers an exponent", onlySpelling, "limit=1e3", true, "v1-input-number"},
		{"spelling alone leaves a fraction", onlySpelling, "browsingLevel=1.5", false, "v1-input-number"},
		{"spelling alone leaves an ids fraction", onlySpelling, "ids=1.5", false, "v1-input-ids"},
		{"without the number answer, a number key is handed back", noNumber, "browsingLevel=1.5", false, "v1-input-number"},
		{"without the number answer, ids still answer", noNumber, "ids=1.5", true, "v1-input-ids"},
		{"without the ids answer, ids are handed back", noIDs, "ids=Infinity", false, "v1-input-ids"},
		{"without the ids answer, a number key still answers", noIDs, "limit=Infinity", true, "v1-input-number"},
	} {
		_, err := ParseV1With(c.query, c.ports)
		if _, answered := nodeanswer.From(err); answered != c.answer || fallback.Reason(err) != c.reason {
			t.Errorf("%s (%s): %v (answered %v), want answered %v under %s", c.name, c.query, err, answered, c.answer, c.reason)
		}
	}
}

// The hand-back reasons of the widenings count on their own ports, with their switches on.
func TestV1SpellingPortOf(t *testing.T) {
	for _, c := range []struct {
		reason, port string
		on           V1Ports
	}{
		{"v1-input-fraction-other", "input-fraction", V1Ports{AnswerInputFraction: true}},
		{"v1-input-spelling-other", "input-spelling", V1Ports{AnswerInputSpelling: true}},
	} {
		if port, on := V1InputPortOf(c.reason, c.on); port != c.port || !on {
			t.Errorf("%s: %q %v, want %q on", c.reason, port, on, c.port)
		}
		if port, on := V1InputPortOf(c.reason, V1Ports{}); port != c.port || on {
			t.Errorf("%s off: %q %v, want %q off", c.reason, port, on, c.port)
		}
	}
}

// readJSNumber is Number()'s reading of the spellings it models (each value as node printed
// Number(s), 2026-12-01), and refuses the rest. A unit of the reader: it holds before the switches are
// wired too.
func TestReadJSNumber(t *testing.T) {
	inf, ninf := math.Inf(1), math.Inf(-1)
	for _, c := range []struct {
		in    string
		f     float64
		spell jsSpelling
		neg   bool // -0 (any other negative's sign is c.f's)
	}{
		{"1.5", 1.5, jsSpellFraction, false}, {"-1.5", -1.5, jsSpellFraction, false}, {"+1.5", 1.5, jsSpellFraction, false},
		{".5", 0.5, jsSpellFraction, false}, {"5.", 5, jsSpellFraction, false}, {"-.5", -0.5, jsSpellFraction, false},
		{"00.5", 0.5, jsSpellFraction, false}, {"1.0", 1, jsSpellFraction, false}, {"  2.5  ", 2.5, jsSpellFraction, false},
		{"\v.5\f", 0.5, jsSpellFraction, false}, {"2147483647.5", 2147483647.5, jsSpellFraction, false},
		{"9007199254740993.5", 9007199254740994, jsSpellFraction, false}, {"-0.0", 0, jsSpellFraction, true},
		{"1.e2", 100, jsSpellOther, false}, {"1e2", 100, jsSpellOther, false}, {"1E2", 100, jsSpellOther, false},
		{".5e1", 5, jsSpellOther, false}, {"1e+2", 100, jsSpellOther, false}, {"1e-2", 0.01, jsSpellOther, false},
		{"-1e2", -100, jsSpellOther, false}, {"\t1e2\n", 100, jsSpellOther, false}, {"1e-400", 0, jsSpellOther, false},
		{"Infinity", inf, jsSpellOther, false}, {"+Infinity", inf, jsSpellOther, false}, {"-Infinity", ninf, jsSpellOther, false},
		{" Infinity\t", inf, jsSpellOther, false}, {"1e400", inf, jsSpellOther, false}, {"-1e400", ninf, jsSpellOther, false},
		{"0x10", 16, jsSpellOther, false}, {"0X1f", 31, jsSpellOther, false}, {"0o17", 15, jsSpellOther, false},
		{"0b101", 5, jsSpellOther, false}, {"0x1fffffffffffff", 9007199254740991, jsSpellOther, false},
	} {
		f, spell, ok := readJSNumber(c.in)
		if !ok || f != c.f || spell != c.spell || math.Signbit(f) != (c.neg || c.f < 0) {
			t.Errorf("readJSNumber(%q) = %v, %d, %v; want %v, %d", c.in, f, spell, ok, c.f, c.spell)
		}
	}
	// NaN to Number() (-0x10 and the rest), a plain integer (jsNumber's), a digit run past 15 digits, a
	// radix literal past 2^53-1, a non-ASCII byte.
	for _, in := range []string{
		"-0x10", "+0x10", "0x", "1.5e", "1e", "1_0", "infinity", "INFINITY", "1.2.3", "0x1p3", "1e2.5", "abc", ".", "",
		"7", "-3", "1234567890123456", "0x20000000000000", "1.5\u00e9", "\u00a01.5",
	} {
		if f, spell, ok := readJSNumber(in); ok {
			t.Errorf("readJSNumber(%q) = %v, %d, read; want it refused", in, f, spell)
		}
	}
}
