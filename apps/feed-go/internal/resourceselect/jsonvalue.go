package resourceselect

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/civitai/civitai/apps/feed-go/internal/jskeys"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// errValue is a search response this package does not read exactly as JSON.parse reads it, or a value
// the writers here would write otherwise than JSON.stringify and devalue.stringify do.
var errValue = errors.New("resourceselect: a value read otherwise than JSON.parse reads it")

// parseJS decodes one JSON value as JSON.parse does, into the value tree the superjson and devalue
// writers take: objects as superjson.Object in JS own-key order (array-index keys first, ascending,
// then the order of first appearance), arrays as []any, numbers as float64, strings, bools and nil.
// Everything JSON.parse reads otherwise, or a writer here would write otherwise, is errValue rather
// than a guess: a duplicate key (last value at the first position), a `__proto__` key, a number past
// float64 or a negative zero, an escaped lone surrogate (kept by JSON.parse, replaced here), and a
// string holding U+2028 / U+2029 (written raw by JSON.stringify, escaped by the superjson writer).
func parseJS(raw []byte) (any, error) {
	if hasEscapedSurrogate(raw) {
		return nil, errValue
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	v, err := readValue(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errValue
	}
	return v, nil
}

func readValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, errValue
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			return readObject(dec)
		case '[':
			out := []any{}
			for dec.More() {
				v, err := readValue(dec)
				if err != nil {
					return nil, err
				}
				out = append(out, v)
			}
			if _, err := dec.Token(); err != nil {
				return nil, errValue
			}
			return out, nil
		}
		return nil, errValue
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		if err != nil || math.IsInf(f, 0) || math.IsNaN(f) || (f == 0 && math.Signbit(f)) {
			return nil, errValue
		}
		return f, nil
	case string:
		if !plainString(t) {
			return nil, errValue
		}
		return t, nil
	case bool:
		return t, nil
	case nil:
		return nil, nil
	}
	return nil, errValue
}

func readObject(dec *json.Decoder) (superjson.Object, error) {
	obj := superjson.Object{}
	seen := map[string]bool{}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return nil, errValue
		}
		k, ok := kt.(string)
		if !ok || seen[k] || k == "__proto__" || !plainString(k) {
			return nil, errValue
		}
		seen[k] = true
		v, err := readValue(dec)
		if err != nil {
			return nil, err
		}
		obj = append(obj, superjson.Field{Key: k, Val: v})
	}
	if _, err := dec.Token(); err != nil {
		return nil, errValue
	}
	return jskeys.Order(obj, func(f superjson.Field) string { return f.Key }), nil
}

// plainString reports whether s is UTF-8 holding neither U+2028 nor U+2029.
func plainString(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsAny(s, "  ")
}

// hasEscapedSurrogate reports whether raw holds a `\uD800`–`\uDFFF` escape anywhere (a lone one is
// kept by JSON.parse and replaced by encoding/json; a pair is refused too, conservatively).
func hasEscapedSurrogate(raw []byte) bool {
	for i := 0; i+5 < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		if raw[i+1] == '\\' {
			i++
			continue
		}
		if raw[i+1] == 'u' && (raw[i+2] == 'd' || raw[i+2] == 'D') {
			switch raw[i+3] {
			case '8', '9', 'a', 'b', 'c', 'd', 'e', 'f', 'A', 'B', 'C', 'D', 'E', 'F':
				return true
			}
		}
	}
	return false
}

// set is `obj[key] = val` on an object spread from another: in place when the key is present, else
// appended (a JS assignment to a new non-index key goes last).
func set(obj superjson.Object, key string, val any) superjson.Object {
	for i := range obj {
		if obj[i].Key == key {
			obj[i].Val = val
			return obj
		}
	}
	return append(obj, superjson.Field{Key: key, Val: val})
}

// get is obj[key] and whether it is an own key.
func get(obj superjson.Object, key string) (any, bool) {
	for _, f := range obj {
		if f.Key == key {
			return f.Val, true
		}
	}
	return nil, false
}
