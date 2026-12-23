package modelfeed

import (
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// `modelVersionIds`, `status` and `needsReview` on model.getAll. model.getAll has had no Node
// implementation since civitai#11045, so a request this port refuses is a 503, not Node's answer: the
// article embed's version card (`ids` + `modelVersionIds`) and the moderator's Model status chips
// (`status`) both 503'd. The expectations are transcribed from getModelsRaw /
// getModelsWithImagesAndModelVersions (src/server/services/model.service.ts, as it stood at
// cefe98cf18^, and still there for its other callers):
//
//	if (!!modelVersionIds?.length) AND.push(EXISTS (… mv."id" IN (…) AND mv."modelId" = mm."modelId"))
//	if (!!modelVersionIds?.length) modelVersions = modelVersions.filter((mv) => modelVersionIds.includes(mv.id))
//	if (!sessionUser?.isModerator || !status?.length) AND.push(status = Published)
//	else { if (status.includes(Unpublished)) status.push(UnpublishedViolation); AND.push(status IN (…)) }
//	if (needsReview && sessionUser?.isModerator) AND.push(MODEL_NEEDS_REVIEW_WITHOUT_RULES_SQL OR EXISTS (…))
//	isCardVisibleVersion(mv, { anyStatus: !!sessionUser?.isModerator && !!status?.length, … })
//
// Fixture values are pairwise distinct: model, owner, versions, images and viewers.
const (
	vsModel        = 3091674
	vsOwner        = 77031
	vsLinked       = 3529217 // the version the article links (not the model's first)
	vsNewest       = 3529388 // the model's first version by index
	vsDraft        = 3529401 // a Draft version
	vsPublished    = 3529402 // the same model's Published version
	vsLinkedImage  = 8811
	vsNewestImage  = 8822
	vsDraftImage   = 8833
	vsPublishImage = 8844
	vsViewer       = 41 // a signed-in non-moderator
	vsModerator    = 52
)

// parseLive parses a tRPC input as the production service reads model.getAll: `ids` on
// (FEED_GO_GETALL_SERVE_INPUT_IDS: `{ids:[…],limit:1}` answers 200 live), every other switch off.
func parseLive(t *testing.T, raw string) (*Input, error) {
	t.Helper()
	return parseWith(t, raw, Ports{IDs: true})
}

// The article embed's request (VersionFetcher: `{ids:[modelId], modelVersionIds:[versionId],
// limit:1}`) is read, not refused, and its card shows the linked version, not the model's first.
func TestGetAllModelVersionIDsShowsTheLinkedVersion(t *testing.T) {
	in, err := parseLive(t, `{"json":{"ids":[3091674],"modelVersionIds":[3529217],"limit":1,"browsingLevel":1}}`)
	if err != nil {
		t.Fatalf("the embed's input: %v (%q), want it read", err, fallback.Reason(err))
	}
	if !reflect.DeepEqual(in.IDs, []int{vsModel}) {
		t.Fatalf("ids %v", in.IDs)
	}
	e := newEnv([]testRow{{id: vsModel, owner: vsOwner, cursor: "x"}})
	e.sources.page.Data[vsModel] = hydrate.ModelData{Versions: []superjson.Object{
		version(vsNewest, "Pony", nil), version(vsLinked, "SDXL 1.0", nil),
	}}
	e.sources.images[vsNewest] = []superjson.Object{image(vsNewestImage, vsOwner, 1, nil)}
	e.sources.images[vsLinked] = []superjson.Object{image(vsLinkedImage, vsOwner, 1, nil)}
	a, err := serve(t, e, in, nil)
	if err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	got := items(t, a)
	if len(got) != 1 {
		t.Fatalf("%d items, want the one model", len(got))
	}
	if id := field(t, got[0], "version.id"); id != int64(vsLinked) {
		t.Errorf("card version %v, want the linked %d (not the first, %d)", id, vsLinked, vsNewest)
	}
	imgs := field(t, got[0], "images").([]any)
	if len(imgs) != 1 || field(t, imgs[0].(superjson.Object), "id") != int64(vsLinkedImage) {
		t.Errorf("card images %v, want the linked version's %d", imgs, vsLinkedImage)
	}
	// The page query holds the model to an owner of the version: `mv."id" = ANY(…)` bound to the list.
	q := norm(e.queries[0])
	if !strings.Contains(q, `EXISTS (SELECT 1 FROM "ModelVersion" mv WHERE mv."id" = ANY(`) ||
		!strings.Contains(q, `AND mv."modelId" = mm."modelId")`) || !hasArg(e.args[0], []int{vsLinked}) {
		t.Errorf("no version clause bound to %d:\n%s\nargs %v", vsLinked, q, e.args[0])
	}
}

// A linked version the viewer may not see (a Draft) drops the card rather than showing another
// version: the version filter runs after the visibility filters.
func TestGetAllModelVersionIDsHiddenVersionDropsCard(t *testing.T) {
	in, err := parseLive(t, `{"json":{"ids":[3091674],"modelVersionIds":[3529401],"limit":1,"browsingLevel":1}}`)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	for _, viewer := range []*Viewer{nil, {ID: vsViewer}, {ID: vsModerator, IsModerator: true}} {
		e := newEnv([]testRow{{id: vsModel, owner: vsOwner, cursor: "x"}})
		e.sources.page.Data[vsModel] = hydrate.ModelData{Versions: []superjson.Object{
			version(vsDraft, "Pony", map[string]any{"status": "Draft"}), version(vsPublished, "SDXL 1.0", nil),
		}}
		e.sources.images[vsDraft] = []superjson.Object{image(vsDraftImage, vsOwner, 1, nil)}
		e.sources.images[vsPublished] = []superjson.Object{image(vsPublishImage, vsOwner, 1, nil)}
		a, err := serve(t, e, in, viewer)
		if err != nil {
			t.Fatalf("%+v: %v", viewer, err)
		}
		if got := items(t, a); len(got) != 0 {
			t.Errorf("viewer %+v: %d items (version %v), want none: the Draft is not shown without a status list",
				viewer, len(got), field(t, got[0], "version.id"))
		}
	}
}

// The moderator's Model status chips (`status: ['Draft','Unpublished']`) are read, not refused; for a
// moderator the page holds those statuses (Unpublished with UnpublishedViolation), the card may show a
// Draft version, and Draft reads the level clause as `pending` (an unrated model too).
func TestGetAllStatusModerator(t *testing.T) {
	in, err := parseLive(t, `{"json":{"status":["Draft","Unpublished"],"limit":1,"browsingLevel":1}}`)
	if err != nil {
		t.Fatalf("the status chips' input: %v (%q), want it read", err, fallback.Reason(err))
	}
	e := statusEnv()
	a, err := serve(t, e, in, &Viewer{ID: vsModerator, IsModerator: true})
	if err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	q := norm(e.queries[0])
	if !strings.Contains(q, `mm."status" = ANY(`) || strings.Contains(q, `mm."status" = 'Published'::"ModelStatus"`) {
		t.Errorf("moderator: want the status list in place of Published:\n%s", q)
	}
	if !hasStringsArg(e.args[0], []string{"Draft", "Unpublished", "UnpublishedViolation"}) {
		t.Errorf("moderator: args %v, want [Draft Unpublished UnpublishedViolation]", e.args[0])
	}
	if !strings.Contains(q, `OR mm."nsfwLevel" = 0)`) {
		t.Errorf("moderator, Draft: want the pending level clause (an unrated model too):\n%s", q)
	}
	got := items(t, a)
	if len(got) != 1 || field(t, got[0], "version.id") != int64(vsDraft) {
		t.Fatalf("moderator: items %v, want the model with its Draft version %d", got, vsDraft)
	}
}

// status and needsReview are a moderator's filters only: for a signed-in non-moderator and a signed-out
// viewer the page stays on Published models, no review filter is added, and a Draft version is never
// shown. The same input that lists drafts to a moderator exposes nothing hidden to anyone else.
func TestGetAllStatusNeedsReviewNonModerator(t *testing.T) {
	in, err := parseLive(t, `{"json":{"status":["Draft","Unpublished","Deleted"],"needsReview":true,"limit":1,"browsingLevel":1}}`)
	if err != nil {
		t.Fatalf("parse: %v (%q)", err, fallback.Reason(err))
	}
	for _, viewer := range []*Viewer{nil, {ID: vsViewer}} {
		e := statusEnv()
		a, err := serve(t, e, in, viewer)
		if err != nil {
			t.Fatalf("%+v: %v (%q)", viewer, err, fallback.Reason(err))
		}
		q := norm(e.queries[0])
		if !strings.Contains(q, `mm."status" = 'Published'::"ModelStatus"`) || strings.Contains(q, `mm."status" = ANY(`) {
			t.Errorf("viewer %+v: want Published only:\n%s", viewer, q)
		}
		if strings.Contains(q, `needsReview`) {
			t.Errorf("viewer %+v: a review filter reached a non-moderator's page:\n%s", viewer, q)
		}
		for _, arg := range e.args[0] {
			if s, ok := arg.([]string); ok && slices.Contains(s, "Draft") {
				t.Errorf("viewer %+v: the status list was bound: %v", viewer, e.args[0])
			}
		}
		got := items(t, a)
		if len(got) != 1 || field(t, got[0], "version.id") != int64(vsPublished) {
			t.Errorf("viewer %+v: items %v, want the Published version %d only", viewer, got, vsPublished)
		}
	}
	// Positive control: the moderator's page from the same input has both filters.
	e := statusEnv()
	if _, err := serve(t, e, in, &Viewer{ID: vsModerator, IsModerator: true}); err != nil {
		t.Fatal(err)
	}
	q := norm(e.queries[0])
	if !strings.Contains(q, `mm."status" = ANY(`) || !hasStringsArg(e.args[0], []string{"Draft", "Unpublished", "Deleted", "UnpublishedViolation"}) {
		t.Errorf("moderator control: no status list:\n%s\nargs %v", q, e.args[0])
	}
	if !strings.Contains(q, `(m."meta"->>'needsReview' = 'true' AND (m."meta"->'modelRules' IS NULL OR m."meta"->'modelRules' = 'null'::jsonb)) OR EXISTS (SELECT 1 FROM "ModelVersion" mv WHERE mv."modelId" = m."id" AND mv."meta"->>'needsReview' = 'true')`) {
		t.Errorf("moderator control: no review filter:\n%s", q)
	}
}

// The schema's refusals: a value outside ModelStatus (and "") is the schema's 400 for `status`; an id
// list Number would not read exactly is its own hand-back; `[]` / null read as no list.
func TestParseStatusAndVersionIDsRefusals(t *testing.T) {
	for raw, want := range map[string]string{
		`{"json":{"status":"Hidden"}}`:           "input-invalid",
		`{"json":{"status":[""]}}`:               "input-invalid",
		`{"json":{"status":[7]}}`:                "input-invalid",
		`{"json":{"needsReview":"maybe"}}`:       "input-invalid",
		`{"json":{"modelVersionIds":[2.5]}}`:     "model-version-ids",
		`{"json":{"modelVersionIds":{"a":1}}}`:   "model-version-ids",
		`{"json":{"modelVersionIds":["0x10"]}}`:  "model-version-ids",
		`{"json":{"modelVersionIds":"9,8"}}`:     "",
		`{"json":{"modelVersionIds":[]}}`:        "",
		`{"json":{"modelVersionIds":null}}`:      "",
		`{"json":{"status":[],"needsReview":0}}`: "",
		`{"json":{"status":"Deleted"}}`:          "",
	} {
		_, err := parseLive(t, raw)
		if got := fallback.Reason(err); got != want || (want == "" && err != nil) {
			t.Errorf("%s: %v (%q), want %q", raw, err, got, want)
		}
	}
}

// statusEnv is one model with a Draft version (first by index) and a Published one, each with an image.
func statusEnv() *env {
	e := newEnv([]testRow{{id: vsModel, owner: vsOwner, cursor: "x"}})
	e.sources.page.Data[vsModel] = hydrate.ModelData{Versions: []superjson.Object{
		version(vsDraft, "Pony", map[string]any{"status": "Draft"}), version(vsPublished, "SDXL 1.0", nil),
	}}
	e.sources.images[vsDraft] = []superjson.Object{image(vsDraftImage, vsOwner, 1, nil)}
	e.sources.images[vsPublished] = []superjson.Object{image(vsPublishImage, vsOwner, 1, nil)}
	return e
}

// hasStringsArg is hasArg for a bound text list.
func hasStringsArg(args []any, want []string) bool {
	for _, a := range args {
		if v, ok := a.([]string); ok && reflect.DeepEqual(v, want) {
			return true
		}
	}
	return false
}

// The page query's own moderator guards (getModelsRaw's `sessionUser?.isModerator` checks, which
// servePage also applies before it sets the fields): a PageQuery carrying a status list or
// needsReview without IsModerator builds the same statement as one without them. Invariant guard: it
// pins the second of two layers (TestGetAllStatusNeedsReviewNonModerator drives the first).
func TestBuildStatusNeedsReviewModeratorOnly(t *testing.T) {
	base := func(mod bool) PageQuery {
		return PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 31, ViewerID: vsViewer, IsModerator: mod,
			PublishedGte: testNow.AddDate(0, 0, -3), PublishedLt: testNow, HasPublishedGte: true, HasPublishedLt: true}
	}
	plain := build(t, base(false))
	q := base(false)
	q.Statuses, q.NeedsReview = []string{"Draft", "Deleted"}, true
	if got := build(t, q); norm(got.Text) != norm(plain.Text) || !reflect.DeepEqual(got.Args, plain.Args) {
		t.Errorf("non-moderator: statement changed:\n%s\nwant\n%s", norm(got.Text), norm(plain.Text))
	}
	q = base(true)
	q.Statuses, q.NeedsReview = []string{"Draft", "Deleted"}, true
	got := norm(build(t, q).Text)
	// The published range's CTE leaves the status to the page's own clause for a moderator's list.
	for frag, want := range map[string]bool{
		`WHERE "status" = 'Published'::"ModelStatus" AND "publishedAt" >=`: false,
		`WHERE "publishedAt" >=`:                   true,
		`mm."status" = ANY(`:                       true,
		`mm."status" = 'Published'::"ModelStatus"`: false,
		`mv."meta"->>'needsReview' = 'true'`:       true,
		`m."meta"->'modelRules' = 'null'::jsonb`:   true,
	} {
		if strings.Contains(got, frag) != want {
			t.Errorf("moderator: %s present %v, want %v:\n%s", frag, !want, want, got)
		}
	}
	if pt := norm(plain.Text); !strings.Contains(pt, `WHERE "status" = 'Published'::"ModelStatus" AND "publishedAt" >=`) {
		t.Errorf("non-moderator: the range CTE lost its Published filter:\n%s", pt)
	}
}

// `includeDrafts`: a status list naming Draft shows a moderator (or the owner) a card with no image;
// another viewer's imageless card is still dropped.
func TestGetAllStatusDraftShowsImageless(t *testing.T) {
	in, err := parseLive(t, `{"json":{"status":"Draft","limit":1,"browsingLevel":1}}`)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	for _, c := range []struct {
		viewer *Viewer
		want   int
	}{{&Viewer{ID: vsModerator, IsModerator: true}, 1}, {&Viewer{ID: vsOwner}, 1}, {&Viewer{ID: vsViewer}, 0}, {nil, 0}} {
		e := newEnv([]testRow{{id: vsModel, owner: vsOwner, cursor: "x"}})
		e.sources.page.Data[vsModel] = hydrate.ModelData{Versions: []superjson.Object{version(vsPublished, "SDXL 1.0", nil)}}
		a, err := serve(t, e, in, c.viewer)
		if err != nil {
			t.Fatalf("%+v: %v", c.viewer, err)
		}
		if got := len(items(t, a)); got != c.want {
			t.Errorf("viewer %+v: %d imageless items, want %d", c.viewer, got, c.want)
		}
	}
}

// getEffectiveCommercialUse's shown version is the first Published version the feed's version
// filters keep, `modelVersionIds` among them (`lv.id IN (…)`): the commercial-use clause reads the
// linked version's base model, not the model's first.
func TestBuildCommercialUseShownVersionHonoursVersionIDs(t *testing.T) {
	q := PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, AllowCommercialUse: []string{"Image"},
		ModelVersionIDs: []int{vsLinked, vsNewest}}
	stmt := build(t, q)
	got := norm(stmt.Text)
	shown := regexp.MustCompile(`SELECT lv\."baseModel" FROM "ModelVersion" lv WHERE lv\."modelId" = m\.id AND lv\.status = 'Published'::"ModelStatus" AND lv\.id = ANY\((\$\d+)::int\[\]\) ORDER BY lv\.index LIMIT 1`)
	m := shown.FindStringSubmatch(got)
	if m == nil {
		t.Fatalf("the shown version is not held to modelVersionIds:\n%s", got)
	}
	n, _ := strconv.Atoi(strings.TrimPrefix(m[1], "$"))
	if v, ok := stmt.Args[n-1].([]int); !ok || !reflect.DeepEqual(v, []int{vsLinked, vsNewest}) {
		t.Errorf("%s binds %#v, want [%d %d]", m[1], stmt.Args[n-1], vsLinked, vsNewest)
	}
	// Without modelVersionIds the shown version is unrestricted (the control).
	q.ModelVersionIDs = nil
	if c := norm(build(t, q).Text); strings.Contains(c, `lv.id = ANY(`) {
		t.Errorf("no modelVersionIds, but the shown version is restricted:\n%s", c)
	}
}
