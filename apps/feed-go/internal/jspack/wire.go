package jspack

import (
	"fmt"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// WireError is a value Wire refuses: one superjson.serialize writes otherwise than the superjson
// writer here. Its message names what was refused.
type WireError struct{ What string }

func (e *WireError) Error() string { return e.What }

func wireErr(format string, args ...any) error {
	return &WireError{What: fmt.Sprintf(format, args...)}
}

// Wire is v (Decode's, DecodeBigInt's or FromJSON's) as the superjson writer takes it, for the values
// this service writes exactly as superjson.serialize does: objects in their member order (as
// superjson.Object), arrays, strings, booleans, null, finite numbers, `undefined` (null plus its
// annotation) and Dates (their ISO string plus a Date annotation). Anything else is a *WireError:
//
//   - a NaN, an infinity or -0: superjson writes each as a string with a `number` annotation, which the
//     writer here does not;
//   - a Date with nanoseconds below a millisecond (msgpackr never writes one; JS truncates it), or
//     outside the years toISOString writes with four digits;
//   - a msgpack bin (msgpackr reads a Buffer), or an int64 / uint64 (BigInt: msgpackr reads a BigInt,
//     which superjson writes as a string with a `bigint` annotation);
//   - a `__proto__` member: JS assigns it as the prototype in superjson's walk, so it leaves the answer;
//   - a string or member name that is not UTF-8 (msgpackr's form of a lone surrogate), or that holds
//     U+2028 or U+2029, which JSON.stringify writes raw and the writer here escapes.
func Wire(v any) (any, error) {
	switch t := v.(type) {
	case nil, bool:
		return t, nil
	case string:
		if !plainString(t) {
			return nil, wireErr("a string")
		}
		return t, nil
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) || (t == 0 && math.Signbit(t)) {
			return nil, wireErr("%v", t)
		}
		return t, nil
	case time.Time:
		if t.Nanosecond()%int(time.Millisecond) != 0 || t.Year() < 0 || t.Year() > 9999 {
			return nil, wireErr("a Date")
		}
		return t, nil
	case Undefined:
		return superjson.Undefined{}, nil
	case Obj:
		out := make(superjson.Object, 0, len(t))
		for _, kv := range t {
			if kv.K == "__proto__" || !plainString(kv.K) {
				return nil, wireErr("a member name")
			}
			w, err := Wire(kv.V)
			if err != nil {
				return nil, err
			}
			out = append(out, superjson.Field{Key: kv.K, Val: w})
		}
		return out, nil
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			w, err := Wire(e)
			if err != nil {
				return nil, err
			}
			out[i] = w
		}
		return out, nil
	}
	return nil, wireErr("%T", v)
}

// plainString reports whether s is UTF-8 holding neither U+2028 nor U+2029: a string the superjson
// writer here writes byte for byte as JSON.stringify does.
func plainString(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsAny(s, "  ")
}

// Truthy is JS truthiness for a decoded value: false for null, undefined, false, 0, NaN and "";
// true for everything else (every object and array, empty or not).
func Truthy(v any) bool {
	switch t := v.(type) {
	case nil, Undefined:
		return false
	case bool:
		return t
	case float64:
		return t != 0 && !math.IsNaN(t)
	case string:
		return t != ""
	}
	return true
}
