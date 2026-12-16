package trpc

import (
	"encoding/json"
	"errors"
)

// EnvelopeError is a DecodeEnvelope refusal, naming its branch: which shape of input it refused, and
// whether the app certainly refuses that input as well (AppRefuses), as opposed to an input this
// package does not model, which the app may read and serve. Error() is the wrapped error's text.
//
// AppRefuses is read off the app's own input path, a GET's `input` (resolveResponse's getInputs):
// JSON.parse, then unionDeserialize (src/shared/utils/trpc-union-transformer.ts), then the z.object
// input schema every procedure this service serves has. A JSON.parse failure, superjson.deserialize
// of null, or devalue.parse of anything but a non-empty array throws, which the app answers 400
// BAD_REQUEST (measured on the production app, DESIGN.md §6.3.1; an earlier reading of getInputs said
// 500, which the measurement refutes). A `json` member that is not an object reaches the schema as it
// is, which refuses it (400; since civitai #12664 applyDomainFeature leaves a primitive alone,
// where its write used to throw first, 500) — unless a meta could retype the root
// (rootUnannotated). Either way the app never serves it.
type EnvelopeError struct {
	// Branch is a fixed string naming the refusal, safe to log: `not-json`, `null`, `scalar`,
	// `string`, `array`, `no-json-key`, `json-not-object`, `meta`, `annotation`, `annotation-path`,
	// `annotation-proto`, `annotation-type`.
	Branch string
	// AppRefuses: the app refuses this input too (400 or 500), whatever else the request carries.
	AppRefuses bool
	err        error
}

func (e *EnvelopeError) Error() string { return e.err.Error() }
func (e *EnvelopeError) Unwrap() error { return e.err }

func envErr(branch string, appRefuses bool, err error) error {
	return &EnvelopeError{Branch: branch, AppRefuses: appRefuses, err: err}
}

// topLevelBranch classifies an input that is not a JSON object (unionDeserialize's
// `typeof object === 'string'` / `object == null` / isSuperjsonEnvelope sniffs):
//   - not JSON: JSON.parse throws (refused);
//   - null: superjson.deserialize(null) throws (refused);
//   - a number or boolean: devalue.parse(JSON.stringify(v)) gives undefined, NaN or a throw for a
//     number, and throws 'Invalid input' for a boolean (refused either way);
//   - a string or an array: devalue.parse may read it as a devalue payload and serve it (not refused).
func topLevelBranch(raw []byte, err error) error {
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return envErr("not-json", true, err)
	}
	switch v.(type) {
	case nil:
		return envErr("null", true, err)
	case float64, bool:
		return envErr("scalar", true, err)
	case string:
		return envErr("string", false, err)
	case []any:
		return envErr("array", false, err)
	}
	// An object that json.Unmarshal into a map refused cannot happen; keep it unmodelled.
	return envErr("not-json", false, err)
}

// EnvelopeBranch names a ParseInput refusal: its branch and whether the app certainly refuses the same
// input (EnvelopeError). ErrNoInput is `no-input` and ErrBatched `batch`; neither is decided here (an
// absent input is the schema's 400 only after the app's middlewares; a batch is answered as an array).
// Any other error is `other`, not refused.
func EnvelopeBranch(err error) (branch string, appRefuses bool) {
	var e *EnvelopeError
	switch {
	case errors.Is(err, ErrNoInput):
		return "no-input", false
	case errors.Is(err, ErrBatched):
		return "batch", false
	case errors.As(err, &e):
		return e.Branch, e.AppRefuses
	}
	return "other", false
}

// rootUnannotated reports whether meta (an envelope's raw `meta`) certainly carries no annotation that
// can retype the root value: absent or null, or an object with no `referentialEqualities` and a
// `values` that is absent, null or an object (path annotations, which cannot change a primitive root
// into an object). An array-form `values` is superjson's root annotation; any other shape is not
// modelled. Read only to decide whether a `json` that is not an object is certainly refused.
func rootUnannotated(meta json.RawMessage) bool {
	if len(meta) == 0 || string(meta) == "null" {
		return true
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(meta, &m) != nil {
		return false
	}
	if re, ok := m["referentialEqualities"]; ok && string(re) != "null" {
		return false
	}
	v, ok := m["values"]
	if !ok || string(v) == "null" {
		return true
	}
	var obj map[string]json.RawMessage
	return json.Unmarshal(v, &obj) == nil
}
