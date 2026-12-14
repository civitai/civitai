package jspack

import (
	"errors"
	"math"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Wire hands every value superjson.serialize writes as the writer here does to that writer, objects in
// their member order and undefined as superjson's.
func TestWireWritesWhatSuperjsonWrites(t *testing.T) {
	at := time.Date(2026, 12, 4, 10, 0, 0, 123e6, time.UTC)
	v, err := Wire(O(
		"n", float64(3), "s", "x", "b", true, "z", nil, "u", Undefined{}, "d", at,
		"o", O("2", "two", "a", []any{float64(1), O("k", "v")}),
	))
	if err != nil {
		t.Fatal(err)
	}
	got, err := superjson.Serialize(v)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"json":{"n":3,"s":"x","b":true,"z":null,"u":null,"d":"2026-12-04T10:00:00.123Z",` +
		`"o":{"2":"two","a":[1,{"k":"v"}]}},"meta":{"values":{"u":["undefined"],"d":["Date"]},"v":1}}`
	if string(got) != want {
		t.Errorf("\n got %s\nwant %s", got, want)
	}
}

// Every value the writer here writes otherwise than superjson.serialize is refused, nested at any depth,
// with a *WireError naming it.
func TestWireRefuses(t *testing.T) {
	for name, v := range map[string]any{
		"NaN":                 math.NaN(),
		"+Inf":                math.Inf(1),
		"-0":                  math.Copysign(0, -1),
		"a sub-ms Date":       time.Date(2026, 1, 1, 0, 0, 0, 1000, time.UTC),
		"a five-digit year":   time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC),
		"a BigInt":            BigInt("5"),
		"bytes":               []byte{1},
		"a lone surrogate":    "\xed\xa0\x80",
		"U+2028":              "a b",
		"a __proto__ member":  O("__proto__", float64(1)),
		"a U+2029 member":     O("a ", float64(1)),
		"nested in an array":  []any{float64(1), math.NaN()},
		"nested in an object": O("a", O("b", math.Inf(-1))),
	} {
		_, err := Wire(v)
		var we *WireError
		if !errors.As(err, &we) || we.Error() == "" {
			t.Errorf("%s: %v, want a *WireError", name, err)
		}
	}
}

// Truthy is JS truthiness.
func TestTruthy(t *testing.T) {
	for v, want := range map[any]bool{
		nil: false, Undefined{}: false, false: false, true: true, float64(0): false, float64(-1): true,
		"": false, "0": true,
	} {
		if got := Truthy(v); got != want {
			t.Errorf("Truthy(%#v) = %v, want %v", v, got, want)
		}
	}
	if Truthy(math.NaN()) {
		t.Error("Truthy(NaN) = true, want false")
	}
	for _, v := range []any{O(), []any{}, time.Time{}} {
		if !Truthy(v) {
			t.Errorf("Truthy(%#v) = false, want true (every object is truthy)", v)
		}
	}
}
