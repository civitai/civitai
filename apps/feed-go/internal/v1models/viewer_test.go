package v1models

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The signed-in viewer on the list (ListViewer, FEED_GO_V1_MODELS_SERVE_SIGNED_IN; DESIGN.md §16.14).
// Every expected value is a literal read off the Node code (model.service.ts getModelsRaw and
// getModelsWithVersions, blocked-browsing-tags.service.ts getShowcaseImageFilter, model-helpers.ts
// getPrimaryFile, is-viewer.ts isViewerUsername), never off the code under test.

// getModelsRaw binds the viewer into the POI, minor and excluded-tag clauses
// (`(minor = false OR mm."userId" = userId)`, `(NOT EXISTS (...) OR m."userId" = userId)`), which admit
// the viewer's own models; signed out, POI binds NULL and the other two have no OR arm. The viewer id
// (77) is distinct from every other argument, so a clause binding a constant or another input cannot
// pass. Red on origin/main by construction (RawInput.ViewerID does not exist there).
func TestRawQuerySignedInViewer(t *testing.T) {
	in := func(viewer int) *RawInput {
		return &RawInput{IncludeWithheld: true,
			ViewerID: viewer, Sort: SortHighestRated, Archived: true, Period: "AllTime", PeriodMode: "published",
			BrowsingLevel: 1, DisablePoi: true, DisableMinor: true, ExcludedTagIDs: []int{13, 14},
		}
	}
	text, args, err := RawQuery(in(77))
	if err != nil {
		t.Fatal(err)
	}
	n := NormalizeSQL(text)
	want := `WHERE (mm."poi" = false OR mm."userId" = $1) AND (mm."minor" = false OR mm."userId" = $2) ` +
		`AND (NOT EXISTS ( SELECT 1 FROM "TagsOnModels" tom WHERE tom."modelId" = m."id" AND tom."tagId" IN ($3,$4) ) OR m."userId" = $5) ` +
		`AND mm."status" = $6::"ModelStatus"`
	if !strings.Contains(n, want) {
		t.Fatalf("signed-in statement lacks\n %s\nin\n %s", want, n)
	}
	if !reflect.DeepEqual(args[:6], []any{77, 77, 13, 14, 77, "Published"}) {
		t.Fatalf("signed-in args %#v, want the viewer at $1, $2 and $5", args[:6])
	}

	text, args, err = RawQuery(in(0))
	if err != nil {
		t.Fatal(err)
	}
	n = NormalizeSQL(text)
	want = `WHERE (mm."poi" = false OR mm."userId" = $1) AND mm."minor" = false ` +
		`AND NOT EXISTS ( SELECT 1 FROM "TagsOnModels" tom WHERE tom."modelId" = m."id" AND tom."tagId" IN ($2,$3) ) ` +
		`AND mm."status" = $4::"ModelStatus"`
	if !strings.Contains(n, want) {
		t.Fatalf("signed-out statement lacks\n %s\nin\n %s", want, n)
	}
	if !reflect.DeepEqual(args[:4], []any{nil, 13, 14, "Published"}) {
		t.Fatalf("signed-out args %#v, want NULL for the viewer", args[:4])
	}
}

// runModelSearch's `{ ...defaultFilePreferences.metadata, ...user?.filePreferences }`, over the scored
// keys only. Absent or null: the defaults (nil). A string override that differs from the default is
// merged over every default; one equal to the default changes nothing (nil). Anything whose spread or
// `===` comparison this service does not reproduce is unreadable (handed back).
func TestFilePreferences(t *testing.T) {
	for _, c := range []struct {
		name    string
		raw     any
		present bool
		want    map[string]string
		ok      bool
	}{
		{"absent", nil, false, nil, true},
		{"null", nil, true, nil, true},
		{"the column default", map[string]any{"size": "pruned", "fp": "fp16", "format": "SafeTensor"}, true, nil, true},
		{"an empty object", map[string]any{}, true, nil, true},
		{"unscored keys only", map[string]any{"isRequired": "x", "other": 3.0}, true, nil, true},
		{"fp32 full PickleTensor", map[string]any{"size": "full", "fp": "fp32", "format": "PickleTensor"}, true,
			map[string]string{"format": "PickleTensor", "size": "full", "fp": "fp32", "quantType": "Q4_K_M"}, true},
		{"a quantType", map[string]any{"quantType": "Q8_0"}, true,
			map[string]string{"format": "SafeTensor", "size": "pruned", "fp": "fp16", "quantType": "Q8_0"}, true},
		{"a scored key null", map[string]any{"fp": nil}, true, nil, false},
		{"a scored key a number", map[string]any{"size": 16.0}, true, nil, false},
		{"a string", "SafeTensor", true, nil, false},
		{"an array", []any{"fp16"}, true, nil, false},
	} {
		got, ok := FilePreferences(c.raw, c.present)
		if ok != c.ok || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v %v, want %v %v", c.name, got, ok, c.want, c.ok)
		}
	}
}

// getPrimaryFile with a viewer's preferences picks a different file than with the defaults: the same
// two files, the defaults' pick (index 1: SafeTensor pruned fp16) against a viewer preferring
// PickleTensor full fp32 (index 0). nil is the defaults (primaryFile).
func TestPrimaryFileForViewerPreferences(t *testing.T) {
	fv := func(m superjson.Object) fileView { return fileView{typ: "Model", metadata: m} }
	files := []fileView{
		fv(meta("format", "PickleTensor", "size", "full", "fp", "fp32")),
		fv(meta("format", "SafeTensor", "size", "pruned", "fp", "fp16")),
	}
	if got := primaryFileFor(files, nil); got != 1 {
		t.Fatalf("defaults: %d, want 1", got)
	}
	if got := primaryFile(files); got != 1 {
		t.Fatalf("primaryFile: %d, want 1", got)
	}
	prefs := map[string]string{"format": "PickleTensor", "size": "full", "fp": "fp32", "quantType": "Q4_K_M"}
	if got := primaryFileFor(files, prefs); got != 0 {
		t.Fatalf("PickleTensor full fp32: %d, want 0", got)
	}
	// Only fp differs: 1000+1000+100+10-1 against 1000+1000+100+10+1 for fp32 at index 0.
	sameFormat := []fileView{
		fv(meta("format", "SafeTensor", "size", "pruned", "fp", "fp32")),
		fv(meta("format", "SafeTensor", "size", "pruned", "fp", "fp16")),
	}
	if got := primaryFileFor(sameFormat, map[string]string{"format": "SafeTensor", "size": "pruned", "fp": "fp32", "quantType": "Q4_K_M"}); got != 0 {
		t.Fatalf("fp32 only: %d, want 0", got)
	}
}

// isViewerUsername over the list's slugified `username` (lowercase ASCII): the viewer's username in
// any case names them; a different one does not; no filter names nobody; a non-ASCII username is
// treated as possibly the viewer's (handed back).
func TestOwnScoped(t *testing.T) {
	v := &ListViewer{ID: 5, Username: "Viewer_A"}
	for _, c := range []struct {
		viewer   *ListViewer
		username string
		want     bool
	}{
		{v, "viewer_a", true},
		{v, "viewer_b", false},
		{v, "", false},
		{nil, "viewer_a", false},
		{&ListViewer{ID: 5, Username: "Vïewer"}, "vewer", true},
		{&ListViewer{ID: 5}, "x", false},
	} {
		if got := ownScoped(c.viewer, c.username); got != c.want {
			t.Errorf("%+v / %q: %v, want %v", c.viewer, c.username, got, c.want)
		}
	}
	if reason(errSignedInOwnUsername()) != "v1-models-signed-in-own-username" {
		t.Fatal("own-username reason")
	}
}

// getShowcaseImageFilter's viewer arm: the viewer's own image passes whatever the signed-out filter
// says; another user's image, and every image signed out, is the signed-out filter's.
func TestViewerShowcaseFilter(t *testing.T) {
	rejectAll := func(superjson.Object) bool { return false }
	own := superjson.Object{{Key: "id", Val: int64(1)}, {Key: "userId", Val: int64(77)}}
	other := superjson.Object{{Key: "id", Val: int64(2)}, {Key: "userId", Val: int64(78)}}
	textID := superjson.Object{{Key: "id", Val: int64(3)}, {Key: "userId", Val: "77"}}
	f := viewerShowcaseFilter(rejectAll, 77)
	if !f(own) || f(other) || f(textID) {
		t.Fatalf("viewer 77: own %v other %v text id %v, want true false false", f(own), f(other), f(textID))
	}
	if signedOut := viewerShowcaseFilter(rejectAll, 0); signedOut(own) {
		t.Fatal("signed out: the viewer arm passed an image")
	}
}

// getModelsWithVersions' isOwner: a model the viewer owns shows the metrics its owner hides from
// others (resolveModelHiddenMetrics returns nothing hidden for an owner), and its owner is no
// membership candidate; another owner's model, and the same model signed out, keep them hidden.
func TestItemOwnerMetricPrivacy(t *testing.T) {
	const owner = 77
	r := &rawItem{row: ModelRow{ID: 9001, UserID: owner, Type: "LORA", Availability: "Public"}}
	parts := func(viewer int) *versionParts {
		return &versionParts{
			viewerID:   viewer,
			membership: map[int]bool{owner: true},
			privacy:    map[int]map[string]bool{owner: {"hideModelDownloads": true, "hideModelBuzz": true}},
			modelStats: map[int]superjson.Object{9001: {{Key: "downloadCount", Val: int64(321)}, {Key: "tippedAmountCount", Val: int64(55)}}},
			showsImage: func(superjson.Object) bool { return true },
		}
	}
	stats := func(viewer int) superjson.Object {
		s, _ := getVal(parts(viewer).item(r, false).base, "stats").(superjson.Object)
		return s
	}
	for _, c := range []struct {
		viewer     int
		downloads  any
		tippedBuzz any
	}{
		{0, nil, nil},
		{78, nil, nil},
		{owner, int64(321), int64(55)},
	} {
		s := stats(c.viewer)
		if got := getVal(s, "downloadCount"); got != c.downloads {
			t.Errorf("viewer %d: downloadCount %#v, want %#v", c.viewer, got, c.downloads)
		}
		if got := getVal(s, "tippedAmountCount"); got != c.tippedBuzz {
			t.Errorf("viewer %d: tippedAmountCount %#v, want %#v", c.viewer, got, c.tippedBuzz)
		}
	}
}

// ServeList hands a signed-in viewer to the model statement (serve.go: raw.ViewerID): the viewer's id is
// bound into the per-viewer clauses (the POI / minor / excluded-tag own-model arms), and signed out it is
// not bound at all. The id 4242 is no other value this world binds (model 5001, user 1001, version 6001,
// tag 11), so its presence can only come from the viewer. Without this the unit tests above
// (TestRawQuerySignedInViewer, TestViewerShowcaseFilter) pass while ServeList never passes the viewer
// on, and every served signed-in answer silently becomes the signed-out body.
func TestServeListBindsTheSignedInViewer(t *testing.T) {
	bound := func(viewer *ListViewer) bool {
		w := newTestWorld()
		d := w.deps(t)
		if _, err := ServeList(context.Background(), d, d.Sources,
			ListRequest{Path: "/api/v1/models", Host: "site.example.test", Viewer: viewer}); err != nil {
			t.Fatalf("list (viewer %v): %v (%s)", viewer, err, reason(err))
		}
		if len(w.modelArgs) == 0 {
			t.Fatalf("list (viewer %v): no model statement ran", viewer)
		}
		for _, call := range w.modelArgs {
			for _, a := range call {
				if fmt.Sprint(a) == "4242" {
					return true
				}
			}
		}
		return false
	}
	if !bound(&ListViewer{ID: 4242, Username: "viewer_a"}) {
		t.Error("signed-in viewer 4242: not bound into the model statement")
	}
	if bound(nil) {
		t.Error("signed out: 4242 bound into the model statement")
	}
}
