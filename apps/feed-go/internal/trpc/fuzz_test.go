package trpc

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"
)

// FuzzDecodeEnvelope: DecodeEnvelope never panics; an accepted envelope is a JSON object with an own,
// case-sensitive `json` key holding an object (what the app's unionDeserialize reads as a superjson
// envelope that a z.object input accepts), and yields a non-nil map with every ["undefined"]-annotated
// top-level key removed; and ParseInput, reading the same bytes from the `input` query parameter, gives
// the same answer. Seed corpus: testdata/fuzz/FuzzDecodeEnvelope.
func FuzzDecodeEnvelope(f *testing.F) {
	f.Add([]byte(`{"json":{"modelId":7,"cursor":null},"meta":{"values":{"cursor":["undefined"]},"v":1}}`))
	f.Add([]byte(`{"json":null}`))
	f.Fuzz(func(t *testing.T, raw []byte) {
		out, err := DecodeEnvelope(raw, DecodeOptions{})
		if err == nil {
			if out == nil {
				t.Fatalf("DecodeEnvelope(%q, DecodeOptions{}) = nil map, nil error", raw)
			}
			var top map[string]json.RawMessage
			if json.Unmarshal(raw, &top) != nil || top == nil {
				t.Fatalf("DecodeEnvelope(%q, DecodeOptions{}) accepted a non-object", raw)
			}
			body, ok := top["json"]
			if !ok || len(body) == 0 || body[0] != '{' {
				t.Fatalf("DecodeEnvelope(%q, DecodeOptions{}) accepted an input without an object under an exact \"json\" key", raw)
			}
			// `meta` and `values` are read case-sensitively, as superjson reads them.
			var meta, values map[string]json.RawMessage
			if json.Unmarshal(top["meta"], &meta) == nil && json.Unmarshal(meta["values"], &values) == nil {
				for path, ann := range values {
					var typ []any
					if json.Unmarshal(ann, &typ) == nil && len(typ) > 0 && typ[0] == "undefined" {
						if _, ok := out[path]; ok {
							t.Fatalf("DecodeEnvelope(%q, DecodeOptions{}) kept %q, annotated undefined", raw, path)
						}
					}
				}
			}
		}
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/image.getImagesAsPostsInfinite?input="+url.QueryEscape(string(raw)), nil)
		got, gerr := ParseInput(r, DecodeOptions{})
		if (err == nil) != (gerr == nil) || !reflect.DeepEqual(out, got) {
			t.Fatalf("ParseInput = %v, %v; DecodeEnvelope = %v, %v (raw %q)", got, gerr, out, err, raw)
		}
	})
}
