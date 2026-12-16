package trpc

import (
	"testing"
)

// Each DecodeEnvelope refusal names its branch, and whether the app refuses the same input too
// (EnvelopeError.AppRefuses). The refused ones fail in the app's own input path — JSON.parse,
// unionDeserialize (superjson.deserialize(null) throws; devalue.parse throws on anything but a
// non-empty array, and gives undefined/NaN or a throw for a number), or the z.object schema / an
// applyDomainFeature throw for a `json` that is not an object, or setDeep's validatePath. A string
// or an array may be a devalue payload the app serves, and every meta/annotation shape not modelled
// here may be applied by the app: not refused.
func TestEnvelopeBranch(t *testing.T) {
	for _, c := range []struct {
		raw     string
		branch  string
		refuses bool
	}{
		{`x`, "not-json", true},
		{`{"json":`, "not-json", true},
		{`null`, "null", true},
		{`5`, "scalar", true},
		{`-1`, "scalar", true},
		{`true`, "scalar", true},
		{`"[{\"limit\":1},1]"`, "string", false},
		{`[{"limit":1},1]`, "array", false},
		{`{}`, "no-json-key", true},
		{`{"JSON":{}}`, "no-json-key", true},
		{`{"json":null}`, "json-not-object", true},
		{`{"json":5}`, "json-not-object", true},
		{`{"json":"s"}`, "json-not-object", true},
		{`{"json":[1]}`, "json-not-object", true},
		{`{"json":5,"meta":{"values":{"a":["Date"]}}}`, "json-not-object", true},
		{`{"json":null,"meta":null}`, "json-not-object", true},
		// A root annotation can retype a primitive into a Date/Set/Map, which a z.object accepts.
		{`{"json":5,"meta":{"values":["Date"]}}`, "json-not-object", false},
		{`{"json":[],"meta":{"values":["set"]}}`, "json-not-object", false},
		{`{"json":5,"meta":"x"}`, "json-not-object", false},
		{`{"json":5,"meta":{"referentialEqualities":{"":["a"]}}}`, "json-not-object", false},
		{`{"json":{},"meta":"x"}`, "meta", false},
		{`{"json":{},"meta":{"values":[1]}}`, "meta", false},
		{`{"json":{},"meta":{"referentialEqualities":{"a":["b"]}}}`, "meta", false},
		{`{"json":{"a":1},"meta":{"values":{"a":"Date"}}}`, "annotation", false},
		{`{"json":{"a":1},"meta":{"values":{"a\\.b":["undefined"]}}}`, "annotation-path", false},
		{`{"json":{"a":1},"meta":{"values":{"a.__proto__":["undefined"]}}}`, "annotation-proto", true},
		{`{"json":{"a":1},"meta":{"values":{"constructor":["Date"]}}}`, "annotation-proto", true},
		{`{"json":{"a":1},"meta":{"values":{"a":["Date"]}}}`, "annotation-type", false},
	} {
		_, err := DecodeEnvelope([]byte(c.raw), DecodeOptions{})
		if err == nil {
			t.Errorf("%s: decoded, want a refusal", c.raw)
			continue
		}
		if b, r := EnvelopeBranch(err); b != c.branch || r != c.refuses {
			t.Errorf("%s: branch %q refused %v, want %q %v (%v)", c.raw, b, r, c.branch, c.refuses, err)
		}
	}
	// A proto path beside an annotation that is refused for another reason is the proto branch every
	// time, whatever the map order (20 tries).
	const mixed = `{"json":{"a":1,"b":1},"meta":{"values":{"a":["Date"],"b.__proto__":["undefined"],"c":"x"}}}`
	for i := 0; i < 20; i++ {
		_, err := DecodeEnvelope([]byte(mixed), DecodeOptions{})
		if b, r := EnvelopeBranch(err); b != "annotation-proto" || !r {
			t.Fatalf("try %d: branch %q refused %v, want annotation-proto true", i, b, r)
		}
	}
	for err, want := range map[error]string{ErrNoInput: "no-input", ErrBatched: "batch"} {
		if b, r := EnvelopeBranch(err); b != want || r {
			t.Errorf("%v: %q %v, want %q false", err, b, r, want)
		}
	}
	// Positive control: an envelope this package reads is not refused.
	if _, err := DecodeEnvelope([]byte(`{"json":{"a":1},"meta":{"values":{"a":["undefined"]}}}`), DecodeOptions{}); err != nil {
		t.Fatalf("control: %v", err)
	}
}
