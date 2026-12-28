package modelfeed

import (
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// `poiOnly` / `minorOnly` (Ports.PoiMinorOnly, FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY, DESIGN.md
// §15.2.21). Off, a truthy one is the fallback it always was; on, the expectations below are
// transcribed from getModelsRaw (src/server/services/model.service.ts):
//
//	if (isModerator) {
//	  if (poiOnly) AND.push(Prisma.sql`${pSql}."poi" = true`);
//	  if (minorOnly) AND.push(Prisma.sql`${pSql}."minor" = true`);
//	}
//
// after the excluded-tag clause and before the tag filter, with isModerator = sessionUser?.isModerator.

// Invariant guard (true before this change too): with the switch off, every other port on or not,
// a truthy one still falls back under its own name.
func TestPoiMinorOnlySwitchOffFallsBackAsBefore(t *testing.T) {
	every := Ports{IDs: true, Followed: true, HidePaid: true, NewCreators: true, PublishedRange: true, Query: true,
		Hidden: true, RecentlyAdded: true, SupportsGeneration: true, IsFeatured: true, Availability: true, Page: true,
		UnknownKeys: true, Pending: true, NullParity: true}
	for raw, want := range map[string]string{
		`{"json":{"poiOnly":true}}`:                    "input-poiOnly",
		`{"json":{"minorOnly":true}}`:                  "input-minorOnly",
		`{"json":{"poiOnly":true,"minorOnly":true}}`:   "input-poiOnly",
		`{"json":{"minorOnly":"yes"}}`:                 "input-minorOnly",
		`{"json":{"minorOnly":true,"disableMinor":1}}`: "input-minorOnly",
	} {
		for _, p := range []Ports{{}, every} {
			if _, err := parseWith(t, raw, p); fallback.Reason(err) != want {
				t.Errorf("off %+v, %s: %v (%q), want %s", p, raw, err, fallback.Reason(err), want)
			}
		}
	}
	// Positive control: false is parsed either way.
	if _, err := parseWith(t, `{"json":{"poiOnly":false,"minorOnly":false}}`, Ports{}); err != nil {
		t.Fatalf("false: %v", err)
	}
}

// `poiOnly: z.boolean().optional()`, `minorOnly: z.boolean().optional()`
// (src/server/schema/model.schema.ts): on, a JSON boolean is read; null or any other kind is the
// schema's 400 (input-invalid, its detail naming the key).
func TestPortPoiMinorOnlyParse(t *testing.T) {
	on := Ports{PoiMinorOnly: true}
	for raw, want := range map[string][2]bool{
		`{"json":{"poiOnly":true}}`:                    {true, false},
		`{"json":{"minorOnly":true}}`:                  {false, true},
		`{"json":{"poiOnly":true,"minorOnly":true}}`:   {true, true},
		`{"json":{"poiOnly":false,"minorOnly":false}}`: {false, false},
		`{"json":{}}`: {false, false},
	} {
		in, err := parseWith(t, raw, on)
		if err != nil || in.PoiOnly != want[0] || in.MinorOnly != want[1] {
			t.Errorf("on, %s: %+v, %v; want poiOnly %v minorOnly %v", raw, in, err, want[0], want[1])
		}
	}
	for raw, detail := range map[string]string{
		`{"json":{"poiOnly":null}}`:     "poiOnly",
		`{"json":{"poiOnly":"true"}}`:   "poiOnly",
		`{"json":{"minorOnly":1}}`:      "minorOnly",
		`{"json":{"minorOnly":"true"}}`: "minorOnly",
		`{"json":{"minorOnly":[true]}}`: "minorOnly",
	} {
		_, err := parseWith(t, raw, on)
		if fallback.Reason(err) != "input-invalid" || !strings.Contains(err.Error(), detail) {
			t.Errorf("on, %s: %v (%q), want input-invalid naming %s", raw, err, fallback.Reason(err), detail)
		}
	}
}

// The clauses, on the standard path (mm) and the per-base-model path (mbm), for a moderator only.
// Each case compares the whole statement with the same query without the flags: the flags add
// exactly the named text at exactly that place, bind nothing, and for a non-moderator add nothing.
func TestBuildPoiMinorOnly(t *testing.T) {
	base := func(mod bool, baseModels []string) PageQuery {
		return PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 31, ViewerID: 3, IsModerator: mod,
			ExcludedTagIDs: []int{9}, TagIDs: []int{77}, BaseModels: baseModels}
	}
	for _, c := range []struct {
		name       string
		mod        bool
		baseModels []string
		poi, minor bool
		inserted   string // "" = the statement is unchanged
	}{
		{"moderator, both", true, nil, true, true, `mm."poi" = true AND mm."minor" = true AND `},
		{"moderator, poiOnly", true, nil, true, false, `mm."poi" = true AND `},
		{"moderator, minorOnly", true, nil, false, true, `mm."minor" = true AND `},
		{"moderator, one base model (mbm)", true, []string{"SDXL 1.0"}, true, true, `mbm."poi" = true AND mbm."minor" = true AND `},
		{"signed-in non-moderator", false, nil, true, true, ""},
	} {
		plain := build(t, base(c.mod, c.baseModels))
		q := base(c.mod, c.baseModels)
		q.PoiOnly, q.MinorOnly = c.poi, c.minor
		got := build(t, q)
		if !reflect.DeepEqual(got.Args, plain.Args) {
			t.Errorf("%s: args %#v, want %#v (nothing bound)", c.name, got.Args, plain.Args)
		}
		gotText, plainText := norm(got.Text), norm(plain.Text)
		if c.inserted == "" {
			if gotText != plainText {
				t.Errorf("%s: statement changed:\n%s\nwant\n%s", c.name, gotText, plainText)
			}
			continue
		}
		if strings.Count(gotText, c.inserted) != 1 || strings.Replace(gotText, c.inserted, "", 1) != plainText {
			t.Errorf("%s: want %q added once and nothing else:\n%s\nplain\n%s", c.name, c.inserted, gotText, plainText)
		}
		// Between the excluded-tag clause (a viewer's: `OR m."userId" = $n)`) and the tag filter.
		around := regexp.MustCompile(`OR m\."userId" = \$\d+\) AND ` + regexp.QuoteMeta(c.inserted) +
			`EXISTS \(SELECT 1 FROM "TagsOnModels" tom WHERE tom\."modelId" = m\."id" AND tom\."tagId" = \$\d+\)`)
		if !around.MatchString(gotText) {
			t.Errorf("%s: %q not between the excluded tags and the tag filter:\n%s", c.name, c.inserted, gotText)
		}
	}
}

// The input reaches the page query (Serve → servePage → PageQuery): a moderator's minorOnly page
// is held to minor models, a signed-in non-moderator's and a signed-out one's are not.
func TestServePoiMinorOnlyReachesQuery(t *testing.T) {
	for _, c := range []struct {
		name   string
		viewer *Viewer
		want   bool
	}{
		{"moderator", &Viewer{ID: 3, IsModerator: true}, true},
		{"signed in", &Viewer{ID: 3}, false},
		{"signed out", nil, false},
	} {
		e := newEnv([]testRow{})
		in := baseInput()
		in.MinorOnly, in.PoiOnly = true, true
		if _, err := serve(t, e, in, c.viewer); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if len(e.queries) != 1 {
			t.Fatalf("%s: %d page queries, want 1", c.name, len(e.queries))
		}
		q := norm(e.queries[0])
		for _, frag := range []string{`mm."poi" = true`, `mm."minor" = true`} {
			if got := strings.Contains(q, frag); got != c.want {
				t.Errorf("%s: %s present %v, want %v:\n%s", c.name, frag, got, c.want, q)
			}
		}
	}
}
