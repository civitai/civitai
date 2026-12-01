package feed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// v1InputPortsOn is every input answer of this batch on, with the shapes production already serves
// (repeated filters, tags) and the first batch's answers.
var v1InputPortsOn = V1Ports{
	Tags: true, RepeatedFilters: true, AnswerRepeatedKey: true, AnswerInputBool: true, AnswerSort: true,
	AnswerInputNumber: true, AnswerInputUsername: true, AnswerInputPeriod: true, AnswerInputType: true,
	AnswerInputIDs: true, AnswerTags: true,
}

// The `/api/v1/images` 400 to the queries FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER, _INPUT_USERNAME,
// _INPUT_PERIOD, _INPUT_TYPE, _INPUT_IDS and _TAGS answer: `res.status(400).json({ error: zodError })`,
// each body literal as the app's own stack wrote it (imagesEndpointSchema.safeParse of the req.query
// each query parses to, zod 4.6.7, JSON.stringify({ error }), 2026-12-01). Off (the first batch's
// switches and the production shapes still on), each is handed back with the reason it had. Red before
// the change: every one was its fallback with the switches on too.
func TestV1InputAnswersAsTheAppWritesThem(t *testing.T) {
	off := v1InputPortsOn
	off.AnswerInputNumber, off.AnswerInputUsername, off.AnswerInputPeriod, off.AnswerInputType = false, false, false, false
	off.AnswerInputIDs, off.AnswerTags = false, false
	for _, c := range []struct {
		name, query, offReason, body string
	}{
		{"limit NaN: numericString's custom issue names the value", "limit=abc", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'abc' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"limit\"\n    ]\n  }\n]"}}`},
		{"limit above its maximum", "limit=201", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 200,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too big: expected number to be <=200\"\n  }\n]"}}`},
		{"limit below its minimum", "limit=-1", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": true,\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Too small: expected number to be >=0\"\n  }\n]"}}`},
		{"a NaN value holding a quote and backslashes, escaped twice", "page=a%22b%5C%5Cc", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'a\\\"b\\\\\\\\c' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"page\"\n    ]\n  }\n]"}}`},
		{"username outside its pattern", "username=a-b", "v1-input-username",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"string\",\n    \"code\": \"invalid_format\",\n    \"format\": \"regex\",\n    \"pattern\": \"/^[A-Za-z0-9_]*$/\",\n    \"path\": [\n      \"username\"\n    ],\n    \"message\": \"The \\\"username\\\" field can only contain letters, numbers, and _.\"\n  }\n]"}}`},
		{"period outside MetricTimeframe", "period=x", "v1-input-period",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"Day\",\n      \"Week\",\n      \"Month\",\n      \"Year\",\n      \"AllTime\"\n    ],\n    \"path\": [\n      \"period\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"Day\\\"|\\\"Week\\\"|\\\"Month\\\"|\\\"Year\\\"|\\\"AllTime\\\"\"\n  }\n]"}}`},
		{"type outside MediaType", "type=x", "v1-input-type",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"image\",\n      \"video\",\n      \"audio\"\n    ],\n    \"path\": [\n      \"type\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"image\\\"|\\\"video\\\"|\\\"audio\\\"\"\n  }\n]"}}`},
		{"repeated ids: a NaN element and a 0, at their indices", "ids=a&ids=%203%20&ids=0", "v1-input-ids",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"ids\",\n      0\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  },\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": false,\n    \"path\": [\n      \"ids\",\n      2\n    ],\n    \"message\": \"Too small: expected number to be >0\"\n  }\n]"}}`},
		{"an empty ids is a 0 at index 0", "ids=", "v1-input-ids",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": false,\n    \"path\": [\n      \"ids\",\n      0\n    ],\n    \"message\": \"Too small: expected number to be >0\"\n  }\n]"}}`},
		{"more than 100 ids: the array's one issue", "ids=1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101", "v1-input-ids",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"array\",\n    \"code\": \"too_big\",\n    \"maximum\": 100,\n    \"inclusive\": true,\n    \"path\": [\n      \"ids\"\n    ],\n    \"message\": \"Too big: expected array to have <=100 items\"\n  }\n]"}}`},
		{"tags: only the NaN parts (0, -1 and an empty part are numbers)", "tags=a,0,-1,,b", "v1-tags",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"tags\",\n      0\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  },\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"tags\",\n      4\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  }\n]"}}`},
		{"browsingLevel NaN (z.coerce: no value named)", "browsingLevel=abc", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  }\n]"}}`},
		{"browsingLevel below 0", "browsingLevel=-1", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_small\",\n    \"minimum\": 0,\n    \"inclusive\": true,\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Too small: expected number to be >=0\"\n  }\n]"}}`},
		{"browsingLevel past int32", "browsingLevel=2147483648", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"origin\": \"number\",\n    \"code\": \"too_big\",\n    \"maximum\": 2147483647,\n    \"inclusive\": true,\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Too big: expected number to be <=2147483647\"\n  }\n]"}}`},
		{"every kind at once, in the schema's key order", "limit=abc&page=z&username=a-b&period=x&browsingLevel=q&tags=a&type=q", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'abc' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"limit\"\n    ]\n  },\n  {\n    \"message\": \"'z' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"page\"\n    ]\n  },\n  {\n    \"origin\": \"string\",\n    \"code\": \"invalid_format\",\n    \"format\": \"regex\",\n    \"pattern\": \"/^[A-Za-z0-9_]*$/\",\n    \"path\": [\n      \"username\"\n    ],\n    \"message\": \"The \\\"username\\\" field can only contain letters, numbers, and _.\"\n  },\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"Day\",\n      \"Week\",\n      \"Month\",\n      \"Year\",\n      \"AllTime\"\n    ],\n    \"path\": [\n      \"period\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"Day\\\"|\\\"Week\\\"|\\\"Month\\\"|\\\"Year\\\"|\\\"AllTime\\\"\"\n  },\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  },\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"tags\",\n      0\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  },\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"image\",\n      \"video\",\n      \"audio\"\n    ],\n    \"path\": [\n      \"type\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"image\\\"|\\\"video\\\"|\\\"audio\\\"\"\n  }\n]"}}`},
		{"a value the schema takes but this service does not serve adds no issue", "page=%2B5&period=x", "v1-input-number",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"Day\",\n      \"Week\",\n      \"Month\",\n      \"Year\",\n      \"AllTime\"\n    ],\n    \"path\": [\n      \"period\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"Day\\\"|\\\"Week\\\"|\\\"Month\\\"|\\\"Year\\\"|\\\"AllTime\\\"\"\n  }\n]"}}`},
		{"tags: a 0 adds no issue, the NaN part does", "tags=0,x", "v1-tags",
			`{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"NaN\",\n    \"path\": [\n      \"tags\",\n      1\n    ],\n    \"message\": \"Invalid input: expected number, received NaN\"\n  }\n]"}}`},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, err := ParseV1With(c.query, v1InputPortsOn)
			a, ok := nodeanswer.From(err)
			if !ok || a.Kind != nodeanswer.V1ImagesInputInvalid || a.Status != 400 || a.CacheControl != "" || string(a.Body) != c.body {
				t.Fatalf("on: %+v (%v)\n got body %s\nwant body %s", a, err, a.Body, c.body)
			}
			_, err = ParseV1With(c.query, off)
			if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != c.offReason {
				t.Fatalf("off: %v (answered %v), want the plain %s", err, answered, c.offReason)
			}
		})
	}
}

// What the ports leave handed back, with every switch on: a spelling Number() reads that this service
// does not (an exponent, a fraction, a non-ASCII byte: their issue, if any, is not modelled), and a
// value the schema takes that is not served, alone (no issue: the narrower `-other` reason).
func TestV1InputPortsLeave(t *testing.T) {
	for query, reason := range map[string]string{
		"limit=1e3":              "v1-input-number", // Number reads 1000: too_big, not modelled
		"page=%2B5":              "v1-input-number-other",
		"limit=":                 "v1-input-number-other", // Number('') is 0: in range, not served
		"browsingLevel=":         "v1-input-number-other",
		"page=1.5":               "v1-input-number",
		"page=%C3%A9":            "v1-input-number",
		"limit=1e3&period=x":     "v1-input-number", // limit is decided first, and is not decided here
		"ids=%2B5":               "v1-input-ids-other",
		"ids=1.5":                "v1-input-ids",
		"ids=3000000000":         "v1-input-ids-other", // past int4: zod takes it
		"tags=0":                 "v1-tags-other",
		"tags=1.5":               "v1-tags",
		"tags=Infinity":          "v1-tags", // z.number() refuses Infinity: not modelled
		"page=Infinity&period=x": "v1-input-number",
	} {
		_, err := ParseV1With(query, v1InputPortsOn)
		if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != reason {
			t.Errorf("%s: %v (answered %v), want the plain %s", query, err, answered, reason)
		}
	}
}

// A query mixing an answered issue with one of a kind whose switch is off is handed back under the
// first issue's reason, as the first batch does.
func TestV1InputAnswersNeedEveryKindsSwitch(t *testing.T) {
	p := v1InputPortsOn
	p.AnswerInputType = false
	_, err := ParseV1With("period=x&type=q", p)
	if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != "v1-input-period" {
		t.Fatalf("%v (answered %v), want the plain v1-input-period", err, answered)
	}
}

// Each answer names the ports it took (Answer.Ports, the answered count's labels), the first batch's
// kinds none.
func TestV1InputAnswerPorts(t *testing.T) {
	for query, want := range map[string]string{
		"limit=abc":                 "input-number",
		"period=x&type=q":           "input-period,input-type",
		"username=a-b&ids=0&tags=a": "input-username,input-ids,tags",
		"sort=x":                    "",
	} {
		_, err := ParseV1With(query, v1InputPortsOn)
		a, ok := nodeanswer.From(err)
		if !ok {
			t.Fatalf("%s: %v, want an answer", query, err)
		}
		got := ""
		for i, p := range a.Ports {
			if i > 0 {
				got += ","
			}
			got += p
		}
		if got != want || (want == "" && a.Ports != nil) {
			t.Errorf("%s: ports %q (%#v), want %q", query, got, a.Ports, want)
		}
	}
}

// jsNumber is Number()'s reading, for ASCII: literal inputs and classes.
func TestJSNumber(t *testing.T) {
	for _, c := range []struct {
		in    string
		n     int
		class int
	}{
		{"abc", 0, jsNaN}, {"1_000", 0, jsNaN}, {".", 0, jsNaN}, {"-", 0, jsNaN}, {"e5", 0, jsNaN},
		{"+0x10", 0, jsNaN}, {"infinity", 0, jsNaN}, {"0x", 0, jsNaN}, {"1 2", 0, jsNaN}, {"\x00", 0, jsNaN},
		{"", 0, jsInt}, {"  ", 0, jsInt}, {" 7 ", 7, jsInt}, {"-3", -3, jsInt}, {"+5", 5, jsInt}, {"007", 7, jsInt},
		{"\t12\n", 12, jsInt}, {"999999999999999", 999999999999999, jsInt},
		{"1.5", 0, jsUndecided}, {"1.", 0, jsUndecided}, {".5", 0, jsUndecided}, {"1e3", 0, jsUndecided},
		{"Infinity", 0, jsUndecided}, {"-Infinity", 0, jsUndecided}, {"0x1F", 0, jsUndecided}, {"0b11", 0, jsUndecided},
		{"0o7", 0, jsUndecided}, {"1234567890123456", 0, jsUndecided}, {"\u00a07", 0, jsUndecided}, {"é", 0, jsUndecided},
	} {
		if n, class := jsNumber(c.in); n != c.n || class != c.class {
			t.Errorf("jsNumber(%q) = %d, %d; want %d, %d", c.in, n, class, c.n, c.class)
		}
	}
}

// FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR: a cursor in keysetCursorSchema's Date spelling carries the
// same 400 as any other cursor that is no feed offset (toISOString prints it back as sent), counted on
// the date-cursor port. Off, it stays the plain v1-cursor fallback, as before.
func TestV1DateCursorAnswer(t *testing.T) {
	const cursor = "2024-01-15T10:20:30.123Z"
	err := AssertFeedOffsetCursorWith(cursor, true)
	a, ok := nodeanswer.From(err)
	if !ok || a.Kind != nodeanswer.V1ImagesCursor || a.Status != 400 || a.CacheControl != "no-store, max-age=0" ||
		string(a.Body) != `{"message":"Invalid cursor: not a feed offset \"2024-01-15T10:20:30.123Z\""}` ||
		len(a.Ports) != 1 || a.Ports[0] != "date-cursor" || fallback.Reason(err) != "v1-cursor" {
		t.Fatalf("on: %+v (%v)", a, err)
	}
	err = AssertFeedOffsetCursorWith(cursor, false)
	if _, answered := nodeanswer.From(err); answered || fallback.Reason(err) != "v1-cursor" {
		t.Fatalf("off: %v (answered %v), want the plain v1-cursor", err, answered)
	}
	// Any other cursor's answer is unchanged by the switch, and names no port.
	for _, on := range []bool{true, false} {
		a, ok := nodeanswer.From(AssertFeedOffsetCursorWith("abc", on))
		if !ok || string(a.Body) != `{"message":"Invalid cursor: not a feed offset \"abc\""}` || a.Ports != nil {
			t.Fatalf("abc (switch %v): %+v", on, a)
		}
	}
}
