package feed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// FEED_GO_INFINITE_NULL_PARITY (InfiniteNullRefused, read by the route before ParseInfiniteWith): a
// JSON null on a getInfiniteImagesSchema key is read as the schema reads it. Measured on the public
// route (2026-12-03, signed out): the app answers `cursor: null`, `limit: null`, `withMeta: null` and
// `userId: null` its 400 BAD_REQUEST, and `fromPlatform: null`, `notPublished: null`,
// `browsingLevel: null` and `preCapBrowsingLevel: null` a page (200). Red before the reader: every
// refused null below was found by nothing (and parsed: served, or another hand-back), and no level
// null was named.

// readNull is the route's reading with the switch on: the null reader first, then the parser.
func readNull(m map[string]any, ports InfinitePorts) (in *InfiniteInput, levelNull string, err error) {
	if levelNull, err = InfiniteNullRefused(m); err != nil {
		return nil, "", err
	}
	in, err = ParseInfiniteWith(m, ports)
	return in, levelNull, err
}

// Each top-level key the schema refuses null on, with whether the parser alone (the switch off) read
// the null as an absent key and so parsed the input (true: the request was served where the app
// answers 400; the divergence this switch closes) or refused it already (false: a hand-back, the app
// answering).
var refusedNullKeys = []struct {
	key       string
	servedOff bool
}{
	// parseInput's keys: a nil value is skipped (`ok && v != nil`), or read by a reader that takes nil.
	{"cursor", true}, {"limit", true}, {"sort", true}, {"period", true}, {"periodMode", true},
	{"modelId", true}, {"modelVersionId", true}, {"model3dId", true}, {"types", true}, {"generation", true},
	{"withMeta", true}, {"requiringMeta", true}, {"remixOfId", true}, {"disablePoi", true},
	{"disableMinor", true}, {"hideChallenges", true}, {"excludedTagIds", true}, {"excludedUserIds", true},
	{"tools", true}, {"include", true},
	{"tags", false}, {"techniques", false},
	// ParseInfiniteWith's own keys.
	{"userId", true}, {"username", true}, {"postId", true}, {"prioritizedUserIds", true}, {"pending", true},
	{"followed", true}, {"collectionId", true}, {"collectionTagId", true},
	{"baseModels", false}, {"ids", false}, {"reactions", false}, {"newCreators", false},
	// Unsupported keys no reader reads (isEmpty(nil) skips the fallback), and keys no page source
	// reads: never read, so served.
	{"reviewId", true}, {"skip", true}, {"pendingReviewOnly", true}, {"poiOnly", true}, {"minorOnly", true},
	{"includePG13", true}, {"remixesOnly", true}, {"nonRemixesOnly", true}, {"hideAutoResources", true},
	{"hideManualResources", true},
	// Unsupported keys a port reads when on: with every port off, skipped and served.
	{"postIds", true}, {"hubId", true}, {"hubExcludedSources", true}, {"imageId", true}, {"hidden", true},
	{"includeBaseModel", true}, {"withTags", true}, {"jumpTo", true}, {"publishedOnly", true},
	// The Hat Turf keys: parseHat refuses a null already.
	{"hatSort", false}, {"hatTeams", false}, {"hatTurfMine", false}, {"hatTurfExpired", false},
	{"hideTurfHats", false}, {"hideWornHats", false},
}

func TestInfiniteNullRefused(t *testing.T) {
	for _, c := range refusedNullKeys {
		_, _, err := readNull(map[string]any{c.key: nil}, InfinitePorts{})
		path, ok := NullRefusedPath(err)
		if !ok || path != c.key || fallback.Reason(err) != "input-invalid" {
			t.Errorf("%s: null with the switch on: %v (path %q, %v), want the input-invalid null refusal at %q", c.key, err, path, ok, c.key)
		}
		_, err = ParseInfiniteWith(map[string]any{c.key: nil}, InfinitePorts{})
		if served := err == nil; served != c.servedOff {
			t.Errorf("%s: null with the switch off parsed = %v (%v), want %v", c.key, served, err, c.servedOff)
		}
		if _, refused := NullRefusedPath(err); refused {
			t.Errorf("%s: the parser alone marked a null refusal", c.key)
		}
	}
}

// The ledger above covers every schema key but the ones a null passes or the cap rewrites, so a key
// added to the schema must be classified here too.
func TestInfiniteNullLedgerCoversTheSchema(t *testing.T) {
	seen := map[string]bool{}
	for _, c := range refusedNullKeys {
		if seen[c.key] {
			t.Errorf("%s listed twice", c.key)
		}
		seen[c.key] = true
	}
	for _, k := range []string{"fromPlatform", "notPublished", "scheduled", "browsingLevel", "preCapBrowsingLevel"} {
		seen[k] = true
	}
	for _, k := range imagesSchema.Keys() {
		if !seen[k] {
			t.Errorf("schema key %s is not classified", k)
		}
		delete(seen, k)
	}
	for k := range seen {
		t.Errorf("%s is not a schema key", k)
	}
}

// A null entry of a list key, and a null hubExcludedSources entry or required field, is refused at its
// path; off, each was already a hand-back (the readers refuse a non-number / non-string entry), so the
// switch changes the answer (the 400 here), not what is served.
func TestInfiniteNullRefusedNested(t *testing.T) {
	for input, path := range map[string]string{
		`{"tags":[5,null]}`:                                        "tags.1",
		`{"tools":[null]}`:                                         "tools.0",
		`{"include":["cosmetics",null]}`:                           "include.1",
		`{"hatTeams":[null]}`:                                      "hatTeams.0",
		`{"baseModels":[null]}`:                                    "baseModels.0",
		`{"hubExcludedSources":[null]}`:                            "hubExcludedSources.0",
		`{"types":["image",null,"video"]}`:                         "types.1",
		`{"excludedUserIds":[1,2,3,null]}`:                         "excludedUserIds.3",
		`{"prioritizedUserIds":[null,null]}`:                       "prioritizedUserIds.0",
		`{"hubExcludedSources":[{"type":"User","targetId":null}]}`: "hubExcludedSources.0.targetId",
		`{"hubExcludedSources":[{"type":null,"targetId":3}]}`:      "hubExcludedSources.0.type",
		`{"hubExcludedSources":["x",null]}`:                        "hubExcludedSources.1",
	} {
		_, _, err := readNull(parseObj(t, input), InfinitePorts{})
		got, ok := NullRefusedPath(err)
		if !ok || got != path || fallback.Reason(err) != "input-invalid" {
			t.Errorf("%s: %v (path %q, %v), want the null refusal at %q", input, err, got, ok, path)
		}
	}
}

// A value that holds no null where the schema refuses one is left to the parser, read as it is with
// the switch off: a non-list on a list key, a list on a scalar key, a list key whose entries are all
// set, a hubExcludedSources entry that is not an object (the parser's refusal).
func TestInfiniteNullLeavesOtherShapes(t *testing.T) {
	for _, input := range []string{
		`{"tags":5}`, `{"cursor":[null]}`, `{"tags":[1,2]}`, `{"hubExcludedSources":["x"]}`,
		`{"hubExcludedSources":5}`, `{"browsingLevel":[null]}`,
	} {
		_, _, errOn := readNull(parseObj(t, input), InfinitePorts{HubID: true})
		_, errOff := ParseInfiniteWith(parseObj(t, input), InfinitePorts{HubID: true})
		if _, refused := NullRefusedPath(errOn); refused || fallback.Reason(errOn) != fallback.Reason(errOff) {
			t.Errorf("%s: on %v, off %v, want the same reading and no null refusal", input, errOn, errOff)
		}
	}
}

// The path names the null's own index, past entries that are not null.
func TestInfiniteNullNestedIndex(t *testing.T) {
	_, _, err := readNull(parseObj(t, `{"include":["cosmetics","tags",null]}`), InfinitePorts{})
	if got, _ := NullRefusedPath(err); got != "include.2" {
		t.Errorf("path %q, want include.2", got)
	}
}

// Controls: a null the schema accepts is read as with the switch off, and a level null is read as
// absent and named for the route. A stripped key (outside the schema) holding a null is nothing.
func TestInfiniteNullAccepted(t *testing.T) {
	for _, input := range []string{
		`{"fromPlatform":null}`, `{"notPublished":null}`, `{"scheduled":null}`,
		`{"authed":null,"direction":null}`, `{"view":null}`,
		`{"hubExcludedSources":[{"type":"User","targetId":3,"extra":null}]}`,
	} {
		off, errOff := ParseInfiniteWith(parseObj(t, input), InfinitePorts{HubID: true})
		on, level, errOn := readNull(parseObj(t, input), InfinitePorts{HubID: true})
		if errOn != nil || errOff != nil {
			t.Errorf("%s: on %v, off %v, want both parsed", input, errOn, errOff)
			continue
		}
		if level != "" || on.FromPlatform || on.NotPublished || on.Scheduled {
			t.Errorf("%s: parsed %+v (level null %q), want no level null and every coerced flag false", input, on, level)
		}
		if off.FromPlatform != on.FromPlatform || len(off.HubExcludedSources) != len(on.HubExcludedSources) {
			t.Errorf("%s: on and off parse differently", input)
		}
	}
	for input, key := range map[string]string{
		`{"browsingLevel":null}`:                            "browsingLevel",
		`{"preCapBrowsingLevel":null}`:                      "preCapBrowsingLevel",
		`{"browsingLevel":null,"preCapBrowsingLevel":null}`: "browsingLevel",
		`{"browsingLevel":1,"preCapBrowsingLevel":null}`:    "preCapBrowsingLevel",
	} {
		in, level, err := readNull(parseObj(t, input), InfinitePorts{})
		if err != nil || level != key {
			t.Errorf("%s: %v, level null %q, want parsed and %q", input, err, level, key)
			continue
		}
		if in.PreCapBrowsingLevel != nil || (key == "browsingLevel" && in.BrowsingLevel != nil) {
			t.Errorf("%s: a null level was read as a level", input)
		}
	}
	// A level null beside a refused null: the refusal (the schema's 400 whatever the cap).
	_, _, err := readNull(parseObj(t, `{"browsingLevel":null,"sort":null}`), InfinitePorts{})
	if p, ok := NullRefusedPath(err); !ok || p != "sort" {
		t.Errorf("a level null beside sort:null: %v, want the refusal at sort", err)
	}
}

// Two refused nulls: the path is the first in key order, whatever the map's order.
func TestInfiniteNullFirstPathIsDeterministic(t *testing.T) {
	for range 20 {
		_, _, err := readNull(parseObj(t, `{"userId":null,"cursor":null,"tags":[null],"limit":null}`), InfinitePorts{})
		if p, _ := NullRefusedPath(err); p != "cursor" {
			t.Fatalf("path %q, want cursor", p)
		}
	}
}

// The refusal comes before every other reading: a null beside a key that falls back, a sort the schema
// refuses, or an unknown key is still the null refusal (the app's 400 either way).
func TestInfiniteNullBeforeOtherRefusals(t *testing.T) {
	for _, input := range []string{
		`{"cursor":null,"sort":"Nope"}`, `{"cursor":null,"zzq":1}`, `{"cursor":null,"hatSort":"most"}`,
		`{"cursor":null,"ids":[1.5]}`, `{"cursor":null,"userId":0}`,
	} {
		_, _, err := readNull(parseObj(t, input), InfinitePorts{})
		if p, ok := NullRefusedPath(err); !ok || p != "cursor" || SortOutsideSchema(err) {
			t.Errorf("%s: %v, want the null refusal at cursor", input, err)
		}
	}
}
