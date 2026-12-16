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
// the same answer. Each holds with HandBackNestedUndefined off and on, and on only ever refuses what
// off accepts, never reads it otherwise. Seed corpus: testdata/fuzz/FuzzDecodeEnvelope.
func FuzzDecodeEnvelope(f *testing.F) {
	f.Add([]byte(`{"json":{"modelId":7,"cursor":null},"meta":{"values":{"cursor":["undefined"]},"v":1}}`))
	f.Add([]byte(`{"json":null}`))
	f.Add([]byte(`{"json":{"tags":[1,2]},"meta":{"values":{"tags.1":["undefined"]}}}`))
	f.Fuzz(func(t *testing.T, raw []byte) {
		var offOut map[string]any
		var offErr error
		for _, opt := range []DecodeOptions{{}, {HandBackNestedUndefined: true}} {
			out, err := DecodeEnvelope(raw, opt)
			if err == nil {
				if out == nil {
					t.Fatalf("DecodeEnvelope(%q, %+v) = nil map, nil error", raw, opt)
				}
				var top map[string]json.RawMessage
				if json.Unmarshal(raw, &top) != nil || top == nil {
					t.Fatalf("DecodeEnvelope(%q, %+v) accepted a non-object", raw, opt)
				}
				body, ok := top["json"]
				if !ok || len(body) == 0 || body[0] != '{' {
					t.Fatalf("DecodeEnvelope(%q, %+v) accepted an input without an object under an exact \"json\" key", raw, opt)
				}
				// `meta` and `values` are read case-sensitively, as superjson reads them.
				var meta, values map[string]json.RawMessage
				if json.Unmarshal(top["meta"], &meta) == nil && json.Unmarshal(meta["values"], &values) == nil {
					for path, ann := range values {
						var typ []any
						if json.Unmarshal(ann, &typ) == nil && len(typ) > 0 && typ[0] == "undefined" {
							if _, ok := out[path]; ok {
								t.Fatalf("DecodeEnvelope(%q, %+v) kept %q, annotated undefined", raw, opt, path)
							}
						}
					}
				}
			}
			r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/image.getImagesAsPostsInfinite?input="+url.QueryEscape(string(raw)), nil)
			got, gerr := ParseInput(r, opt)
			if (err == nil) != (gerr == nil) || !reflect.DeepEqual(out, got) {
				t.Fatalf("%+v: ParseInput = %v, %v; DecodeEnvelope = %v, %v (raw %q)", opt, got, gerr, out, err, raw)
			}
			if !opt.HandBackNestedUndefined {
				offOut, offErr = out, err
				continue
			}
			// On refuses a superset of what off refuses, and reads what it accepts as off does.
			if offErr != nil && err == nil {
				t.Fatalf("on accepted %q, which off refused (%v)", raw, offErr)
			}
			if err == nil && !reflect.DeepEqual(out, offOut) {
				t.Fatalf("on read %q as %v, off as %v", raw, out, offOut)
			}
		}
	})
}
