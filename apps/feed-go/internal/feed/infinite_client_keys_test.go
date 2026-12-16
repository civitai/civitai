package feed

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Off (the default), `accept_types` and `deletedUser` are each the `input-unknown-key` hand-back, as
// before the port, even with every other input port on (the unknown-key allowlist and nextCursor
// included); on, each is read.
func TestClientKeysOffFallBackAsBefore(t *testing.T) {
	for _, input := range []string{
		`{"accept_types":["image"]}`,
		`{"deletedUser":true}`,
		`{"accept_types":"image","deletedUser":false}`,
	} {
		if _, err := ParseInfinite(parseObj(t, input)); fallback.Reason(err) != "input-unknown-key" {
			t.Errorf("%s with every port off: %v, want input-unknown-key", input, err)
		}
		ports := everyInputPortOn()
		ports.ClientKeys = false
		if _, err := ParseInfiniteWith(parseObj(t, input), ports); fallback.Reason(err) != "input-unknown-key" {
			t.Errorf("%s with only ClientKeys off: %v, want input-unknown-key", input, err)
		}
		ports.ClientKeys = true
		if _, err := ParseInfiniteWith(parseObj(t, input), ports); err != nil {
			t.Errorf("%s with ClientKeys on: %v, want it read", input, err)
		}
	}
}

// With ClientKeys on, `accept_types` and `deletedUser` read as absent whatever their value, as zod
// strips them: the parsed input is exactly the one without them.
func TestClientKeysStripped(t *testing.T) {
	const base = `{"limit":3,"sort":"Newest","cursor":"feed:1700000000000:40"}`
	want, err := ParseInfiniteWith(parseObj(t, base), InfinitePorts{})
	if err != nil {
		t.Fatal(err)
	}
	if want.Limit != 3 || want.Sort != "Newest" {
		t.Fatalf("base parsed as %+v", want)
	}
	values := []string{`true`, `false`, `null`, `"x"`, `""`, `0`, `7`, `{}`, `[]`, `["image","video"]`}
	for _, key := range []string{"accept_types", "deletedUser"} {
		for _, v := range values {
			input := base[:len(base)-1] + `,"` + key + `":` + v + `}`
			got, err := ParseInfiniteWith(parseObj(t, input), InfinitePorts{ClientKeys: true})
			if err != nil {
				t.Errorf("%s: %v, want it read as absent", input, err)
				continue
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s = %+v, want the input without it: %+v", input, *got, *want)
			}
		}
	}
	both := base[:len(base)-1] + `,"accept_types":["image"],"deletedUser":true}`
	got, err := ParseInfiniteWith(parseObj(t, both), InfinitePorts{ClientKeys: true})
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("%s = %+v, %v; want the input without them: %+v", both, got, err, *want)
	}
}

// ClientKeys strips those two keys only, matched case-sensitively as zod matches keys: any other key
// outside the schema beside one (or a different spelling of it) is still the `input-unknown-key`
// hand-back, and an unported schema key beside one its own.
func TestClientKeysPortStripsOnlyThem(t *testing.T) {
	for input, reason := range map[string]string{
		`{"deletedUser":true,"brandNewKey":true}`: "input-unknown-key",
		`{"accept_types":[],"brandNewKey":true}`:  "input-unknown-key",
		`{"DeletedUser":true}`:                    "input-unknown-key",
		`{"deleteduser":true}`:                    "input-unknown-key",
		`{"acceptTypes":["image"]}`:               "input-unknown-key",
		`{"accept_types ":["image"]}`:             "input-unknown-key",
		`{"__proto__":{"deletedUser":true}}`:      "input-unknown-key",
		`{"deletedUser":true,"nextCursor":1}`:     "input-unknown-key", // NextCursor is its own switch, off here
		`{"deletedUser":true,"deleted":true}`:     "input-unknown-key", // the allowlist is UnknownKey's, off here
		`{"accept_types":["image"],"reviewId":4}`: "input-reviewId",
	} {
		if _, err := ParseInfiniteWith(parseObj(t, input), InfinitePorts{ClientKeys: true}); fallback.Reason(err) != reason {
			t.Errorf("%s with ClientKeys on: %v, want %s", input, err, reason)
		}
	}
	// Every strip port on: all their keys read as absent together.
	if _, err := ParseInfiniteWith(parseObj(t, `{"deletedUser":true,"accept_types":[],"nextCursor":1,"deleted":true}`),
		InfinitePorts{ClientKeys: true, NextCursor: true, UnknownKey: true}); err != nil {
		t.Errorf("client keys beside nextCursor and an allowlisted key, all ports on: %v", err)
	}
	// The posts gallery still falls back on them.
	for _, input := range []string{`{"deletedUser":true}`, `{"accept_types":["image"]}`} {
		if _, err := Parse(parseObj(t, input)); fallback.Reason(err) != "input-unknown-key" {
			t.Errorf("gallery %s: %v, want input-unknown-key", input, err)
		}
	}
}

// Invariant guard (the parity condition, not the change): the two keys are ignored only because zod
// strips them, so neither may be a getInfiniteImagesSchema key (DESIGN.md §5.1). The list is pinned
// literally so a key added to it without this review fails here.
func TestStrippedClientKeysAreStrippedByZod(t *testing.T) {
	if want := []string{"accept_types", "deletedUser"}; !reflect.DeepEqual(strippedClientKeys, want) {
		t.Fatalf("strippedClientKeys = %v, want %v", strippedClientKeys, want)
	}
	for _, k := range strippedClientKeys {
		if imagesSchema.Has(k) {
			t.Errorf("%s is a getInfiniteImagesSchema key now: parse it instead of stripping it", k)
		}
	}
}
