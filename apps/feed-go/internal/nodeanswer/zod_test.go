package nodeanswer

import (
	"encoding/json"
	"testing"
)

// ZodErrorBody writes JSON.stringify({ error: zodError }): name, then the message zod 4 builds as
// JSON.stringify(issues, null, 2), escaped as JSON.stringify escapes a string. The expected bytes are
// literal (node: JSON.stringify({error:{name:'ZodError',message:JSON.stringify(issues,null,2)}})).
func TestZodErrorBody(t *testing.T) {
	issue := `{"code":"invalid_value","values":["a","b"],"path":["k"],"message":"Invalid option: expected one of \"a\"|\"b\""}`
	got, ok := ZodErrorBody([]string{issue, `{"path":[],"x":[]}`})
	want := `{"error":{"name":"ZodError","message":"[\n  {\n    \"code\": \"invalid_value\",\n    \"values\": [\n      \"a\",\n      \"b\"\n    ],\n    \"path\": [\n      \"k\"\n    ],\n    \"message\": \"Invalid option: expected one of \\\"a\\\"|\\\"b\\\"\"\n  },\n  {\n    \"path\": [],\n    \"x\": []\n  }\n]"}}`
	if !ok || string(got) != want {
		t.Errorf("body %v\n  %s\nwant\n  %s", ok, got, want)
	}
	if !json.Valid(got) {
		t.Error("body is not JSON")
	}
	if _, ok := ZodErrorBody([]string{`{"message":"é"}`}); ok {
		t.Error("a non-ASCII message was written")
	}
	if _, ok := ZodErrorBody([]string{`not json`}); ok {
		t.Error("an issue that is not JSON was written")
	}
	if got, ok := ZodErrorBody(nil); !ok || string(got) != `{"error":{"name":"ZodError","message":"[]"}}` {
		t.Errorf("no issues: %v %s", ok, got)
	}
}

// CompactASCII drops the file's indentation and refuses text ZodErrorBody could not write.
func TestCompactASCII(t *testing.T) {
	if got, ok := CompactASCII(json.RawMessage("{\n  \"a\": [\n    1,\n    2\n  ]\n}")); !ok || got != `{"a":[1,2]}` {
		t.Errorf("compact: %v %q", ok, got)
	}
	for _, bad := range []string{`{"a":"é"}`, `{"a":`, "{\"a\":\"\x01\"}"} {
		if _, ok := CompactASCII(json.RawMessage(bad)); ok {
			t.Errorf("%q: accepted", bad)
		}
	}
}
