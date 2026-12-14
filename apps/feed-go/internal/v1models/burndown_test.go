package v1models

import (
	"context"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The list filters (allowCommercialUse, paidAccess, supportsGeneration) and the two misses (an absent
// gallery-settings key, a creator-membership miss) served behind their own switches. Every expected
// value below is written from the Node code named next to it, never from this package.

var allListPorts = ListPorts{AllowCommercialUse: true, PaidAccess: true, SupportsGeneration: true}

// Off (ParseList, every switch off) each key is its old `v1-models-<key>` fallback, and a switch lifts
// only its own key.
func TestListPortsOffKeepTheOldReason(t *testing.T) {
	for raw, want := range map[string]string{
		"allowCommercialUse=Image":            "v1-models-allowCommercialUse",
		"paidAccess=true":                     "v1-models-paidAccess",
		"supportsGeneration=true":             "v1-models-supportsGeneration",
		"paidAccess=true&tagname=x":           "v1-models-paidAccess", // the first unported key names it
		"limit=3&allowCommercialUse=&nsfw=no": "v1-models-allowCommercialUse",
	} {
		if _, err := ParseList(raw); reason(err) != want {
			t.Errorf("off %s: reason %q (%v), want %q", raw, reason(err), err, want)
		}
	}
	for _, c := range []struct {
		ports ListPorts
		raw   string
		want  string
	}{
		{ListPorts{PaidAccess: true, SupportsGeneration: true}, "allowCommercialUse=Sell", "v1-models-allowCommercialUse"},
		{ListPorts{AllowCommercialUse: true, SupportsGeneration: true}, "paidAccess=1", "v1-models-paidAccess"},
		{ListPorts{AllowCommercialUse: true, PaidAccess: true}, "supportsGeneration=yes", "v1-models-supportsGeneration"},
		// A lifted key does not lift another unported one.
		{allListPorts, "supportsGeneration=true&tagname=x", "v1-models-tagname"},
		// Nor the 400 for browsingLevel (userPreferencesSchema's z.number() refuses every query string).
		{allListPorts, "browsingLevel=31", "v1-models-browsingLevel"},
		// No switch lifts the price range: Go would otherwise answer it unfiltered.
		{allListPorts, "priceMin=1", "v1-models-priceMin"},
		{allListPorts, "priceMax=500", "v1-models-priceMax"},
		{allListPorts, "priceMax=0", "v1-models-priceMax"},
		// Nor the downloadable filter.
		{allListPorts, "downloadable=true", "v1-models-downloadable"},
	} {
		if _, err := ParseListWith(c.raw, c.ports); reason(err) != c.want {
			t.Errorf("%+v %s: reason %q (%v), want %q", c.ports, c.raw, reason(err), err, c.want)
		}
	}
	// Deps.ParseList on a public request reads Config's switches; a nil Deps parses with every switch off.
	var nilDeps *Deps
	if _, err := nilDeps.ParseList("paidAccess=true", true); reason(err) != "v1-models-paidAccess" {
		t.Errorf("nil deps: %v", err)
	}
	d := &Deps{Config: Config{ServePaidAccess: true}}
	if in, err := d.ParseList("paidAccess=true", true); err != nil || !in.PaidAccess {
		t.Errorf("deps with ServePaidAccess: %+v %v", in, err)
	}
	if _, err := d.ParseList("supportsGeneration=true", true); reason(err) != "v1-models-supportsGeneration" {
		t.Errorf("deps without ServeSupportsGeneration: %v", err)
	}
	// A shadow sample reads all three whatever the switches say (they read no cache, write nothing).
	for _, dd := range []*Deps{nil, {}, d} {
		in, err := dd.ParseList("allowCommercialUse=Rent&paidAccess=yes&supportsGeneration=1", false)
		if err != nil || !reflect.DeepEqual(in.AllowCommercialUse, []string{"Rent"}) || !in.PaidAccess || !in.SupportsGeneration {
			t.Errorf("shadow, deps %+v: %+v %v", dd, in, err)
		}
	}
	// Other unported keys still fall back in the shadow (`tagname` no longer does: a shadow sample
	// reads it, FEED_GO_V1_MODELS_SERVE_TAGNAME or not).
	if _, err := d.ParseList("paidAccess=yes&needsReview=true", false); reason(err) != "v1-models-needsReview" {
		t.Errorf("shadow needsReview: %v", err)
	}
}

// On, the keys are read as modelsEndpointSchema reads req.query.
func TestListPortsParse(t *testing.T) {
	type want struct {
		acu      []string
		paid     bool
		supports bool
	}
	for raw, w := range map[string]want{
		// licensingSchema (src/server/schema/model.schema.ts:51-56): one value becomes [value], a repeated
		// key is the array as given, a lone empty value is falsy (undefined: no filter).
		"allowCommercialUse=RentCivit":                         {acu: []string{"RentCivit"}},
		"allowCommercialUse=SellMerge&allowCommercialUse=None": {acu: []string{"SellMerge", "None"}},
		"allowCommercialUse=Rent&allowCommercialUse=Rent":      {acu: []string{"Rent", "Rent"}},
		"allowCommercialUse=":                                  {},
		"allowCommercialUse":                                   {},
		// booleanString (src/utils/zod-helpers.ts:131-136) via z.stringbool(): model.schema.ts:124, :131.
		"paidAccess=yes":        {paid: true},
		"paidAccess=0":          {},
		"supportsGeneration=ON": {supports: true},
		"supportsGeneration=disabled&paidAccess=Enabled":             {paid: true},
		"allowCommercialUse=Image&paidAccess=y&supportsGeneration=1": {acu: []string{"Image"}, paid: true, supports: true},
	} {
		in, err := ParseListWith(raw, allListPorts)
		if err != nil {
			t.Errorf("%s: %v (%s)", raw, err, reason(err))
			continue
		}
		if !reflect.DeepEqual(in.AllowCommercialUse, w.acu) || in.PaidAccess != w.paid || in.SupportsGeneration != w.supports {
			t.Errorf("%s: acu %#v paid %v supports %v, want %+v", raw, in.AllowCommercialUse, in.PaidAccess, in.SupportsGeneration, w)
		}
	}
	// Node's 400s fall back: an enum value of the wrong case or outside CommercialUse
	// (packages/civitai-db-schema/src/enums.ts:217-224), an empty value inside an array, a value
	// stringbool does not read, a repeated boolean (an array).
	for raw, want := range map[string]string{
		"allowCommercialUse=image":                    "v1-models-input-enum",
		"allowCommercialUse=Commercial":               "v1-models-input-enum",
		"allowCommercialUse=Sell&allowCommercialUse=": "v1-models-input-enum",
		"paidAccess=maybe":                            "v1-models-input-bool",
		"paidAccess=":                                 "v1-models-input-bool",
		"supportsGeneration=1&supportsGeneration=1":   "v1-models-input-duplicate",
	} {
		if _, err := ParseListWith(raw, allListPorts); reason(err) != want {
			t.Errorf("%s: reason %q (%v), want %q", raw, reason(err), err, want)
		}
	}
}

// getModelsRaw's clauses, in Node's order (src/server/services/model.service.ts): allowCommercialUse
// after the status (:1046-1053), paidAccess after earlyAccess (:1103-1112), supportsGeneration after
// the availability (:1162-1170) with coveredForUserSql for a member (coverage-source.ts:112-118: the
// one column, coverageColumn(next) at :51-53), all before the cursor and the level.
func TestRawQueryListFilters(t *testing.T) {
	const earlyAccess = `EXISTS ( SELECT 1 FROM "PaidAccess" pa JOIN "ModelVersion" pamv ON pamv.id = pa."entityId" ` +
		`WHERE pa."entityType" = 'ModelVersion' AND pamv."modelId" = m.id AND pamv.status = 'Published'::"ModelStatus" ` +
		`AND pa."endsAt" > NOW() )`
	const paidAccess = `EXISTS ( SELECT 1 FROM "PaidAccess" pa JOIN "ModelVersion" pamv ON pamv.id = pa."entityId" ` +
		`WHERE pa."entityType" = 'ModelVersion' AND pamv."modelId" = m.id AND pamv.status = 'Published'::"ModelStatus" ` +
		`AND pa."timeframeDays" IS NULL )`
	for _, c := range []struct {
		next bool
		col  string
	}{{false, `gc."covered"`}, {true, `gc."coveredNext"`}} {
		text, args, err := RawQuery(&RawInput{IncludeWithheld: true,
			Sort: SortHighestRated, AllowCommercialUse: []string{"Rent", "SellMerge"}, IDs: []int{5003},
			EarlyAccess: true, PaidAccess: true, SupportsGeneration: true, CoverageNext: c.next, BrowsingLevel: 7,
		})
		if err != nil {
			t.Fatal(err)
		}
		want := `WHERE (mm."mode" IS NULL OR mm."mode" != $1::"ModelModifier") AND mm."status" = $2::"ModelStatus" ` +
			`AND (NOT COALESCE(( SELECT lv."baseModel" FROM "ModelVersion" lv WHERE lv."modelId" = m.id ` +
			`AND lv.status = 'Published'::"ModelStatus" ORDER BY lv.index LIMIT 1 ) ` +
			`= ANY(ARRAY[$3,$4,$5,$6,$7,$8,$9,$10,$11,$12]::text[]), false) ` +
			`AND m."allowCommercialUse" && ARRAY[$13,$14]::"CommercialUse"[]) AND mm."modelId" IN ($15) AND ` + earlyAccess +
			` AND ` + paidAccess + ` AND mm."availability" != 'Private'::"Availability" ` +
			`AND EXISTS (SELECT 1 FROM "GenerationCoverage" gc WHERE gc."modelId" = m."id" AND ` + c.col + `) ` +
			`AND (mm."nsfwLevel" & $16) != 0 ORDER BY`
		if n := NormalizeSQL(text); !strings.Contains(n, want) {
			t.Errorf("next=%v: statement lacks\n %s\nin\n %s", c.next, want, n)
		}
		if !reflect.DeepEqual(args, []any{"Archived", "Published",
			"Stable Cascade", "Flux.1 Krea", "Flux.1 Kontext", "Flux.3 Klein", "Flux.3 Klein-base", "Flux.2 D",
			"Flux.2 Klein 9B", "Flux.2 Klein 9B-base", "Qwen 2.1", "Ideogram 4.0", "Rent", "SellMerge", 5003, 7, 101}) {
			t.Errorf("next=%v: args %#v", c.next, args)
		}
	}
	// None set: none of the three clauses.
	text, _, _ := RawQuery(&RawInput{IncludeWithheld: true, Sort: SortHighestRated, BrowsingLevel: 7})
	for _, absent := range []string{`"allowCommercialUse" &&`, `"timeframeDays" IS NULL`, `"GenerationCoverage"`} {
		if strings.Contains(text, absent) {
			t.Errorf("unfiltered statement holds %q", absent)
		}
	}
}

// resolveModelSearchIds' canGenerate filter (src/server/services/model-search.service.ts:206-210,
// :224): `${canGenerateField} = true`, after the base models, the field by nextCoverageEnabled.
func TestSearchRequestSupportsGeneration(t *testing.T) {
	for _, c := range []struct {
		next bool
		want string
	}{
		{false, `{"q":"a","limit":4,"filter":["nsfwLevel IN [1]","type IN [LORA]","versions.baseModel IN [\"Pony\"]","canGenerate = true"],"attributesToRetrieve":["id"]}`},
		{true, `{"q":"a","limit":4,"filter":["nsfwLevel IN [1]","type IN [LORA]","versions.baseModel IN [\"Pony\"]","canGenerateNext = true"],"attributesToRetrieve":["id"]}`},
	} {
		in, err := ParseListWith("query=a&limit=3&types=LORA&baseModels=Pony&supportsGeneration=true", allListPorts)
		if err != nil {
			t.Fatal(err)
		}
		body, err := searchRequest(in, browsing.PublicLevels, c.next).Body()
		if err != nil {
			t.Fatal(err)
		}
		if string(body) != c.want {
			t.Errorf("next=%v:\n got  %s\n want %s", c.next, body, c.want)
		}
	}
	// `supportsGeneration=false` adds no filter (`supportsGeneration ? … : undefined`).
	in, _ := ParseListWith("query=a&limit=3&supportsGeneration=false", allListPorts)
	if body, _ := searchRequest(in, browsing.PublicLevels, true).Body(); string(body) != `{"q":"a","limit":4,"filter":["nsfwLevel IN [1]"],"attributesToRetrieve":["id"]}` {
		t.Errorf("false: %s", body)
	}
}

// The list through ServeList: each switch off is the old fallback; on, the clause reaches the statement,
// and supportsGeneration keeps only the versions whose own `covered` is set
// (src/server/services/model-search.service.ts:374), whatever the coverage-next column says.
func TestServeListFilterSwitches(t *testing.T) {
	// A public request (Serving): the one the switches gate.
	list := func(t *testing.T, w *testWorld, q string, cfg func(*Config)) (string, error) {
		t.Helper()
		d := w.deps(t)
		if cfg != nil {
			cfg(&d.Config)
		}
		ans, err := ServeList(context.Background(), d, d.Sources, ListRequest{Query: q, Path: "/api/v1/models", Host: "site.example.test", Serving: true})
		if err != nil {
			return "", err
		}
		body, _ := superjson.Plain(ans.Body)
		return string(body), nil
	}
	for _, c := range []struct {
		q, reason, clause string
		on                func(*Config)
	}{
		{"allowCommercialUse=Sell", "v1-models-allowCommercialUse", `m."allowCommercialUse" && ARRAY[$`, func(c *Config) { c.ServeAllowCommercialUse = true }},
		{"paidAccess=true", "v1-models-paidAccess", `pa."timeframeDays" IS NULL`, func(c *Config) { c.ServePaidAccess = true }},
		{"supportsGeneration=true", "v1-models-supportsGeneration", `"GenerationCoverage" gc`, func(c *Config) { c.ServeSupportsGeneration = true }},
	} {
		if _, err := list(t, newTestWorld(), c.q, nil); reason(err) != c.reason {
			t.Errorf("%s off: %q (%v), want %q", c.q, reason(err), err, c.reason)
		}
		w := newTestWorld()
		if _, err := list(t, w, c.q, c.on); err != nil {
			t.Errorf("%s on: %v (%s)", c.q, err, reason(err))
			continue
		}
		if n := NormalizeSQL(w.modelStatement(t)); !strings.Contains(n, c.clause) {
			t.Errorf("%s on: statement lacks %q:\n%s", c.q, c.clause, n)
		}
		// A shadow sample with the switch off is computed, the clause in its statement: the shadow
		// compares the filter before a switch serves it.
		w = newTestWorld()
		d := w.deps(t)
		if _, err := ServeList(context.Background(), d, d.Sources, ListRequest{Query: c.q, Path: "/api/v1/models", Host: "site.example.test"}); err != nil {
			t.Errorf("%s shadow, switch off: %v (%s), want computed", c.q, err, reason(err))
			continue
		}
		if n := NormalizeSQL(w.modelStatement(t)); !strings.Contains(n, c.clause) {
			t.Errorf("%s shadow: statement lacks %q:\n%s", c.q, c.clause, n)
		}
	}

	// CoverageNext on, with each version's `coveredNext` the opposite of its `covered`: the filter reads
	// `covered` alone.
	on := func(c *Config) { c.ServeSupportsGeneration, c.CoverageNext = true, true }
	uncovered := func(w *testWorld) {
		o := w.entries[KeyDataForModel+":5001"].(superjson.Object)
		v := getVal(o, "versions").([]any)[0].(superjson.Object)
		nv := cloneObject(v)
		nv.Set("covered", false)
		nv.Set("coveredNext", true)
		o = cloneObject(o)
		o.Set("versions", []any{nv})
		w.entries[KeyDataForModel+":5001"] = o
	}
	for _, c := range []struct {
		name      string
		q         string
		uncovered bool
		want      string
	}{
		{"covered, filtered", "supportsGeneration=true", false, `"modelVersions":[{"id":6001,`},
		{"uncovered, filtered", "supportsGeneration=true", true, `"modelVersions":[]`},
		{"uncovered, not filtered", "supportsGeneration=false", true, `"modelVersions":[{"id":6001,`},
	} {
		w := newTestWorld()
		if c.uncovered {
			uncovered(w)
		}
		body, err := list(t, w, c.q, on)
		if err != nil {
			t.Errorf("%s: %v (%s)", c.name, err, reason(err))
			continue
		}
		if !strings.Contains(body, c.want) {
			t.Errorf("%s: body lacks %s:\n%s", c.name, c.want, body)
		}
	}
}

// An absent gallery-settings key of a held (minor or SFW-only) model, with
// FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS: getShowcaseHeldLevels (model.service.ts:6975-6977)
// rebuilds it (getGallerySettingsByModelId, :6641-6651: `sfwHeld = minor || sfwOnly`, the level
// heldGalleryLevel(stored.level, model), browsingLevel.constants.ts:291-297) and holds the showcase at
// `gallery.level` when sfwHeld, else heldGalleryLevel(undefined, flags) = PG|PG-13. The row here is
// SFW-only with a stored level of 1 (PG): image 8101 (PG) is kept, 8102 (PG-13) is held out; a model
// row the rebuild finds not held leaves both (the SFW limit).
func TestServeDetailGallerySettingsMissComputed(t *testing.T) {
	setup := func(t *testing.T, modelSfwOnly bool, cfg func(*Deps)) (*Deps, *int) {
		t.Helper()
		w := newTestWorld()
		w.modelRow["sfwOnly"] = true
		cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
		w.entries[hydrate.KeyVersionImages+":6001"] = append(meta("modelVersionId", int64(6001), "images", []any{
			meta("id", int64(8101), "url", "u81", "nsfwLevel", int64(1), "type", "image", "poi", false, "minor", false),
			meta("id", int64(8102), "url", "u82", "nsfwLevel", int64(2), "type", "image", "poi", false, "minor", false),
		}), cached)
		w.entries[hydrate.KeyTagIDs+":8101"] = append(meta("imageId", int64(8101), "tags", []any{}), cached)
		w.entries[hydrate.KeyTagIDs+":8102"] = append(meta("imageId", int64(8102), "tags", []any{}), cached)
		d := w.deps(t)
		lookups := 0
		w.db.Routes = append(w.db.Routes, testkit.Route{Match: `jsonb_typeof("gallerySettings"->'level')`, Rows: func(args []any) (*testkit.Rows, error) {
			lookups++
			return testkit.NewRows([]string{"id", "minor", "sfwOnly", "levelType", "level"},
				[]any{int32(5001), false, modelSfwOnly, "number", "1"}), nil
		}})
		d.Sources.Compute = &hydrate.MissCompute{Now: func() time.Time { return testNow }}
		if cfg != nil {
			cfg(d)
		}
		return d, &lookups
	}
	on := func(d *Deps) { d.Config.ComputeMisses, d.Config.ServeGallerySettingsMiss = true, true }

	// Off (the switch, or the miss computation): the old fallback, nothing looked up.
	for name, cfg := range map[string]func(*Deps){
		"switch off":      func(d *Deps) { d.Config.ComputeMisses = true },
		"no miss compute": func(d *Deps) { d.Config.ServeGallerySettingsMiss = true },
		"both off":        nil,
	} {
		d, lookups := setup(t, true, cfg)
		_, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001", TrainingDataSQL: TrainingDataSQLHash})
		if reason(err) != "gallery-settings-miss" || *lookups != 0 {
			t.Errorf("%s: %q (%v), lookups %d, want gallery-settings-miss and none", name, reason(err), err, *lookups)
		}
	}

	for _, c := range []struct {
		name      string
		sfwOnly   bool
		serving   bool
		has, lack []string
	}{
		{"held at the stored level (shadow)", true, false, []string{"u81/original=true/8101.jpeg"}, []string{"8102.jpeg"}},
		{"held at the stored level (public)", true, true, []string{"u81/original=true/8101.jpeg"}, []string{"8102.jpeg"}},
		{"the rebuild finds it not held", false, false, []string{"u81/original=true/8101.jpeg", "u82/original=true/8102.jpeg"}, nil},
	} {
		d, lookups := setup(t, c.sfwOnly, on)
		ans, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001", TrainingDataSQL: TrainingDataSQLHash, Serving: c.serving})
		if err != nil {
			t.Errorf("%s: %v (%s)", c.name, err, reason(err))
			continue
		}
		body, _ := superjson.Plain(ans.Body)
		for _, s := range c.has {
			if !strings.Contains(string(body), s) {
				t.Errorf("%s: body lacks %s:\n%s", c.name, s, body)
			}
		}
		for _, s := range c.lack {
			if strings.Contains(string(body), s) {
				t.Errorf("%s: body holds %s:\n%s", c.name, s, body)
			}
		}
		if *lookups != 1 {
			t.Errorf("%s: %d hold lookups, want 1", c.name, *lookups)
		}
	}
}

// A creator-membership miss with FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS is getValidCreatorMembershipMap
// (src/server/services/creator-membership.service.ts:102-142, read for the v1 API at
// model.service.ts:7267): the subscriptions' highest tier, valid unless free or founder (:97). The
// owner hides Buzz by default, so a valid member's model stats carry `tippedAmountCount: null`
// (hasValidMembership, model.service.ts:7314) and a free one's the metric (5 here).
func TestServeDetailMembershipMissComputed(t *testing.T) {
	setup := func(t *testing.T, tier string, failRead bool, cfg func(*Deps)) (*Deps, *int) {
		t.Helper()
		w := newTestWorld()
		w.entries[KeyMetricPrivacy+":1001"] = meta("hideModelBuzz", true, "hideModelDownloads", false, "hideModelGenerations", false)
		if failRead {
			// A stored value whose GET fails: Node's one mGet throws, and every id is a miss.
			w.entries[KeyMembershipValid+":1001"] = false
			w.failKey = KeyMembershipValid + ":1001"
		}
		d := w.deps(t)
		lookups := 0
		w.db.Routes = append(w.db.Routes, testkit.Route{Match: `FROM "CustomerSubscription"`, Rows: func(args []any) (*testkit.Rows, error) {
			lookups++
			return testkit.NewRows([]string{"userId", "metadata", "productMetadata"},
				[]any{int32(1001), `{}`, `{"tier":"` + tier + `"}`}), nil
		}})
		d.Sources.Compute = &hydrate.MissCompute{TierMetadataKey: "tier", Now: func() time.Time { return testNow }}
		if cfg != nil {
			cfg(d)
		}
		return d, &lookups
	}
	on := func(d *Deps) { d.Config.ComputeMisses, d.Config.ServeMembershipMiss = true, true }

	for name, c := range map[string]struct {
		fail bool
		cfg  func(*Deps)
		want string
	}{
		"switch off":                {false, func(d *Deps) { d.Config.ComputeMisses = true }, "v1-models-membership-miss"},
		"no miss compute":           {false, func(d *Deps) { d.Config.ServeMembershipMiss = true }, "v1-models-membership-miss"},
		"switch off, a failed read": {true, func(d *Deps) { d.Config.ComputeMisses = true }, "v1-models-membership-read-failed"},
	} {
		d, lookups := setup(t, "gold", c.fail, c.cfg)
		_, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001", TrainingDataSQL: TrainingDataSQLHash})
		if reason(err) != c.want || *lookups != 0 {
			t.Errorf("%s: %q (%v), lookups %d, want %q and none", name, reason(err), err, *lookups, c.want)
		}
	}

	for _, c := range []struct {
		name    string
		tier    string
		fail    bool
		serving bool
		want    string
	}{
		{"a gold member (shadow)", "gold", false, false, `"tippedAmountCount":null`},
		{"a silver member (public)", "silver", false, true, `"tippedAmountCount":null`},
		{"a founder is no member", "founder", false, false, `"tippedAmountCount":5`},
		{"a failed read is computed", "bronze", true, false, `"tippedAmountCount":null`},
	} {
		d, lookups := setup(t, c.tier, c.fail, on)
		ans, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001", TrainingDataSQL: TrainingDataSQLHash, Serving: c.serving})
		if err != nil {
			t.Errorf("%s: %v (%s)", c.name, err, reason(err))
			continue
		}
		body, _ := superjson.Plain(ans.Body)
		if !strings.Contains(string(body), c.want) || *lookups != 1 {
			t.Errorf("%s: lookups %d, body lacks %s:\n%s", c.name, *lookups, c.want, body)
		}
	}
}

// A shadow sample writes nothing (missServe.write): with creator-memberships written back
// (FEED_GO_CACHE_WRITEBACK), CreatorMembershipsComputed would SET the key Node reads, so a sample keeps
// the fallback and the key stays unset, switch on or not. The positive control: a public request
// with the same configuration computes the miss and writes the key, as getValidCreatorMembershipMap's
// backfill does (creator-membership.service.ts:134-142).
func TestMembershipMissShadowWritesNothing(t *testing.T) {
	run := func(t *testing.T, serving bool) (*testWorld, error) {
		t.Helper()
		w := newTestWorld()
		w.entries[KeyMetricPrivacy+":1001"] = meta("hideModelBuzz", true, "hideModelDownloads", false, "hideModelGenerations", false)
		d := w.deps(t)
		w.db.Routes = append(w.db.Routes, testkit.Route{Match: `FROM "CustomerSubscription"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"userId", "metadata", "productMetadata"}, []any{int32(1001), `{}`, `{"tier":"gold"}`}), nil
		}})
		d.Sources.Compute = &hydrate.MissCompute{TierMetadataKey: "tier", Now: func() time.Time { return testNow },
			WriteBack: hydrate.WriteSet{hydrate.MissCreatorMemberships: true}}
		d.Config.ComputeMisses, d.Config.ServeMembershipMiss = true, true
		_, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001", TrainingDataSQL: TrainingDataSQLHash, Serving: serving})
		return w, err
	}
	key := KeyMembershipValid + ":1001"
	w, err := run(t, false)
	if reason(err) != "v1-models-membership-miss" {
		t.Errorf("shadow with write-back: %q (%v), want v1-models-membership-miss", reason(err), err)
	}
	if _, ok := w.cache.String(key); ok {
		t.Error("a shadow sample wrote the creator-membership key")
	}
	w, err = run(t, true)
	if err != nil {
		t.Fatalf("public with write-back: %v (%s)", err, reason(err))
	}
	if _, ok := w.cache.String(key); !ok {
		t.Error("a public request with write-back did not write the creator-membership key")
	}
}
