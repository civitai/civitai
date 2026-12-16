package feed

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// everyInputPortOn is every image.getInfinite input port this file and infinite_input_ports_test.go
// cover, on.
func everyInputPortOn() InfinitePorts {
	p := inputPortsOn
	p.NextCursor, p.WithTags = true, true
	return p
}

// Off (the default), `nextCursor` is the `input-unknown-key` hand-back and a truthy `withTags` the
// `input-withTags` one, as before the ports; and each port lifts only its own key: with every other
// port on (the unknown-key allowlist included), the key still falls back.
func TestNextCursorWithTagsOffFallBackAsBefore(t *testing.T) {
	for _, c := range []struct {
		input, reason string
		off           func(*InfinitePorts)
	}{
		{`{"nextCursor":"feed:1700000000000:12"}`, "input-unknown-key", func(p *InfinitePorts) { p.NextCursor = false }},
		{`{"withTags":true}`, "input-withTags", func(p *InfinitePorts) { p.WithTags = false }},
	} {
		if _, err := ParseInfinite(parseObj(t, c.input)); fallback.Reason(err) != c.reason {
			t.Errorf("%s with every port off: %v, want %s", c.input, err, c.reason)
		}
		ports := everyInputPortOn()
		c.off(&ports)
		if _, err := ParseInfiniteWith(parseObj(t, c.input), ports); fallback.Reason(err) != c.reason {
			t.Errorf("%s with only its own port off: %v, want %s", c.input, err, c.reason)
		}
		if _, err := ParseInfiniteWith(parseObj(t, c.input), everyInputPortOn()); err != nil {
			t.Errorf("%s with its port on: %v, want it read", c.input, err)
		}
	}
	// Off, a falsy `withTags` (a null and an empty string included, which the schema refuses) was, and
	// stays, no filter: the port is what changes them.
	for _, input := range []string{`{"withTags":false}`, `{"withTags":null}`, `{"withTags":""}`} {
		if _, err := ParseInfinite(parseObj(t, input)); err != nil {
			t.Errorf("%s off: %v, want no fallback as before", input, err)
		}
	}
}

// With NextCursor on, `nextCursor` reads as absent whatever its value, as zod strips it: the parsed
// input is exactly the one without it (measured 2026-12-02: Node's page for {limit:1, nextCursor:"abc"}
// is its page for {limit:1}, same items and nextCursor).
func TestNextCursorStripped(t *testing.T) {
	const base = `{"limit":3,"sort":"Newest","cursor":"feed:1700000000000:40"}`
	want, err := ParseInfiniteWith(parseObj(t, base), InfinitePorts{})
	if err != nil {
		t.Fatal(err)
	}
	if want.Limit != 3 || want.Sort != "Newest" {
		t.Fatalf("base parsed as %+v", want)
	}
	for _, v := range []string{`"feed:1700000000000:12"`, `"abc"`, `null`, `5`, `{}`, `[]`, `true`, `""`} {
		input := base[:len(base)-1] + `,"nextCursor":` + v + `}`
		got, err := ParseInfiniteWith(parseObj(t, input), InfinitePorts{NextCursor: true})
		if err != nil {
			t.Errorf("%s: %v, want it read as absent", input, err)
			continue
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %+v, want the input without it: %+v", input, *got, *want)
		}
	}
}

// NextCursor strips that one key, matched case-sensitively as zod matches keys: any other key outside
// the schema beside it (or a different spelling of it) is still the `input-unknown-key` hand-back,
// and an unported schema key beside it its own.
func TestNextCursorPortStripsOnlyItself(t *testing.T) {
	for input, reason := range map[string]string{
		`{"nextCursor":1,"brandNewKey":true}`: "input-unknown-key",
		`{"NextCursor":1}`:                    "input-unknown-key",
		`{"nextcursor":1}`:                    "input-unknown-key",
		`{"nextCursor ":1}`:                   "input-unknown-key",
		`{"__proto__":{"nextCursor":1}}`:      "input-unknown-key",
		`{"nextCursor":1,"deleted":true}`:     "input-unknown-key", // the allowlist is UnknownKey's, off here
		`{"nextCursor":1,"reviewId":4}`:       "input-reviewId",
	} {
		if _, err := ParseInfiniteWith(parseObj(t, input), InfinitePorts{NextCursor: true}); fallback.Reason(err) != reason {
			t.Errorf("%s with NextCursor on: %v, want %s", input, err, reason)
		}
	}
	// Both strip ports on: both keys read as absent.
	if _, err := ParseInfiniteWith(parseObj(t, `{"nextCursor":1,"deleted":true}`), InfinitePorts{NextCursor: true, UnknownKey: true}); err != nil {
		t.Errorf("nextCursor beside an allowlisted key, both ports on: %v", err)
	}
	// The posts gallery still falls back on it.
	if _, err := Parse(parseObj(t, `{"nextCursor":1}`)); fallback.Reason(err) != "input-unknown-key" {
		t.Errorf("gallery: %v, want input-unknown-key", err)
	}
}

// Invariant guard (the parity condition, not the change): `nextCursor` is ignored only because zod
// strips it, so it may not be a getInfiniteImagesSchema key (DESIGN.md §5.1).
func TestStrippedNextCursorIsStrippedByZod(t *testing.T) {
	if imagesSchema.Has(strippedNextCursor) {
		t.Fatalf("%s is a getInfiniteImagesSchema key now: parse it instead of stripping it", strippedNextCursor)
	}
}

// With WithTags on, `withTags: true` is the schema's transform: 'tags' added to `include` (its default
// ['cosmetics'] when absent), so the parsed input is exactly the one with 'tags' in `include` (measured
// 2026-12-02: Node's page for {limit:2, withTags:true} equals its page for {limit:2,
// include:['cosmetics','tags']}, each image's `tags` included). `false` adds nothing.
func TestWithTagsReadAsIncludeTags(t *testing.T) {
	on := InfinitePorts{WithTags: true}
	for input, same := range map[string]string{
		`{"withTags":true,"limit":3}`:                                 `{"include":["cosmetics","tags"],"limit":3}`,
		`{"withTags":true,"include":["cosmetics","tags"]}`:            `{"include":["cosmetics","tags"]}`,
		`{"withTags":true,"include":["cosmetics","profilePictures"]}`: `{"include":["cosmetics","profilePictures","tags"]}`,
		`{"withTags":true,"withMeta":true}`:                           `{"include":["cosmetics","tags","meta"],"withMeta":true}`,
		`{"withTags":false,"limit":3}`:                                `{"limit":3}`,
		`{"withTags":false,"include":["cosmetics","tags"]}`:           `{"include":["cosmetics","tags"]}`,
	} {
		got, err := ParseInfiniteWith(parseObj(t, input), on)
		if err != nil {
			t.Errorf("%s: %v", input, err)
			continue
		}
		want, err := ParseInfiniteWith(parseObj(t, same), InfinitePorts{})
		if err != nil {
			t.Fatalf("%s: %v", same, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %+v, want as %s: %+v", input, *got, same, *want)
		}
	}
	got, err := ParseInfiniteWith(parseObj(t, `{"withTags":true}`), on)
	if err != nil || !got.IncludeTags || !got.IncludeCosmetics {
		t.Fatalf("withTags true: IncludeTags=%v IncludeCosmetics=%v err=%v, want true, true", got != nil && got.IncludeTags, got != nil && got.IncludeCosmetics, err)
	}
	got, err = ParseInfiniteWith(parseObj(t, `{"withTags":false}`), on)
	if err != nil || got.IncludeTags {
		t.Fatalf("withTags false: IncludeTags=%v err=%v, want false", got != nil && got.IncludeTags, err)
	}
}

// With WithTags on, a `withTags` that is not a boolean (a null included: `.optional()`, not
// `.nullish()`) is the schema's BAD_REQUEST, handed back as `input-invalid` (measured 2026-12-02: Node
// answers {withTags:null} and {withTags:"true"} with its 400 ZodError).
func TestWithTagsInvalidHandedBack(t *testing.T) {
	for _, v := range []string{`null`, `"true"`, `""`, `1`, `0`, `[]`, `{}`} {
		input := `{"withTags":` + v + `}`
		_, err := ParseInfiniteWith(parseObj(t, input), InfinitePorts{WithTags: true})
		if fallback.Reason(err) != "input-invalid" {
			t.Errorf("%s: %v, want input-invalid", input, err)
		}
	}
}
