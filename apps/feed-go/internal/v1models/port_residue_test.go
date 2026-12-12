package v1models

import (
	"context"
	"reflect"
	"strings"
	"testing"
)

// The list's last request-decided hand-backs with traffic, each behind its own switch, read by name
// so this file compiles where a switch does not exist yet (the request is then handed back as before).
// Every expected value is written from the Node code named beside it:
//
//   - `baseModels` (FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY): modelsEndpointSchema's
//     `z.union([z.string(), z.string().array()]).transform((rel) => { if (!rel) return undefined; …})`
//     (src/server/schema/model.schema.ts): a lone empty value is falsy, so no base model filter at
//     all, on the text search (resolveModelSearchIds' `baseModels`) and on the statement alike. A
//     repeated key is the array as given, its empty value kept.
//   - `followed` from a caller Node has no user for (FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT): the
//     handler's authedOnlyOptions are `favorites` and `hidden` only, so it searches signed out;
//     getModelsRaw adds no follow clause (`followed && sessionUser?.id`) but turns hidePrivateModels
//     off (`!ids && !username && !user && !followed && !collectionId`).
//   - `fromPlatform` (FEED_GO_V1_MODELS_SERVE_FROM_PLATFORM): `booleanString().optional()`, and
//     getModelsRaw's `if (fromPlatform)` EXISTS over a version with a trainingStatus, after the tag
//     clause and before the user lookup.
//
// The Node-checked bodies and statements are the list-base-models-empty*, list-followed-signed-out*
// and list-filter-from-platform* golden fixtures.

// residueDeps are Deps with the named Config switches on.
func residueDeps(switches ...string) *Deps {
	d := &Deps{}
	for _, s := range switches {
		withSwitch(&d.Config, s)
	}
	return d
}

// Off (the default) each request keeps its old reason on a public request; on, its own switch lifts
// it and not another's; a shadow sample reads it whatever the switches say.
func TestResidueSwitches(t *testing.T) {
	all := []string{"ServeBaseModelsEmpty", "ServeFollowedSignedOut", "ServeFromPlatform"}
	for _, c := range []struct {
		raw, reason, sw string
	}{
		{"query=golden&baseModels=&limit=2", "v1-models-query", "ServeBaseModelsEmpty"},
		{"baseModels=&limit=2", "v1-models-base-models-empty", "ServeBaseModelsEmpty"},
		{"followed=true&limit=2", "v1-models-followed", "ServeFollowedSignedOut"},
		{"followed=false", "v1-models-followed", "ServeFollowedSignedOut"},
		{"fromPlatform=true&limit=2", "v1-models-fromPlatform", "ServeFromPlatform"},
		{"fromPlatform=0", "v1-models-fromPlatform", "ServeFromPlatform"},
	} {
		if _, err := residueDeps().ParseList(c.raw, true); reason(err) != c.reason {
			t.Errorf("%s off: reason %q (%v), want %q", c.raw, reason(err), err, c.reason)
		}
		var others []string
		for _, s := range all {
			if s != c.sw {
				others = append(others, s)
			}
		}
		if _, err := residueDeps(others...).ParseList(c.raw, true); reason(err) != c.reason {
			t.Errorf("%s with only %v: reason %q, want %q", c.raw, others, reason(err), c.reason)
		}
		if _, err := residueDeps(c.sw).ParseList(c.raw, true); err != nil {
			t.Errorf("%s with %s: %v (%s)", c.raw, c.sw, err, reason(err))
		}
		if _, err := residueDeps().ParseList(c.raw, false); err != nil {
			t.Errorf("%s shadow: %v (%s)", c.raw, err, reason(err))
		}
	}
}

// A lone empty `baseModels` is no filter (the transform's `!rel`); any other spelling is read as
// before: a repeated key keeps its empty value, and with a text query that still hands back.
func TestBaseModelsEmptyParse(t *testing.T) {
	d := residueDeps("ServeBaseModelsEmpty")
	for raw, want := range map[string][]string{
		"baseModels=&limit=3":            nil,
		"baseModels&limit=3":             nil,
		"limit=3&baseModels=SDXL%201.0":  {"SDXL 1.0"},
		"baseModels=Pony&baseModels=":    {"Pony", ""},
		"baseModels=&baseModels=":        {"", ""},
		"query=golden&baseModels=":       nil,
		"query=golden&baseModels=Pony&x": {"Pony"},
	} {
		in, err := d.ParseList(raw, true)
		if err != nil {
			t.Errorf("%s: %v (%s)", raw, err, reason(err))
			continue
		}
		if !reflect.DeepEqual(in.BaseModels, want) {
			t.Errorf("%s: BaseModels %q, want %q", raw, in.BaseModels, want)
		}
	}
	for _, raw := range []string{"query=golden&baseModels=Pony&baseModels=", "query=golden&baseModels=&baseModels="} {
		if _, err := d.ParseList(raw, true); reason(err) != "v1-models-query" {
			t.Errorf("%s: reason %q, want v1-models-query (an empty value in an array is still not read)", raw, reason(err))
		}
	}
	// Off, a public request with a lone empty value is handed back (the statement here would bind
	// IN (''), listing nothing where Node filters nothing); any other spelling is read as before.
	for raw, want := range map[string]string{
		"baseModels=&limit=3":      "v1-models-base-models-empty",
		"limit=3&baseModels":       "v1-models-base-models-empty",
		"query=golden&baseModels=": "v1-models-query",
		// A key the schema rejects first keeps its own reason (Node's 400 precedes getModelsRaw).
		"baseModels=&nsfw=true&sort=New": "v1-models-sort",
	} {
		if _, err := residueDeps().ParseList(raw, true); reason(err) != want {
			t.Errorf("off %s: reason %q (%v), want %q", raw, reason(err), err, want)
		}
	}
	for raw, want := range map[string][]string{
		"baseModels=Pony&baseModels=": {"Pony", ""},
		"baseModels=&baseModels=":     {"", ""},
		"baseModels=SDXL%201.0":       {"SDXL 1.0"},
	} {
		in, err := residueDeps().ParseList(raw, true)
		if err != nil {
			t.Errorf("off %s: %v (%s), want %q (unchanged)", raw, err, reason(err), want)
			continue
		}
		if !reflect.DeepEqual(in.BaseModels, want) {
			t.Errorf("off %s: %q, want %q (unchanged)", raw, in.BaseModels, want)
		}
	}
}

// The statement for a lone empty `baseModels` has no base model clause; the control, a named one, has.
func TestBaseModelsEmptyStatement(t *testing.T) {
	d := residueDeps("ServeBaseModelsEmpty")
	for raw, wantClause := range map[string]bool{"baseModels=&limit=3": false, "baseModels=Pony&limit=3": true} {
		in, err := d.ParseList(raw, true)
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		raw := RawInput{Take: in.Limit, BaseModels: in.BaseModels, Sort: in.Sort, Period: in.Period, PeriodMode: in.PeriodMode}
		text, _, err := RawQuery(&raw)
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Contains(text, `"baseModel" IN (`); got != wantClause {
			t.Errorf("%v: base model clause %v, want %v", in.BaseModels, got, wantClause)
		}
	}
}

// `followed` from a caller with no user: read, and the own lists add nothing (no viewer, no follow
// clause), while hidePrivateModels reads it. `favorites` / `hidden` are still the 401 first.
func TestFollowedSignedOut(t *testing.T) {
	d := residueDeps("ServeFollowedSignedOut")
	for raw, want := range map[string]bool{"followed=true": true, "followed=yes&limit=2": true, "followed=false": false, "followed=0": false} {
		in, err := d.ParseList(raw, true)
		if err != nil {
			t.Errorf("%s: %v (%s)", raw, err, reason(err))
			continue
		}
		if in.Followed != want {
			t.Errorf("%s: Followed %v, want %v", raw, in.Followed, want)
		}
		own, err := d.readOwnLists(context.Background(), in, nil)
		if err != nil || !reflect.DeepEqual(own, ownLists{}) {
			t.Errorf("%s: own lists %+v %v, want none and no error", raw, own, err)
		}
		if got := hidePrivateModels(in, &RawInput{}); got == want {
			t.Errorf("%s: hidePrivateModels %v, want %v", raw, got, !want)
		}
	}
	for raw, want := range map[string]string{
		"followed=true&favorites=true": "v1-models-authed-only",
		"hidden=1&followed=true":       "v1-models-authed-only",
		"followed=maybe":               "v1-models-own-list-input",
	} {
		if _, err := d.ParseList(raw, true); reason(err) != want {
			t.Errorf("%s: reason %q (%v), want %q", raw, reason(err), err, want)
		}
	}
	// A signed-in viewer's `followed` with OwnList off (FollowedSignedOut on) is not lifted: it is the
	// viewer's follow list, which only FEED_GO_V1_MODELS_SERVE_OWN_LIST reads. Handed back, never read.
	for _, raw := range []string{"followed=true", "followed=false"} {
		in, err := d.ParseList(raw, true)
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		own, err := d.readOwnLists(context.Background(), in, &ListViewer{ID: 7})
		if reason(err) != "v1-models-followed" || !reflect.DeepEqual(own, ownLists{}) {
			t.Errorf("%s, a signed-in viewer with OwnList off: own lists %+v, reason %q (%v), want v1-models-followed",
				raw, own, reason(err), err)
		}
	}
	// Control: with OwnList on, a viewer's `followed` is read for them (here it reaches the replica read, which
	// these Deps do not configure), never the FollowedSignedOut hand-back.
	if in, err := d.ParseListOwn("followed=true", true, true); err != nil {
		t.Fatal(err)
	} else if _, err := d.readOwnLists(context.Background(), in, &ListViewer{ID: 7}); reason(err) != "v1-models-own-list-unconfigured" {
		t.Errorf("an own-list viewer's followed: reason %q, want v1-models-own-list-unconfigured (read for them)", reason(err))
	}
	// A viewer's own `followed` is unchanged: read for that viewer, the follow clause and all.
	in, err := d.ParseListOwn("followed=true", true, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.readOwnLists(context.Background(), in, nil); reason(err) != "v1-models-own-list-signed-out" {
		t.Errorf("an own-list caller with no viewer: reason %q, want v1-models-own-list-signed-out (unchanged)", reason(err))
	}
}

// `fromPlatform` is booleanString; true adds getModelsRaw's clause after the tag's and before the
// listed user's, false nothing.
func TestFromPlatform(t *testing.T) {
	d := residueDeps("ServeFromPlatform")
	for raw, want := range map[string]bool{"fromPlatform=true": true, "fromPlatform=ON": true, "fromPlatform=false": false, "fromPlatform=0": false} {
		in, err := d.ParseList(raw, true)
		if err != nil {
			t.Errorf("%s: %v (%s)", raw, err, reason(err))
			continue
		}
		if got := inputField(in, "FromPlatform"); got != want {
			t.Errorf("%s: FromPlatform %v, want %v", raw, got, want)
		}
	}
	for raw, want := range map[string]string{
		"fromPlatform=maybe":                 "v1-models-input-bool",
		"fromPlatform=1&fromPlatform=1":      "v1-models-input-duplicate",
		"fromPlatform=true&newCreators=true": "v1-models-newCreators",
	} {
		if _, err := d.ParseList(raw, true); reason(err) != want {
			t.Errorf("%s: reason %q (%v), want %q", raw, reason(err), err, want)
		}
	}
	const clause = `EXISTS (
      SELECT 1 FROM "ModelVersion" mv
      WHERE mv."trainingStatus" IS NOT NULL AND mv."modelId" = m."id"
    )`
	tag := 14
	for _, on := range []bool{true, false} {
		raw := RawInput{Take: 3, Sort: SortHighestRated, Period: "AllTime", PeriodMode: "published", TagID: &tag, TargetUserID: 1002}
		if f := reflect.ValueOf(&raw).Elem().FieldByName("FromPlatform"); f.IsValid() {
			f.SetBool(on)
		}
		text, _, err := RawQuery(&raw)
		if err != nil {
			t.Fatal(err)
		}
		at := strings.Index(text, clause)
		if (at >= 0) != on {
			t.Fatalf("FromPlatform %v: clause present %v", on, at >= 0)
		}
		if on {
			// The listed user's clause is the first `mm."userId" = ` after the tag's (an earlier one is
			// the withheld clause's owner arm).
			tagAt := strings.Index(text, `tom."tagId" = `)
			userAt := tagAt + strings.Index(text[tagAt:], `mm."userId" = `)
			if tagAt < 0 || at <= tagAt || userAt <= at {
				t.Fatalf("clause at %d, want after the tag's (%d) and before the user's (%d)", at, tagAt, userAt)
			}
		}
	}
}
